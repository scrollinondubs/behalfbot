#!/usr/bin/env python3
"""vault.py - the bot's way into its own Vaultwarden (behalfbot#371).

  vault.py list            names only
  vault.py get <name>      prints the value: use it in a command, never in chat
  vault.py put <name>      saves the one-line value read from stdin, new or changed
  vault.py import          saves many: {"name": "value"} as JSON on stdin. One
                           login for all of them. Prints the names
  vault.py check           exits 0 when the vault opens
  vault.py register        used by vault-setup.sh: creates the owner's account.
                           Reads {"admin_token"} as JSON on stdin

vault-setup.sh copies this to <customer home>/scripts/vault.py, so it runs at
/app/customer/scripts/vault.py inside the container. Its settings are in
<customer home>/secrets/vault/login.json (url, email, password), mode 0600.

Why not rbw: it needs a background agent and a pinentry program, and images up
to December 2026 shipped without the agent. This needs only `cryptography`,
which every chassis image has, so it works in containers that already run.
It does what the Bitwarden web vault does: all keys are derived here, and the
server only ever gets hashes and encrypted values. Items are plain logins, so
the owner sees them in the web vault.

Exit: 0 done, 1 failed with a reason on stderr (never a value), 2 not set up.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from cryptography.hazmat.primitives import hashes, padding, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand

LOGIN = Path(os.environ.get("VAULT_LOGIN") or Path(__file__).resolve().parent.parent / "secrets" / "vault" / "login.json")
ITERATIONS = 600_000
Keys = tuple[bytes, bytes]  # (encryption key, mac key)


class VaultError(Exception):
    pass


# --- Bitwarden's encryption -------------------------------------------------------

def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def encrypt(data: bytes, keys: Keys) -> str:
    """Type 2: AES-256-CBC with an HMAC-SHA256 over iv + ciphertext."""
    iv = os.urandom(16)
    pad = padding.PKCS7(128).padder()
    aes = Cipher(algorithms.AES(keys[0]), modes.CBC(iv)).encryptor()
    ct = aes.update(pad.update(data) + pad.finalize()) + aes.finalize()
    return f"2.{b64(iv)}|{b64(ct)}|{b64(hmac.new(keys[1], iv + ct, hashlib.sha256).digest())}"


def decrypt(text: str, keys: Keys) -> bytes:
    kind, _, rest = text.partition(".")
    if kind != "2":
        raise VaultError(f"unsupported encryption type {kind}")
    iv, ct, mac = (base64.b64decode(p) for p in rest.split("|"))
    if not hmac.compare_digest(mac, hmac.new(keys[1], iv + ct, hashlib.sha256).digest()):
        raise VaultError("an item did not decrypt, wrong key or damaged")
    aes = Cipher(algorithms.AES(keys[0]), modes.CBC(iv)).decryptor()
    unpad = padding.PKCS7(128).unpadder()
    return unpad.update(aes.update(ct) + aes.finalize()) + unpad.finalize()


def master_keys(email: str, password: str, iterations: int) -> tuple[Keys, str]:
    """(keys that wrap the user key, hash that proves the password)"""
    master = hashlib.pbkdf2_hmac("sha256", password.encode(), email.encode(), iterations)
    # One round is what the Bitwarden protocol defines here: the input is already
    # stretched by the line above, and the server hashes the result again.
    proof = hashlib.pbkdf2_hmac("sha256", master, password.encode(), 1)
    enc, mac = (HKDFExpand(hashes.SHA256(), 32, info).derive(master) for info in (b"enc", b"mac"))
    return (enc, mac), b64(proof)


def registration(email: str, password: str) -> dict:
    wrap, proof = master_keys(email, password, ITERATIONS)
    user_key = os.urandom(64)
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_der = private.private_bytes(
        serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    public_der = private.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return {
        "email": email, "name": email.partition("@")[0],
        "masterPasswordHash": proof, "masterPasswordHint": None,
        "key": encrypt(user_key, wrap), "kdf": 0, "kdfIterations": ITERATIONS,
        "keys": {"publicKey": b64(public_der),
                 "encryptedPrivateKey": encrypt(private_der, (user_key[:32], user_key[32:]))},
    }


# --- the server ------------------------------------------------------------------------

class Vault:
    def __init__(self, login: dict):
        self.url = login["url"].rstrip("/")
        self.email = login["email"].strip().lower()
        self.password = login["password"]
        self.token = ""
        self.keys: Keys = (b"", b"")
        self.http = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def call(self, method: str, path: str, body: dict | None = None, form: bool = False):
        data, headers = None, {"Accept": "application/json"}
        if body is not None:
            data = urllib.parse.urlencode(body).encode() if form else json.dumps(body).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        try:
            with self.http.open(urllib.request.Request(self.url + path, data, headers, method=method), timeout=30) as r:
                raw = r.read()
        except urllib.error.HTTPError as exc:
            raise VaultError(f"the vault answered {exc.code} on {path.partition('?')[0]}") from None
        except OSError as exc:
            raise VaultError(f"could not reach the vault ({type(exc).__name__})") from None
        try:
            return json.loads(raw)
        except ValueError:
            return None

    def register(self, admin_token: str) -> str:
        self.call("POST", "/admin", {"token": admin_token}, form=True)
        # An invited account that has not signed up yet has _status 1.
        known = next((u for u in self.call("GET", "/admin/users") or [] if u["email"].lower() == self.email), None)
        if known and known.get("_status") != 1:
            return "exists"
        if not known:
            self.call("POST", "/admin/invite", {"email": self.email})
        self.call("POST", "/identity/accounts/register", registration(self.email, self.password))
        return "created"

    def open(self) -> "Vault":
        """Reuse the last login while it is valid: the server refuses more than
        about ten logins a minute."""
        session = LOGIN.with_name("session.json")
        try:
            saved = json.loads(session.read_text(encoding="utf-8"))
            if saved["for"] == [self.url, self.email] and saved["until"] > time.time() + 60:
                self.token, key = saved["token"], saved["key"]
                wrap, _ = master_keys(self.email, self.password, saved["iterations"])
                user_key = decrypt(key, wrap)
                self.keys = (user_key[:32], user_key[32:])
                self.call("GET", "/api/accounts/revision-date")
                return self
        except (OSError, ValueError, KeyError, TypeError, VaultError):
            self.token = ""
        kdf = {k.lower(): v for k, v in (self.call("POST", "/identity/accounts/prelogin", {"email": self.email}) or {}).items()}
        if kdf.get("kdf") != 0:
            raise VaultError("this account uses a key setting this tool does not know (not PBKDF2)")
        wrap, proof = master_keys(self.email, self.password, int(kdf["kdfiterations"]))
        device = uuid.uuid5(uuid.NAMESPACE_URL, f"behalfbot-vault:{self.email}")  # the same one every time
        got = self.call("POST", "/identity/connect/token", {
            "grant_type": "password", "username": self.email, "password": proof, "scope": "api offline_access",
            "client_id": "cli", "deviceType": "8", "deviceIdentifier": str(device), "deviceName": "behalfbot",
        }, form=True)
        self.token = got["access_token"]
        user_key = decrypt(got["Key"], wrap)
        self.keys = (user_key[:32], user_key[32:])
        fd = os.open(session, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"for": [self.url, self.email], "until": time.time() + int(got["expires_in"]),
                       "token": self.token, "key": got["Key"], "iterations": int(kdf["kdfiterations"])}, f)
        return self

    def items(self) -> list[dict]:
        """Login items of this account: {"id", "name", "raw"}."""
        out = []
        for raw in self.call("GET", "/api/ciphers")["data"]:
            if raw.get("type") != 1 or raw.get("deletedDate") or raw.get("organizationId"):
                continue
            out.append({"id": raw["id"], "name": decrypt(raw["name"], self.item_keys(raw)).decode(), "raw": raw})
        return out

    def item_keys(self, raw: dict) -> Keys:
        # Newer clients may give an item a key of its own.
        if not raw.get("key"):
            return self.keys
        own = decrypt(raw["key"], self.keys)
        return own[:32], own[32:]

    def find(self, name: str) -> dict | None:
        found = [i for i in self.items() if i["name"] == name]
        if len(found) > 1:
            raise VaultError(f"there are {len(found)} items called {name}, remove the extra ones in the web vault")
        return found[0] if found else None

    def get(self, name: str) -> str | None:
        item = self.find(name)
        secret = ((item or {}).get("raw", {}).get("login") or {}).get("password")
        return decrypt(secret, self.item_keys(item["raw"])).decode() if item and secret else None

    def put(self, name: str, value: str) -> None:
        item = self.find(name)
        if item:
            raw, keys = item["raw"], self.item_keys(item["raw"])
            body = {k: raw.get(k) for k in ("type", "name", "notes", "favorite", "folderId", "fields", "reprompt", "key", "passwordHistory")}
            body["login"] = {**(raw.get("login") or {}), "password": encrypt(value.encode(), keys)}
            body["lastKnownRevisionDate"] = raw.get("revisionDate")
            self.call("PUT", f"/api/ciphers/{item['id']}", body)
        else:
            self.call("POST", "/api/ciphers", {
                "type": 1, "name": encrypt(name.encode(), self.keys), "notes": None, "favorite": False, "folderId": None,
                "login": {"username": None, "password": encrypt(value.encode(), self.keys), "totp": None, "uris": None},
            })
        if self.get(name) != value:
            raise VaultError(f"{name} did not read back the same")


def main(argv: list[str]) -> int:
    command, name = (argv + ["", ""])[:2]
    if command not in ("list", "get", "put", "import", "check", "register") or (command in ("get", "put") and not name):
        print(__doc__.split("\n\n")[1], file=sys.stderr)
        return 1
    if not LOGIN.is_file():
        print("vault.py: not set up yet, see docs/managed-install-runbook.md section 9", file=sys.stderr)
        return 2
    try:
        vault = Vault(json.loads(LOGIN.read_text(encoding="utf-8")))
        if command == "register":
            print(vault.register(json.load(sys.stdin)["admin_token"]))
            return 0
        if command == "put":
            value = sys.stdin.read().removesuffix("\n")
            if not value or "\n" in value:
                raise VaultError("the value must be one line on stdin")
            vault.open().put(name, value)
        elif command == "import":
            wanted = json.load(sys.stdin)
            vault.open()
            for key, value in wanted.items():
                vault.put(key, value)
                print(key)
        elif command == "get":
            found = vault.open().get(name)
            if found is None:
                raise VaultError(f"nothing called {name}")
            print(found)
        else:
            items = vault.open().items()
            if command == "list":
                print("\n".join(sorted(i["name"] for i in items)))
    except VaultError as exc:
        print(f"vault.py: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
