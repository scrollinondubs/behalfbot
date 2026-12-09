#!/usr/bin/env python3
"""test_discord_create_webhooks.py - channels and webhooks made with the bot token.

Runs discord-create-webhooks.py against a local stub of the Discord API (no
real server is touched): channels are created once and reused, webhooks the
bot made are reused, the .env gains the keys bootstrap needs without losing
its other lines or its mode, keys already set are kept without --force, and
no secret value reaches stdout.

Run:
    python3 -m pytest chassis/scripts/tests/test_discord_create_webhooks.py -v
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import stat
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

CHASSIS = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("discord_create_webhooks", CHASSIS / "scripts" / "discord-create-webhooks.py")
dcw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dcw)

TOKEN = "stub-bot-token-not-real"
BOT_ID = "900000000000000001"
GUILD = "900000000000000002"


class Stub:
    def __init__(self):
        self.channels = [{"id": "100", "name": "general", "type": 0}, {"id": "101", "name": "voice", "type": 2}]
        self.webhooks: dict[str, list] = {}
        self.guilds = [{"id": GUILD}]
        self.posts: list[str] = []
        self.next_id = 200
        self.user_agents: set[str] = set()


def make_handler(stub: Stub):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def auth_ok(self):
            stub.user_agents.add(self.headers.get("User-Agent", ""))
            if self.headers.get("Authorization") != f"Bot {TOKEN}":
                self.reply(401, {"message": "401: Unauthorized"})
                return False
            return True

        def do_GET(self):
            if not self.auth_ok():
                return
            p = self.path
            if p == "/users/@me":
                return self.reply(200, {"id": BOT_ID})
            if p == "/users/@me/guilds":
                return self.reply(200, stub.guilds)
            if p == f"/guilds/{GUILD}/channels":
                return self.reply(200, stub.channels)
            if p.startswith("/channels/") and p.endswith("/webhooks"):
                return self.reply(200, stub.webhooks.get(p.split("/")[2], []))
            self.reply(404, {})

        def do_POST(self):
            if not self.auth_ok():
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            stub.posts.append(self.path)
            stub.next_id += 1
            nid = str(stub.next_id)
            if self.path == f"/guilds/{GUILD}/channels":
                ch = {"id": nid, "name": body["name"], "type": body["type"]}
                stub.channels.append(ch)
                return self.reply(201, ch)
            if self.path.startswith("/channels/") and self.path.endswith("/webhooks"):
                cid = self.path.split("/")[2]
                wh = {"id": nid, "type": 1, "token": f"whtoken{nid}secret", "name": body["name"], "user": {"id": BOT_ID}}
                stub.webhooks.setdefault(cid, []).append(wh)
                return self.reply(200, wh)
            self.reply(404, {})

    return H


class CreateWebhooks(unittest.TestCase):
    def setUp(self):
        self.stub = Stub()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.stub))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.env = self.home / ".env"
        self.env.write_text("# customer env\nINSTANCE_NAME=Zoë\nOTHER=keep-me\n", encoding="utf-8")
        os.chmod(self.env, 0o600)
        self.patches = [
            mock.patch.object(dcw, "API", f"http://127.0.0.1:{self.server.server_port}"),
            mock.patch.dict(os.environ, {"DISCORD_BOT_TOKEN": TOKEN}),
            mock.patch("pathlib.Path.home", return_value=self.home / "nohome"),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def run_main(self, *extra):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = dcw.main(["--customer-home", str(self.home), *extra])
        return rc, out.getvalue() + err.getvalue()

    def test_creates_channels_webhooks_and_env_keys(self):
        rc, out = self.run_main()
        self.assertEqual(rc, 0, out)
        env = dcw.read_env(self.env)
        self.assertEqual(env["OTHER"], "keep-me")
        self.assertEqual(env["DISCORD_PRIMARY_CHANNEL_ID"], "100")
        ops = env["DISCORD_OPS_CHANNEL_ID"]
        self.assertEqual(env["DISCORD_ALERTS_CHANNEL_ID"], ops)
        self.assertNotEqual(env["DISCORD_BRIEFINGS_CHANNEL_ID"], ops)
        self.assertRegex(env["BRIEFINGS_WEBHOOK_URL"], r"^https://discord\.com/api/webhooks/\d+/whtoken\d+secret$")
        self.assertRegex(env["OPS_WEBHOOK_URL"], r"^https://discord\.com/api/webhooks/\d+/whtoken\d+secret$")
        self.assertEqual(stat.S_IMODE(self.env.stat().st_mode), 0o600)
        self.assertNotIn("whtoken", out)
        self.assertNotIn(TOKEN, out)
        self.assertTrue(all(ua.startswith("DiscordBot (") for ua in self.stub.user_agents))

    def test_rerun_creates_nothing(self):
        self.run_main()
        posts = list(self.stub.posts)
        before = self.env.read_text(encoding="utf-8")
        rc, out = self.run_main()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.stub.posts, posts)
        self.assertEqual(self.env.read_text(encoding="utf-8"), before)
        self.assertIn("webhook reused", out)

    def test_keeps_existing_keys_without_force(self):
        with open(self.env, "a", encoding="utf-8") as f:
            f.write("OPS_WEBHOOK_URL=https://discord.com/api/webhooks/1/old\n")
        rc, out = self.run_main()
        self.assertEqual(rc, 0, out)
        self.assertEqual(dcw.read_env(self.env)["OPS_WEBHOOK_URL"], "https://discord.com/api/webhooks/1/old")
        self.assertIn("OPS_WEBHOOK_URL: already set, kept", out)
        rc, out = self.run_main("--force")
        self.assertNotEqual(dcw.read_env(self.env)["OPS_WEBHOOK_URL"], "https://discord.com/api/webhooks/1/old")

    def test_dry_run_changes_nothing(self):
        before = self.env.read_text(encoding="utf-8")
        rc, out = self.run_main("--dry-run")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.stub.posts, [])
        self.assertEqual(self.env.read_text(encoding="utf-8"), before)

    def test_several_servers_need_guild_id(self):
        self.stub.guilds.append({"id": "900000000000000003"})
        rc, out = self.run_main()
        self.assertEqual(rc, 2)
        self.assertIn("--guild-id", out)
        rc, out = self.run_main("--guild-id", GUILD)
        self.assertEqual(rc, 0, out)

    def test_bad_token_reports_status_only(self):
        with mock.patch.dict(os.environ, {"DISCORD_BOT_TOKEN": "wrong-token"}):
            rc, out = self.run_main()
        self.assertEqual(rc, 1)
        self.assertIn("HTTP 401", out)
        self.assertNotIn("wrong-token", out)

    def test_token_from_channel_env_file(self):
        chan = self.home / "nohome" / ".claude" / "channels" / "discord"
        chan.mkdir(parents=True)
        (chan / ".env").write_text(f"DISCORD_BOT_TOKEN={TOKEN}\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"DISCORD_BOT_TOKEN": ""}):
            rc, out = self.run_main("--dry-run")
        self.assertEqual(rc, 0, out)


if __name__ == "__main__":
    unittest.main()
