#!/usr/bin/env python3
"""test_hydrate_claude_md.py - bootstrap step 6 renders CLAUDE.md from the template.

Bootstrap only logged a TODO here, so every install had its CLAUDE.md filled
in by hand with sed. These tests drive hydrate-claude-md.py against temp
installs: no {{PLACEHOLDER}} survives, config and .env values win over
defaults, values with sed-hostile characters come through intact, and an
existing CLAUDE.md is never overwritten.

Run:
    python3 -m pytest chassis/scripts/tests/test_hydrate_claude_md.py -v
"""
from __future__ import annotations

import importlib.util
import io
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

CHASSIS = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("hydrate_claude_md", CHASSIS / "scripts" / "hydrate-claude-md.py")
hcm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hcm)

CONFIG = """identity:
  principal:
    full_name: Ana & Co / Example
  assistant:
    name: Zoë
    email: zoe-agent@example.org
discord_channels:
  primary_label: chat
second_brain:
  backend: siyuan
"""


class HydrateClaudeMd(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "chassis.config.yaml").write_text(CONFIG, encoding="utf-8")
        (self.home / ".env").write_text("INSTALLER_GITHUB_OWNER=zoe-bot\nMACHINE_DESCRIPTION='Linux | VPS'\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_main(self, *extra):
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = hcm.main(["--customer-home", str(self.home), *extra])
        return rc, buf.getvalue()

    def test_renders_every_placeholder(self):
        rc, out = self.run_main()
        self.assertEqual(rc, 0, out)
        text = (self.home / "CLAUDE.md").read_text(encoding="utf-8")
        self.assertNotIn("{{", text)
        self.assertNotIn("> **Template.**", text)
        self.assertIn("- **Name:** Zoë", text)
        self.assertIn("Autonomous assistant to Ana & Co / Example", text)
        self.assertIn("- **Machine:** Linux | VPS\n", text)
        self.assertIn("`zoe-agent@example.org` (agent-side)", text)
        self.assertIn("| `#chat` |", text)
        self.assertIn("Second brain (siyuan,", text)
        self.assertIn("`zoe-bot/Zoë`", text)

    def test_reports_defaults(self):
        _, out = self.run_main()
        self.assertIn("defaults used", out)
        self.assertIn("OPS_CHANNEL", out)
        self.assertNotIn("PRIMARY_CHANNEL", out)

    def test_never_overwrites(self):
        (self.home / "CLAUDE.md").write_text("mine\n", encoding="utf-8")
        rc, out = self.run_main()
        self.assertEqual(rc, 0)
        self.assertIn("left alone", out)
        self.assertEqual((self.home / "CLAUDE.md").read_text(encoding="utf-8"), "mine\n")

    def test_template_config_values_are_not_used(self):
        (self.home / "chassis.config.yaml").write_text(
            "identity:\n  assistant:\n    name: <agent-name>\n    email: <agent-name>@<agent-domain>\n", encoding="utf-8")
        rc, out = self.run_main()
        self.assertEqual(rc, 0, out)
        text = (self.home / "CLAUDE.md").read_text(encoding="utf-8")
        self.assertNotIn("<agent-name>@", text)
        self.assertIn("INSTANCE_NAME", out)

    def test_dry_run_writes_nothing(self):
        rc, out = self.run_main("--dry-run")
        self.assertEqual(rc, 0)
        self.assertFalse((self.home / "CLAUDE.md").exists())


if __name__ == "__main__":
    unittest.main()
