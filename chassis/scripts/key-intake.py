#!/usr/bin/env python3
"""key-intake.py - the box's half of the sealed key form (behalfbot#362).

The customer pastes their keys into the sealed key form. Their browser
encrypts each one to this box's own public key, and the installer Worker
stores the ciphertext only. This script runs on the box, pulls that
ciphertext over HTTPS with a token only the box holds, decrypts it here, and
writes each value where the bot reads it. Nobody on the operator side (the
Worker, Jax, Autopilot) ever holds a usable key, and nothing connects in.

Commands (all as root):

  init --worker URL --install ID --user BOT
      Makes the box keypair (RSA-4096, openssl) and a random fetch token,
      both root 0600 under /etc/behalfbot/key-intake/, copies this script to
      /usr/local/sbin/behalfbot-key-intake (root-owned, so the bot user
      cannot change what root runs), installs behalfbot-finish.sh beside it as
      /usr/local/sbin/behalfbot-finish, and installs a systemd timer that runs
      `pull` every minute. Prints one JSON line of public values only:
      public_key, fp and token_sha256, for PUT /installs/:id/box-key.
      Safe to re-run; --rotate makes a new keypair and token.
  fingerprint
      Prints the box key fingerprint, to compare with the one the form shows.
  pull [--quiet]
      Fetches, decrypts, writes, then acks so the Worker deletes the blobs.
  items
      Prints the item table as JSON (no values), for the parity test.

Values are never printed, logged or passed on a command line: only item names
and outcomes. Each value is written by a child process running as the bot
user, so every file and directory it makes is the bot's by
construction, and a symlink the bot planted cannot redirect a root write.

Plaintext format, checked before anything is written:
  bbsealed1\\n<install_id>\\n<item>\\n<value>

Env overrides, for tests only: KEY_INTAKE_ETC (state dir), KEY_INTAKE_HOME
(the bot's home), KEY_INTAKE_ALLOW_HTTP=1 (plain http to localhost).
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import pwd
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

SEAL_PREFIX = "bbsealed1"
KEY_BITS = 4096
SBIN = "/usr/local/sbin/behalfbot-key-intake"
FINISH_SRC = "behalfbot-finish.sh"
FINISH_SBIN = "/usr/local/sbin/behalfbot-finish"
UNIT_DIR = "/etc/systemd/system"
UNIT = "behalfbot-key-intake"
USER_RE = re.compile(r"^[a-z][a-z0-9]{1,20}$")
INSTALL_RE = re.compile(r"^inst_[0-9A-HJKMNP-TV-Z]{26}$")

# The box trusts only this table, never names or paths from the Worker. It
# must match KEY_ITEMS in cloudflare/installer/src/keyform.ts (minus the
# Worker-held hetzner_token); test/sealed.test.mjs checks that it does.
ITEMS: dict[str, dict[str, str]] = {
    "discord_bot_token": {
        "env": "DISCORD_BOT_TOKEN",
        "file": ".claude/channels/discord/.env",
        "re": r"^[A-Za-z0-9_-]{20,40}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{20,60}$",
    },
    "github_pat": {
        "env": "GITHUB_PAT",
        "file": ".behalfbot/.env",
        "re": r"^(ghp_[A-Za-z0-9]{30,60}|github_pat_[A-Za-z0-9_]{40,120})$",
    },
    "briefings_webhook": {
        "env": "BRIEFINGS_WEBHOOK_URL",
        "file": ".behalfbot/.env",
        "re": r"^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{50,100}$",
    },
    "ops_webhook": {
        "env": "OPS_WEBHOOK_URL",
        "file": ".behalfbot/.env",
        "re": r"^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{50,100}$",
    },
    "openai_api_key": {
        "env": "OPENAI_API_KEY",
        "file": ".behalfbot/.env",
        "re": r"^sk-[A-Za-z0-9_-]{20,200}$",
    },
}


class IntakeError(Exception):
    pass


def etc_dir() -> str:
    return os.environ.get("KEY_INTAKE_ETC", "/etc/behalfbot/key-intake")


def paths() -> dict[str, str]:
    d = etc_dir()
    return {"dir": d, "key": f"{d}/box-key.pem", "token": f"{d}/token", "config": f"{d}/config.json"}


def testing() -> bool:
    return "KEY_INTAKE_ETC" in os.environ


def require_root() -> None:
    if os.geteuid() != 0 and not testing():
        raise IntakeError("run this as root (sudo)")


def write_private(path: str, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, data)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def openssl(args: list[str], stdin: bytes | None = None) -> bytes:
    res = subprocess.run(["openssl", *args], input=stdin, capture_output=True)
    if res.returncode != 0:
        raise IntakeError(f"openssl {args[0]} failed")
    return res.stdout


def public_der(key_path: str) -> bytes:
    return openssl(["pkey", "-in", key_path, "-pubout", "-outform", "DER"])


def fingerprint(der: bytes) -> str:
    return "SHA256:" + base64.b64encode(hashlib.sha256(der).digest()).decode().rstrip("=")


def load_config() -> dict[str, str]:
    p = paths()
    try:
        with open(p["config"]) as f:
            cfg = json.load(f)
        with open(p["token"]) as f:
            cfg["token"] = f.read().strip()
    except (OSError, ValueError) as e:
        raise IntakeError(f"not initialised ({e.__class__.__name__}): run init first") from None
    return cfg


def check_worker_url(url: str) -> str:
    u = urllib.parse.urlparse(url)
    local_http = u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost") and os.environ.get("KEY_INTAKE_ALLOW_HTTP") == "1"
    if not (u.scheme == "https" or local_http) or not u.hostname or u.path not in ("", "/"):
        raise IntakeError("--worker must be the installer's https origin, e.g. https://installer.example")
    return f"{u.scheme}://{u.netloc}"


def http(method: str, url: str, token: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    # Cloudflare answers urllib's default User-Agent with error 1010.
    req.add_header("User-Agent", "behalfbot-key-intake/1")
    req.add_header("Authorization", f"Bearer {token}")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        raise IntakeError(f"{method} {urllib.parse.urlparse(url).path} answered {e.code}") from None
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        raise IntakeError(f"{method} {urllib.parse.urlparse(url).path} failed: {e.__class__.__name__}") from None


# ---- init ------------------------------------------------------------------


def unit_files(sbin: str) -> dict[str, str]:
    return {
        f"{UNIT}.service": (
            "[Unit]\nDescription=Behalf.bot key intake: pull sealed keys from the installer\n"
            "After=network-online.target\nWants=network-online.target\n\n"
            f"[Service]\nType=oneshot\nExecStart=/usr/bin/python3 {sbin} pull --quiet\n"
        ),
        f"{UNIT}.timer": (
            "[Unit]\nDescription=Run Behalf.bot key intake every minute\n\n"
            "[Timer]\nOnBootSec=1min\nOnUnitActiveSec=1min\n\n[Install]\nWantedBy=timers.target\n"
        ),
    }


def install_root_copy(src: str, dest: str) -> None:
    tmp = dest + ".tmp"
    shutil.copyfile(src, tmp)
    os.chown(tmp, 0, 0)
    os.chmod(tmp, 0o755)
    os.replace(tmp, dest)


def install_self_and_timer() -> None:
    install_root_copy(os.path.realpath(__file__), SBIN)
    # The customer's one command after lockout (runbook 7.9). Root-owned for
    # the same reason as this script: the bot user must not change what root runs.
    finish = os.path.join(os.path.dirname(os.path.realpath(__file__)), FINISH_SRC)
    if os.path.isfile(finish):
        install_root_copy(finish, FINISH_SBIN)
    for name, text in unit_files(SBIN).items():
        with open(f"{UNIT_DIR}/{name}", "w") as f:
            f.write(text)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", f"{UNIT}.timer"], check=True, capture_output=True)


def cmd_init(a: argparse.Namespace) -> int:
    require_root()
    worker = check_worker_url(a.worker)
    if not INSTALL_RE.match(a.install):
        raise IntakeError("--install must be an install id (inst_...)")
    if not USER_RE.match(a.user):
        raise IntakeError("--user must be the Linux user the bot runs as")
    try:
        pwd.getpwnam(a.user)
    except KeyError:
        raise IntakeError(f"no such user {a.user}") from None
    p = paths()
    os.makedirs(p["dir"], mode=0o700, exist_ok=True)
    os.chmod(p["dir"], 0o700)
    old = os.umask(0o077)
    try:
        if a.rotate or not os.path.exists(p["key"]):
            tmp = p["key"] + ".tmp"
            openssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", f"rsa_keygen_bits:{KEY_BITS}", "-out", tmp])
            os.chmod(tmp, 0o600)
            os.replace(tmp, p["key"])
        if a.rotate or not os.path.exists(p["token"]):
            write_private(p["token"], secrets.token_urlsafe(32).encode())
        write_private(p["config"], json.dumps({"worker": worker, "install_id": a.install, "user": a.user}).encode())
    finally:
        os.umask(old)
    if not a.no_timer and not testing():
        install_self_and_timer()
    der = public_der(p["key"])
    with open(p["token"]) as f:
        token_sha = hashlib.sha256(f.read().strip().encode()).hexdigest()
    print(json.dumps({"install_id": a.install, "public_key": base64.b64encode(der).decode(), "fp": fingerprint(der), "token_sha256": token_sha}))
    return 0


def cmd_fingerprint(_: argparse.Namespace) -> int:
    require_root()
    print(fingerprint(public_der(paths()["key"])))
    return 0


# ---- pull ------------------------------------------------------------------


def open_blob(ct_b64: str, install_id: str, item: str) -> str:
    try:
        ct = base64.b64decode(ct_b64, validate=True)
    except ValueError:
        raise IntakeError("not base64") from None
    if len(ct) != KEY_BITS // 8:
        raise IntakeError("wrong ciphertext size")
    pt = openssl(
        ["pkeyutl", "-decrypt", "-inkey", paths()["key"], "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256"],
        stdin=ct,
    )
    try:
        prefix, inst, it, value = pt.decode("utf-8").split("\n", 3)
    except (UnicodeDecodeError, ValueError):
        raise IntakeError("not a sealed value") from None
    if prefix != SEAL_PREFIX or inst != install_id:
        raise IntakeError("sealed for a different install")
    if it != item:
        raise IntakeError("sealed for a different item")
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise IntakeError("control characters in the value")
    if not re.fullmatch(ITEMS[item]["re"], value, flags=re.ASCII):
        raise IntakeError("does not look like that kind of key")
    return value


def upsert_env(home: str, rel: str, env: str, value: str) -> None:
    parts = rel.split("/")
    d = home
    for part in parts[:-1]:
        d = os.path.join(d, part)
        if os.path.islink(d):
            raise IntakeError(f"{d} is a symlink")
        os.makedirs(d, mode=0o700, exist_ok=True)
    path = os.path.join(d, parts[-1])
    if os.path.islink(path):
        raise IntakeError(f"{path} is a symlink")
    lines: list[str] = []
    if os.path.exists(path):
        with open(path) as f:
            lines = [ln for ln in f.read().splitlines() if not ln.startswith(f"{env}=")]
    lines.append(f"{env}={value}")
    write_private(path, ("\n".join(lines) + "\n").encode())


def write_as_user(user: str, values: list[tuple[str, str]]) -> bool:
    """Writes (item, value) pairs as `user` in a child process. True on success.

    The child is this script re-run with the bot's uid and gid and no extra
    groups; the values go over its stdin, never its argv.
    """
    pw = pwd.getpwnam(user)
    home = os.environ.get("KEY_INTAKE_HOME", pw.pw_dir)
    drop = {"user": pw.pw_uid, "group": pw.pw_gid, "extra_groups": []} if os.geteuid() == 0 else {}
    res = subprocess.run(
        [sys.executable, os.path.realpath(__file__), "_write", home],
        input=json.dumps(values).encode(),
        cwd="/",
        **drop,
    )
    return res.returncode == 0


def cmd_write(a: argparse.Namespace) -> int:
    os.umask(0o077)
    try:
        for item, value in json.load(sys.stdin):
            upsert_env(a.home, ITEMS[item]["file"], ITEMS[item]["env"], value)
    except Exception as e:  # noqa: BLE001 - report a class name only, never a value
        print(f"key-intake: writing failed: {e.__class__.__name__}", file=sys.stderr)
        return 1
    return 0


def cmd_pull(a: argparse.Namespace) -> int:
    require_root()
    cfg = load_config()
    base = f"{cfg['worker']}/installs/{cfg['install_id']}"
    got = http("GET", f"{base}/sealed", cfg["token"])
    blobs = got.get("blobs") or []
    if not blobs:
        if not a.quiet:
            print("nothing waiting")
        return 0
    ok: list[tuple[str, str, str]] = []
    refused: list[str] = []
    for b in blobs:
        bid, item, ct = b.get("id"), b.get("item"), b.get("ct")
        if not isinstance(bid, str) or not isinstance(ct, str) or item not in ITEMS:
            print(f"refused {item!s:.40}: not an item this box knows", file=sys.stderr)
            if isinstance(bid, str):
                refused.append(bid)
            continue
        try:
            ok.append((bid, item, open_blob(ct, cfg["install_id"], item)))
        except IntakeError as e:
            print(f"refused {item}: {e}", file=sys.stderr)
            refused.append(bid)
    if ok and not write_as_user(cfg["user"], [(item, v) for _, item, v in ok]):
        # Nothing acked: the blobs stay for the next run.
        return 1
    for _, item, _v in ok:
        print(f"saved {item} -> ~/{ITEMS[item]['file']} ({ITEMS[item]['env']})")
    # Refused blobs are acked too: they can never open on this box, and
    # leaving them would retry forever.
    ids = [bid for bid, _, _ in ok] + refused
    http("POST", f"{base}/sealed/ack", cfg["token"], {"ids": ids})
    return 1 if refused else 0


def cmd_items(_: argparse.Namespace) -> int:
    print(json.dumps(ITEMS))
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    i = sub.add_parser("init")
    i.add_argument("--worker", required=True)
    i.add_argument("--install", required=True)
    i.add_argument("--user", required=True)
    i.add_argument("--rotate", action="store_true", help="new keypair and token; re-register after")
    i.add_argument("--no-timer", action="store_true", help="skip the sbin copy and systemd timer")
    i.set_defaults(fn=cmd_init)
    sub.add_parser("fingerprint").set_defaults(fn=cmd_fingerprint)
    p = sub.add_parser("pull")
    p.add_argument("--quiet", action="store_true")
    p.set_defaults(fn=cmd_pull)
    sub.add_parser("items").set_defaults(fn=cmd_items)
    w = sub.add_parser("_write", help=argparse.SUPPRESS)
    w.add_argument("home")
    w.set_defaults(fn=cmd_write)
    a = ap.parse_args(argv)
    try:
        return a.fn(a)
    except IntakeError as e:
        print(f"key-intake: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
