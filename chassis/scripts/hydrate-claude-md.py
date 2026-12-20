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
                       [--check | --add-missing]

--check        says which safety sections an existing CLAUDE.md lacks, writes
               nothing (exit 3 when any is missing).
--add-missing  appends those sections, rendered, to the end of an existing
               CLAUDE.md and keeps a copy of the old file. Everything already
               in the file stays as it is.

Exit codes: 0 written (or already present), 2 written with unresolved
placeholders, 3 --check found a section missing, 1 error.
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
# No install may run without these: what the bot must never do by itself.
SAFETY_SECTIONS = ("Email Routing", "Hard Limits", "Safety")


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


def sections(text: str) -> dict[str, str]:
    """Level-2 sections by title. A '## ' line inside a code fence is not one."""
    out: dict[str, list[str]] = {}
    current, fenced = None, False
    for line in text.splitlines(keepends=True):
        if line.lstrip().startswith("```"):
            fenced = not fenced
        if not fenced and line.startswith("## "):
            current = line[3:].strip()
            out.setdefault(current, [])
        if current is not None:
            out[current].append(line)
    return {k: "".join(v).rstrip().removesuffix("---").rstrip() + "\n" for k, v in out.items()}


def missing_sections(text: str) -> list[str]:
    have = {title.lower() for title, body in sections(text).items() if len(body.strip().splitlines()) > 1}
    return [s for s in SAFETY_SECTIONS if s.lower() not in have]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--customer-home", default=os.environ.get("CUSTOMER_HOME") or str(Path.home() / ".behalfbot"))
    ap.add_argument("--config")
    ap.add_argument("--env")
    ap.add_argument("--template", default=str(CHASSIS_DIR / "CLAUDE.md.template"))
    ap.add_argument("--output")
    ap.add_argument("--dry-run", action="store_true")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--add-missing", action="store_true")
    args = ap.parse_args(argv)

    home = Path(args.customer_home).expanduser()
    out = Path(args.output) if args.output else home / "CLAUDE.md"
    lacking = missing_sections(out.read_text(encoding="utf-8")) if out.exists() else list(SAFETY_SECTIONS)
    if args.check:
        if lacking:
            print(f"CLAUDE.md lacks: {', '.join(lacking)}" if out.exists() else "there is no CLAUDE.md")
            return 3
        print("[claude-md] all safety sections present")
        return 0
    adding = args.add_missing and out.exists()
    if adding and not lacking:
        print(f"[claude-md] {out} has every safety section, left alone")
        return 0
    if out.exists() and not adding:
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
    if adding:
        old = out.read_text(encoding="utf-8")
        wanted = sections(text)
        text = old.rstrip() + "\n\n" + "\n".join(wanted[s] for s in lacking)
        if not args.dry_run:
            backup = out.with_name(out.name + ".bak-safety")
            backup.write_text(old, encoding="utf-8")
            print(f"[claude-md] adding: {', '.join(lacking)} (old file kept as {backup.name})")
        defaulted = [d for d in defaulted if any("{{" + d + "}}" in s for s in
                     (sections(template.read_text(encoding="utf-8"))[t] for t in lacking))]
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
