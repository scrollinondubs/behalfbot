#!/usr/bin/env python3
"""hydrate-claude-md.py - render $CUSTOMER_HOME/CLAUDE.md from chassis/CLAUDE.md.template.

Fills each {{PLACEHOLDER}} from chassis.config.yaml, then the customer .env
(or the process environment), then a neutral default. Never overwrites an
existing CLAUDE.md: that file belongs to the installer once it exists. Lists
every placeholder that fell back to a default, so the operator knows what to
edit by hand, and any that are still unresolved.

Usage:
  hydrate-claude-md.py [--customer-home DIR] [--config FILE] [--env FILE]
                       [--template FILE] [--output FILE] [--dry-run]

Exit codes: 0 written (or already present), 2 written with unresolved
placeholders, 1 error.
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import re
import sys
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
CHASSIS_DIR = SCRIPTS.parent

_spec = importlib.util.spec_from_file_location("bootstrap_claude_project", SCRIPTS / "bootstrap-claude-project.py")
_bcp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bcp)  # type: ignore[union-attr]
load_config, identity_names, render, _real = _bcp.load_config, _bcp.identity_names, _bcp.render, _bcp._real

TOKEN = re.compile(r"\{\{([A-Z_]+)\}\}")


def load_env(path: Path | None) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path or not path.is_file():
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


def _get(config: dict, *path: str) -> str:
    node: object = config
    for key in path:
        if not isinstance(node, dict):
            return ""
        node = node.get(key)
    value = _real(node)
    # Template values like "<agent-name>@<agent-domain>" are not real either.
    return "" if "<" in value or "${" in value else value


def chassis_dir() -> str:
    # Inside the container the template's contract is /app/chassis.
    return "/app/chassis" if Path("/app/chassis").is_dir() else str(CHASSIS_DIR)


def values(config: dict, env: dict[str, str]) -> tuple[dict[str, str], list[str]]:
    def setting(key: str) -> str:
        return _real(env.get(key)) or _real(os.environ.get(key))

    defaulted: list[str] = []

    def pick(name: str, *candidates: str, default: str) -> str:
        for c in candidates:
            if c:
                return c
        defaulted.append(name)
        return default

    instance, installer = identity_names(config)
    if instance == "Assistant":
        defaulted.append("INSTANCE_NAME")
    if installer == "the principal":
        defaulted.append("INSTALLER_NAME")

    def channel(key: str, default: str) -> str:
        label = _get(config, "discord_channels", f"{key}_label").lstrip("#")
        return pick(f"{key.upper()}_CHANNEL", setting(f"{key.upper()}_CHANNEL"), label, default=default)

    v = {
        "INSTANCE_NAME": instance,
        "INSTANCE_NAME_LOWERCASE": instance.lower(),
        "INSTALLER_NAME": installer,
        "INSTALLER_PRIMARY_EMAIL": pick("INSTALLER_PRIMARY_EMAIL", setting("INSTALLER_PRIMARY_EMAIL"),
                                        default=f"{installer}'s personal address"),
        "INSTANCE_DOMAIN": pick("INSTANCE_DOMAIN", setting("INSTANCE_DOMAIN"),
                                _get(config, "identity", "assistant", "email").partition("@")[2],
                                default="<agent-domain>"),
        "MACHINE_DESCRIPTION": pick("MACHINE_DESCRIPTION", setting("MACHINE_DESCRIPTION"),
                                    _get(config, "deployment", "target"), default="this host"),
        "INSTALLER_PRIMARY_FOCUS": pick("INSTALLER_PRIMARY_FOCUS", setting("INSTALLER_PRIMARY_FOCUS"),
                                        default=f"whatever {installer} needs most from week to week"),
        "ONE_PARAGRAPH_JOB_DESCRIPTION": pick("ONE_PARAGRAPH_JOB_DESCRIPTION", setting("ONE_PARAGRAPH_JOB_DESCRIPTION"),
                                              default=f"give {installer} more leverage on their own work and projects"),
        "INSTALLER_CONTEXT_DOC_PATH": pick("INSTALLER_CONTEXT_DOC_PATH", setting("INSTALLER_CONTEXT_DOC_PATH"),
                                           default="`INSTALL_PROFILE.md`"),
        "INSTALLER_GITHUB_OWNER": pick("INSTALLER_GITHUB_OWNER", setting("INSTALLER_GITHUB_OWNER"),
                                       default="<github-owner>"),
        "INSTANCE_LABEL": pick("INSTANCE_LABEL", setting("INSTANCE_LABEL"), default=instance.lower()),
        "INSTALLER_DEFAULT_WORK": pick("INSTALLER_DEFAULT_WORK", setting("INSTALLER_DEFAULT_WORK"),
                                       default="the open items in `INSTALL_PROFILE.md`"),
        "PRIMARY_CHANNEL": channel("primary", "primary"),
        "OPS_CHANNEL": channel("ops", "ops"),
        "BRIEFINGS_CHANNEL": channel("briefings", "briefings"),
        "HEALTH_CHANNEL": channel("health", "health"),
        "SOCIAL_CHANNEL": channel("social", "social"),
        "SECOND_BRAIN_BACKEND": pick("SECOND_BRAIN_BACKEND", _get(config, "second_brain", "backend"), default="notion"),
        "CHASSIS_DIR": chassis_dir(),
    }
    return v, defaulted


def hydrate(template: str, v: dict[str, str], agent_email: str) -> str:
    # The "> **Template.** Replace {{PLACEHOLDER}} ..." note is for the template only.
    text = "".join(ln for ln in template.splitlines(keepends=True) if not ln.startswith("> **Template.**"))
    # Hints that only make sense before the value is filled in.
    text = re.sub(r'(\{\{MACHINE_DESCRIPTION\}\}) \(e\.g\. "[^"]*"\)', r"\1", text)
    text = re.sub(r"(\{\{INSTALLER_PRIMARY_FOCUS\}\}) \(one sentence describing[^)]*\)", r"\1", text)
    if agent_email:
        text = text.replace("{{INSTANCE_NAME_LOWERCASE}}@{{INSTANCE_DOMAIN}}", agent_email)
    return render(text, v)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--customer-home", default=os.environ.get("CUSTOMER_HOME") or str(Path.home() / ".behalfbot"))
    ap.add_argument("--config")
    ap.add_argument("--env")
    ap.add_argument("--template", default=str(CHASSIS_DIR / "CLAUDE.md.template"))
    ap.add_argument("--output")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    home = Path(args.customer_home).expanduser()
    out = Path(args.output) if args.output else home / "CLAUDE.md"
    if out.exists():
        print(f"[claude-md] {out} already exists, left alone (delete it and re-run to re-render)")
        return 0
    template = Path(args.template)
    if not template.is_file():
        print(f"[claude-md] ERROR: template missing: {template}", file=sys.stderr)
        return 1

    config = load_config(Path(args.config) if args.config else home / "chassis.config.yaml")
    env = load_env(Path(args.env) if args.env else home / ".env")
    v, defaulted = values(config, env)
    agent_email = _get(config, "identity", "assistant", "email") or _real(env.get("INSTANCE_EMAIL"))
    text = hydrate(template.read_text(encoding="utf-8"), v, agent_email)
    left = sorted(set(TOKEN.findall(text)))

    if args.dry_run:
        print(f"[claude-md] [dry-run] would write {out}")
    else:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
        print(f"[claude-md] wrote {out} (assistant: {v['INSTANCE_NAME']}, principal: {v['INSTALLER_NAME']})")
    if defaulted:
        print(f"[claude-md] defaults used, edit by hand if they matter: {', '.join(sorted(set(defaulted)))}")
    if left:
        print(f"[claude-md] WARN: unresolved placeholders: {', '.join(left)}")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
