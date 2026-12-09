#!/usr/bin/env python3
"""discord-create-webhooks.py - create the #briefings and #ops channels and webhooks with the bot token.

The bot-identity pre-flight needs BRIEFINGS_WEBHOOK_URL and OPS_WEBHOOK_URL,
and bootstrap-discord-access.sh needs the DISCORD_*_CHANNEL_ID values. Making
a customer click through Edit Channel > Integrations > Webhooks twice is the
slowest part of an install, and the bot can do it: the invite link grants
Manage Channels and Manage Webhooks.

In the one server the bot is in (or --guild-id), this:
  - finds or creates text channels named "briefings" and "ops"
  - reuses a webhook the bot already made in each, else creates one
  - upserts into the customer .env: BRIEFINGS_WEBHOOK_URL, OPS_WEBHOOK_URL,
    DISCORD_BRIEFINGS_CHANNEL_ID, DISCORD_OPS_CHANNEL_ID,
    DISCORD_ALERTS_CHANNEL_ID (the ops channel, unless already set) and
    DISCORD_PRIMARY_CHANNEL_ID (the --primary-channel by name, if found)

Keys already set in .env are left alone unless --force. Values are never
printed: only key names and what happened to each. The .env is rewritten in
place, so its owner and mode stay as they were.

Token: DISCORD_BOT_TOKEN from the environment, else
~/.claude/channels/discord/.env (where the key form puts it), else the
customer .env.

Usage:
  discord-create-webhooks.py [--customer-home DIR] [--env FILE] [--guild-id ID]
                             [--primary-channel NAME] [--webhook-name NAME]
                             [--force] [--dry-run]

Exit codes: 0 done, 1 Discord or file error, 2 bad input (no token, no or
several servers without --guild-id).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

API = os.environ.get("DISCORD_API_BASE", "https://discord.com/api/v10").rstrip("/")
# Discord answers urllib's default User-Agent with a 403.
UA = "DiscordBot (https://github.com/scrollinondubs/behalfbot, 1)"
TEXT_CHANNEL = 0
INCOMING_WEBHOOK = 1


class DiscordError(Exception):
    pass


def read_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.is_file():
        return env
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export "):]
        key, _, value = line.partition("=")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        env[key.strip()] = value
    return env


def find_token(env_file: Path) -> str:
    candidates = [os.environ.get("DISCORD_BOT_TOKEN", "")]
    candidates.append(read_env(Path.home() / ".claude" / "channels" / "discord" / ".env").get("DISCORD_BOT_TOKEN", ""))
    candidates.append(read_env(env_file).get("DISCORD_BOT_TOKEN", ""))
    return next((c for c in candidates if c), "")


def call(token: str, method: str, path: str, body: dict | None = None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("Authorization", f"Bot {token}")
    req.add_header("User-Agent", UA)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read() or b"null")
    except urllib.error.HTTPError as e:
        # The body can echo request details; the status is enough to act on.
        hint = {401: "token rejected", 403: "missing permission (Manage Channels / Manage Webhooks?)",
                404: "not found", 429: "rate limited, retry in a minute"}.get(e.code, "")
        raise DiscordError(f"{method} {path.split('?')[0]}: HTTP {e.code} {hint}".rstrip()) from None
    except urllib.error.URLError as e:
        raise DiscordError(f"{method} {path}: {e.reason}") from None


def pick_guild(token: str, guild_id: str | None) -> str:
    if guild_id:
        return guild_id
    guilds = call(token, "GET", "/users/@me/guilds") or []
    if len(guilds) == 1:
        return str(guilds[0]["id"])
    if not guilds:
        raise ValueError("the bot is in no server yet: send the customer the invite link first")
    raise ValueError(f"the bot is in {len(guilds)} servers: pass --guild-id")


def ensure_channel(token: str, guild: str, channels: list[dict], name: str, dry_run: bool) -> tuple[str, str]:
    for ch in channels:
        if ch.get("type") == TEXT_CHANNEL and ch.get("name") == name:
            return str(ch["id"]), "found"
    if dry_run:
        return "", "would create"
    ch = call(token, "POST", f"/guilds/{guild}/channels", {"name": name, "type": TEXT_CHANNEL})
    return str(ch["id"]), "created"


def ensure_webhook(token: str, channel_id: str, bot_id: str, name: str, dry_run: bool) -> tuple[str, str]:
    if not channel_id:
        return "", "would create"
    for wh in call(token, "GET", f"/channels/{channel_id}/webhooks") or []:
        if wh.get("type") == INCOMING_WEBHOOK and wh.get("token") and str((wh.get("user") or {}).get("id")) == bot_id:
            return f"https://discord.com/api/webhooks/{wh['id']}/{wh['token']}", "reused"
    if dry_run:
        return "", "would create"
    wh = call(token, "POST", f"/channels/{channel_id}/webhooks", {"name": name})
    return f"https://discord.com/api/webhooks/{wh['id']}/{wh['token']}", "created"


def upsert_env(path: Path, updates: dict[str, str], force: bool, dry_run: bool) -> dict[str, str]:
    current = read_env(path)
    outcome: dict[str, str] = {}
    lines = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
    for key, value in updates.items():
        if not value:
            continue
        if current.get(key) == value:
            outcome[key] = "unchanged"
            continue
        if current.get(key) and not force:
            outcome[key] = "already set, kept (--force to replace)"
            continue
        outcome[key] = "replaced" if current.get(key) else "added"
        kept = [ln for ln in lines if not ln.strip().removeprefix("export ").startswith(f"{key}=")]
        lines = kept + [f"{key}={value}"]
    if dry_run or not any(v in ("added", "replaced") for v in outcome.values()):
        return outcome
    text = "\n".join(lines) + "\n"
    if path.exists():
        # Rewrite in place: a new file would take this process's owner, and
        # bootstrap often runs as root against the bot user's .env.
        with open(path, "r+", encoding="utf-8") as f:
            f.seek(0)
            f.write(text)
            f.truncate()
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
    return outcome


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--customer-home", default=os.environ.get("CUSTOMER_HOME") or str(Path.home() / ".behalfbot"))
    ap.add_argument("--env", help="customer .env (default: <customer-home>/.env)")
    ap.add_argument("--guild-id")
    ap.add_argument("--primary-channel", default="general", help="name of the conversation channel (default: general)")
    ap.add_argument("--webhook-name", help="webhook display name (default: INSTANCE_NAME from .env)")
    ap.add_argument("--force", action="store_true", help="replace keys already set in .env")
    ap.add_argument("--dry-run", action="store_true", help="look only: create nothing, write nothing")
    args = ap.parse_args(argv)

    env_file = Path(args.env) if args.env else Path(args.customer_home).expanduser() / ".env"
    token = find_token(env_file)
    if not token:
        print("ERROR: no DISCORD_BOT_TOKEN in the environment, ~/.claude/channels/discord/.env or " + str(env_file), file=sys.stderr)
        return 2
    existing = read_env(env_file)
    webhook_name = args.webhook_name or existing.get("INSTANCE_NAME") or "Behalf.bot"

    try:
        bot_id = str(call(token, "GET", "/users/@me")["id"])
        guild = pick_guild(token, args.guild_id)
        channels = call(token, "GET", f"/guilds/{guild}/channels") or []
        updates: dict[str, str] = {}
        for name, key in (("briefings", "BRIEFINGS"), ("ops", "OPS")):
            ch_id, ch_state = ensure_channel(token, guild, channels, name, args.dry_run)
            url, wh_state = ensure_webhook(token, ch_id, bot_id, webhook_name, args.dry_run)
            print(f"  #{name}: channel {ch_state}, webhook {wh_state}")
            updates[f"DISCORD_{key}_CHANNEL_ID"] = ch_id
            updates[f"{key}_WEBHOOK_URL"] = url
        if not existing.get("DISCORD_ALERTS_CHANNEL_ID"):
            updates["DISCORD_ALERTS_CHANNEL_ID"] = updates["DISCORD_OPS_CHANNEL_ID"]
        primary = next((str(c["id"]) for c in channels
                        if c.get("type") == TEXT_CHANNEL and c.get("name") == args.primary_channel), "")
        if primary:
            updates["DISCORD_PRIMARY_CHANNEL_ID"] = primary
        else:
            print(f"  no #{args.primary_channel} channel found: set DISCORD_PRIMARY_CHANNEL_ID by hand or pass --primary-channel")
    except DiscordError as e:
        print(f"ERROR: Discord API: {e}", file=sys.stderr)
        return 1
    except ValueError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2

    try:
        outcome = upsert_env(env_file, updates, args.force, args.dry_run)
    except OSError as e:
        print(f"ERROR: could not update {env_file}: {e.strerror}", file=sys.stderr)
        return 1
    prefix = "[dry-run] " if args.dry_run else ""
    for key, state in outcome.items():
        print(f"  {prefix}{key}: {state}")
    print(f"{prefix}done: {env_file}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
