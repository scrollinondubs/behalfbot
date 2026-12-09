#!/usr/bin/env python3
"""test_key_intake.py - the box side of the sealed key form (behalfbot#362).

Runs key-intake.py as a subprocess against a local stub of the installer's
box routes. Values are sealed here with `openssl pkeyutl -encrypt` using the
same RSA-OAEP SHA-256 parameters the browser uses (the WebCrypto side of the
round trip is cloudflare/installer/test/sealed.test.mjs). Checks that values
land in the right env files with mode 0600, are never printed, are acked
away, and that blobs sealed for another install or item, or values with
control characters, are refused and still acked.

Run:
    python3 -m pytest chassis/scripts/tests/test_key_intake.py -v
"""
from __future__ import annotations

import base64
import getpass
import hashlib
import json
import os
import stat
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "key-intake.py"
INSTALL = "inst_01KC" + "0" * 22
# Made up, shaped like the real thing. Not credentials.
DISCORD = "MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GabcDE." + "x" * 38
PAT = "github_pat_" + "A1b2" * 15


class Stub:
    def __init__(self):
        self.blobs: list[dict] = []
        self.acked: list[str] = []
        self.token_sha = ""
        self.auth_fail = 0


def handler_for(stub: Stub):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _authed(self) -> bool:
            presented = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
            if hashlib.sha256(presented.encode()).hexdigest() != stub.token_sha:
                stub.auth_fail += 1
                self._json(401, {"error": "unauthorized"})
                return False
            return True

        def _json(self, code: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path != f"/installs/{INSTALL}/sealed":
                return self._json(404, {})
            if self._authed():
                self._json(200, {"install_id": INSTALL, "blobs": stub.blobs})

        def do_POST(self):
            if self.path != f"/installs/{INSTALL}/sealed/ack":
                return self._json(404, {})
            if not self._authed():
                return
            ids = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["ids"]
            stub.acked += ids
            stub.blobs = [b for b in stub.blobs if b["id"] not in ids]
            self._json(200, {"deleted": ids})

    return H


class KeyIntakeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.stub = Stub()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(self.stub))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.env = {
            **os.environ,
            "KEY_INTAKE_ETC": str(self.dir / "etc"),
            "KEY_INTAKE_HOME": str(self.dir / "home"),
            "KEY_INTAKE_ALLOW_HTTP": "1",
        }
        out = self.run_ki("init", "--worker", f"http://127.0.0.1:{self.server.server_address[1]}", "--install", INSTALL, "--user", getpass.getuser())
        self.assertEqual(out.returncode, 0, out.stderr)
        self.init = json.loads(out.stdout)
        self.stub.token_sha = self.init["token_sha256"]
        self.pub = self.dir / "pub.der"
        self.pub.write_bytes(base64.b64decode(self.init["public_key"]))

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def run_ki(self, *args):
        return subprocess.run(["python3", str(SCRIPT), *args], env=self.env, capture_output=True, text=True)

    def seal(self, item: str, value: str, install: str = INSTALL) -> str:
        pt = f"bbsealed1\n{install}\n{item}\n{value}".encode()
        ct = subprocess.run(
            ["openssl", "pkeyutl", "-encrypt", "-pubin", "-keyform", "DER", "-inkey", str(self.pub),
             "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256"],
            input=pt, capture_output=True, check=True,
        ).stdout
        return base64.b64encode(ct).decode()

    def add(self, bid: str, item: str, ct: str):
        self.stub.blobs.append({"id": bid, "item": item, "ct": ct})

    def test_init_keeps_secrets_private(self):
        etc = self.dir / "etc"
        self.assertEqual(stat.S_IMODE(etc.stat().st_mode), 0o700)
        for f in ("box-key.pem", "token", "config.json"):
            self.assertEqual(stat.S_IMODE((etc / f).stat().st_mode), 0o600, f)
        token = (etc / "token").read_text().strip()
        self.assertNotIn(token, json.dumps(self.init))
        self.assertEqual(self.init["token_sha256"], hashlib.sha256(token.encode()).hexdigest())
        fp = self.run_ki("fingerprint").stdout.strip()
        self.assertEqual(fp, self.init["fp"])
        want = "SHA256:" + base64.b64encode(hashlib.sha256(self.pub.read_bytes()).digest()).decode().rstrip("=")
        self.assertEqual(fp, want)
        # Re-running init keeps the same key and token.
        again = self.run_ki("init", "--worker", f"http://127.0.0.1:{self.server.server_address[1]}", "--install", INSTALL, "--user", getpass.getuser())
        self.assertEqual(json.loads(again.stdout)["fp"], fp)

    def test_init_refuses_plain_http_off_localhost(self):
        out = self.run_ki("init", "--worker", "http://installer.example", "--install", INSTALL, "--user", getpass.getuser())
        self.assertEqual(out.returncode, 2)

    def test_pull_writes_env_files_and_acks(self):
        home = self.dir / "home"
        (home / ".behalfbot").mkdir(parents=True)
        (home / ".behalfbot" / ".env").write_text("KEEP=1\nGITHUB_PAT=old\n")
        self.add("sb_1", "discord_bot_token", self.seal("discord_bot_token", DISCORD))
        self.add("sb_2", "github_pat", self.seal("github_pat", PAT))
        out = self.run_ki("pull")
        self.assertEqual(out.returncode, 0, out.stderr)
        for secret in (DISCORD, PAT):
            self.assertNotIn(secret, out.stdout + out.stderr)
        d = home / ".claude/channels/discord/.env"
        self.assertEqual(d.read_text(), f"DISCORD_BOT_TOKEN={DISCORD}\n")
        self.assertEqual(stat.S_IMODE(d.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((home / ".claude").stat().st_mode), 0o700)
        self.assertEqual((home / ".behalfbot/.env").read_text(), f"KEEP=1\nGITHUB_PAT={PAT}\n")
        self.assertEqual(sorted(self.stub.acked), ["sb_1", "sb_2"])
        self.assertEqual(self.run_ki("pull").stdout.strip(), "nothing waiting")

    def test_refuses_swapped_or_bad_blobs_and_acks_them(self):
        self.add("sb_a", "openai_api_key", self.seal("github_pat", PAT))
        self.add("sb_b", "github_pat", self.seal("github_pat", PAT, install="inst_01KD" + "0" * 22))
        self.add("sb_c", "github_pat", self.seal("github_pat", PAT + "\nEVIL=1"))
        self.add("sb_d", "github_pat", base64.b64encode(os.urandom(512)).decode())
        self.add("sb_e", "ssh_private_key", self.seal("github_pat", PAT))
        out = self.run_ki("pull")
        self.assertEqual(out.returncode, 1)
        self.assertIn("refused openai_api_key: sealed for a different item", out.stderr)
        self.assertIn("refused github_pat: sealed for a different install", out.stderr)
        self.assertIn("refused github_pat: control characters in the value", out.stderr)
        self.assertIn("refused ssh_private_key: not an item this box knows", out.stderr)
        self.assertNotIn(PAT, out.stdout + out.stderr)
        self.assertFalse((self.dir / "home" / ".behalfbot" / ".env").exists())
        self.assertEqual(sorted(self.stub.acked), ["sb_a", "sb_b", "sb_c", "sb_d", "sb_e"])

    def test_refuses_symlinked_target(self):
        home = self.dir / "home"
        home.mkdir()
        elsewhere = self.dir / "elsewhere"
        elsewhere.mkdir()
        os.symlink(elsewhere, home / ".behalfbot")
        self.add("sb_1", "github_pat", self.seal("github_pat", PAT))
        out = self.run_ki("pull")
        self.assertEqual(out.returncode, 1)
        self.assertEqual(list(elsewhere.iterdir()), [])
        self.assertEqual(self.stub.acked, [], "a failed write is not acked, so it retries")

    def test_wrong_token_is_refused(self):
        self.stub.token_sha = "0" * 64
        out = self.run_ki("pull")
        self.assertEqual(out.returncode, 2)
        self.assertIn("answered 401", out.stderr)


if __name__ == "__main__":
    unittest.main()
