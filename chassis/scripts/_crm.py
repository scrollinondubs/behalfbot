"""CRM: contacts, lists and memberships in the chassis Postgres.

A list is anything people are tracked against (an event, an outreach batch).
Status, headcount and follow-up dates sit on the membership, so a contact is
entered once and reused by every list. Schema: chassis/db/migrations/003_crm.sql.

A list with stages is a pipeline (004_crm_pipeline.sql). Its members are
targets: an organisation, a contact, or both, each with a stage, an owner and
a dated next step. crm_suppressions is the do-not-contact list that outreach
tools check before they draft anything.

A target (a deal) can have several contacts, each with a role in that deal
(005_crm_deal_contacts.sql). One of them is the primary, mirrored in
crm_memberships.contact_id; set_primary changes it through that column and a
trigger moves the flag.

The dashboard tab (chassis/dashboard/core/crm.py) is the main caller; an
install-side import script can use Store directly. Connection and DSN handling
come from chassis.db, so the env vars are the ones it documents
(CHASSIS_PG_DSN, then BEHALFBOT_PG_DSN, then JAX_PG_DSN).
"""
from __future__ import annotations

import re
import sys
from datetime import date
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.append(str(REPO_ROOT))
from chassis.db.connection import DSN_ENV_VARS, ChassisDBUnavailable  # noqa: E402

STATUSES = ("invited", "yes", "maybe", "no", "unknown")
COMING = ("yes", "maybe")
MAX_HEADCOUNT = 999
MAX_TEXT = 4000
CONTACT_FIELDS = ("name", "email", "phone", "whatsapp", "notes")
LIST_FIELDS = ("name", "event_date", "notes", "stages")
MEMBER_FIELDS = ("status", "headcount", "channel", "invited_on", "last_followup_on", "notes")
ORG_FIELDS = ("name", "domain", "website", "notes")
TARGET_FIELDS = ("stage", "owner", "next_step", "next_step_on", "notes")
DEFAULT_STAGES = ("researching", "drafted", "sent", "replied", "meeting", "won", "lost", "paused")
SUPPRESSION_REASONS = ("opt_out", "bounce", "complaint", "manual")
DEAL_ROLES = ("champion", "decision_maker", "budget_owner", "technical", "gatekeeper", "finance", "legal",
              "user", "other")
MAX_STAGES = 20
STAGE_RE = re.compile(r"^[a-z0-9][a-z0-9 _-]{0,39}$")
DOMAIN_RE = re.compile(r"^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
OWNER_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,39}$")

UNDEFINED_TABLE = "42P01"


class CrmError(ValueError):
    """Bad input, or a change the data does not allow. Shown to the user."""


class CrmUnavailable(RuntimeError):
    """The CRM cannot reach its tables. reason is one of chassis.db's
    ('unconfigured', 'driver_missing', 'unreachable') or 'no_tables'."""

    def __init__(self, message: str, reason: str) -> None:
        super().__init__(message)
        self.reason = reason


# ---- input cleaning ------------------------------------------------------------

def _text(value: Any, label: str, required: bool = False) -> str | None:
    text = "" if value is None else str(value).strip()
    if not text:
        if required:
            raise CrmError(f"{label} is required")
        return None
    if len(text) > MAX_TEXT:
        raise CrmError(f"{label} is too long")
    return text


def _date(value: Any, label: str) -> date | None:
    text = _text(value, label)
    if text is None:
        return None
    try:
        return date.fromisoformat(text)
    except ValueError:
        raise CrmError(f"{label} must be a date like 2026-01-31") from None


def clean_contact(form: dict) -> dict:
    out = {f: _text(form.get(f), f.capitalize()) for f in CONTACT_FIELDS}
    out["name"] = _text(form.get("name"), "Name", required=True)
    return out


def clean_stages(value: Any) -> list[str] | None:
    """Comma or newline separated stage names, in board order. Blank: an event list."""
    if isinstance(value, (list, tuple)):
        parts = [str(v) for v in value]
    else:
        parts = re.split(r"[,\n]", "" if value is None else str(value))
    stages: list[str] = []
    for part in parts:
        stage = part.strip().lower()
        if not stage:
            continue
        if not STAGE_RE.match(stage):
            raise CrmError(f"stage '{stage[:40]}' must be letters, numbers, spaces, - or _")
        if stage in stages:
            raise CrmError(f"stage '{stage}' is listed twice")
        stages.append(stage)
    if len(stages) > MAX_STAGES:
        raise CrmError(f"at most {MAX_STAGES} stages")
    return stages or None


def clean_list(form: dict) -> dict:
    return {"name": _text(form.get("name"), "Name", required=True),
            "event_date": _date(form.get("event_date"), "Date"),
            "notes": _text(form.get("notes"), "Notes"),
            "stages": clean_stages(form.get("stages"))}


def norm_domain(value: Any) -> str | None:
    """example.com from 'https://www.Example.com/about', or None when blank."""
    text = _text(value, "Domain")
    if text is None:
        return None
    text = text.lower()
    text = re.sub(r"^[a-z][a-z0-9+.-]*://", "", text)
    text = text.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    text = text.rsplit("@", 1)[-1].split(":", 1)[0].strip(".")
    if text.startswith("www."):
        text = text[4:]
    if not DOMAIN_RE.match(text):
        raise CrmError("domain must look like example.com")
    return text


def clean_org(form: dict) -> dict:
    return {"name": _text(form.get("name"), "Organisation name", required=True),
            "domain": norm_domain(form.get("domain")),
            "website": _text(form.get("website"), "Website"),
            "notes": _text(form.get("notes"), "Notes")}


def clean_stage(stage: Any, stages: list[str] | tuple[str, ...] | None) -> str:
    """The stage, lowercased, when the list has it; a CrmError otherwise."""
    if not stages:
        raise CrmError("this list has no stages; it is an event list")
    text = ("" if stage is None else str(stage)).strip().lower()
    if not text:
        return stages[0]
    if text not in stages:
        raise CrmError(f"stage must be one of {', '.join(stages)}")
    return text


def clean_target(form: dict, stages: list[str] | tuple[str, ...] | None, partial: bool = False) -> dict:
    """Validated pipeline fields. partial keeps only the fields the form sent."""
    owner = _text(form.get("owner"), "Owner")
    if owner is not None:
        owner = owner.lower()
        if not OWNER_RE.match(owner):
            raise CrmError("owner must be one short name, like sean or jax")
    out = {"stage": clean_stage(form.get("stage"), stages),
           "owner": owner,
           "next_step": _text(form.get("next_step"), "Next step"),
           "next_step_on": _date(form.get("next_step_on"), "Next step date"),
           "notes": _text(form.get("notes"), "Notes")}
    return {k: v for k, v in out.items() if k in form} if partial else out


def norm_address(value: Any) -> str | None:
    text = ("" if value is None else str(value)).strip().lower()
    if not text:
        return None
    if text.count("@") != 1 or not text.split("@")[0] or not DOMAIN_RE.match(text.split("@")[1]):
        raise CrmError("address must look like name@example.com")
    return text


def clean_member(form: dict, partial: bool = False) -> dict:
    """Validated membership fields. partial keeps only the fields the form sent."""
    status = (form.get("status") or "invited").strip().lower()
    if status not in STATUSES:
        raise CrmError(f"status must be one of {', '.join(STATUSES)}")
    raw = (form.get("headcount") or "").strip()
    if not raw:
        headcount = 1
    else:
        try:
            headcount = int(raw)
        except ValueError:
            raise CrmError("headcount must be a whole number") from None
        if not 0 <= headcount <= MAX_HEADCOUNT:
            raise CrmError(f"headcount must be between 0 and {MAX_HEADCOUNT}")
    out = {"status": status, "headcount": headcount,
           "channel": _text(form.get("channel"), "Channel"),
           "invited_on": _date(form.get("invited_on"), "Invited on"),
           "last_followup_on": _date(form.get("last_followup_on"), "Last follow-up"),
           "notes": _text(form.get("notes"), "Notes")}
    return {k: v for k, v in out.items() if k in form} if partial else out


def summarize_stages(members: list[dict], stages: list[str] | tuple[str, ...]) -> dict:
    """Targets per stage, in board order. A stage the list no longer has counts as 'other'."""
    counts = {s: 0 for s in stages}
    other = 0
    for m in members:
        if m.get("stage") in counts:
            counts[m["stage"]] += 1
        else:
            other += 1
    return {"counts": counts, "other": other, "total": len(members)}


def clean_role(value: Any) -> str:
    text = ("" if value is None else str(value)).strip().lower().replace(" ", "_").replace("-", "_")
    if not text:
        return "other"
    if text not in DEAL_ROLES:
        raise CrmError(f"role must be one of {', '.join(DEAL_ROLES)}")
    return text


def clean_deal_contact(form: dict, partial: bool = False) -> dict:
    """Role and notes for a contact on a deal. partial keeps only the fields the form sent."""
    out = {"role": clean_role(form.get("role")), "notes": _text(form.get("notes"), "Notes")}
    return {k: v for k, v in out.items() if k in form} if partial else out


def parse_id(value: Any, label: str = "id") -> int:
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        raise CrmError(f"{label} is not valid") from None
    if n <= 0:
        raise CrmError(f"{label} is not valid")
    return n


def summarize(members: list[dict]) -> dict:
    """Counts per status, and how many people the yes and maybe answers add up to."""
    counts = {s: 0 for s in STATUSES}
    heads = {s: 0 for s in STATUSES}
    for m in members:
        s = m.get("status") if m.get("status") in counts else "unknown"
        counts[s] += 1
        heads[s] += int(m.get("headcount") or 0)
    return {"counts": counts, "total": len(members),
            "headcount_yes": heads["yes"], "headcount_maybe": heads["maybe"],
            "headcount_coming": heads["yes"] + heads["maybe"]}


# ---- store ---------------------------------------------------------------------

def default_connect():
    from chassis.db.connection import connect
    return connect(dict_rows=True)


def unavailable_hint(reason: str) -> str:
    if reason == "unconfigured":
        return (f"Set {DSN_ENV_VARS[0]} (or {' / '.join(DSN_ENV_VARS[1:])}) in the dashboard's "
                "environment to a Postgres DSN reachable from where the dashboard runs, then restart it.")
    if reason == "driver_missing":
        return "Install the driver for the python that runs the dashboard: pip install 'psycopg[binary]'."
    if reason == "no_tables":
        return "The CRM tables are missing. From the chassis checkout, with the same DSN set, run: python3 -m chassis.db.migrate"
    return "Check that Postgres is running and that the DSN host and port are reachable from the dashboard."


class Store:
    """One short connection per call. connect returns a psycopg connection
    with dict rows; tests and other apps can pass their own."""

    def __init__(self, connect: Callable[[], Any] | None = None) -> None:
        self._connect = connect or default_connect

    def _run(self, fn: Callable[[Any], Any]) -> Any:
        try:
            conn = self._connect()
        except ChassisDBUnavailable as e:
            raise CrmUnavailable(str(e), e.reason) from e
        try:
            with conn.cursor() as cur:
                result = fn(cur)
            conn.commit()
            return result
        except Exception as e:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
            state = getattr(e, "sqlstate", None) or ""
            if state == UNDEFINED_TABLE:
                raise CrmUnavailable(str(e), "no_tables") from e
            if state.startswith("23"):
                raise CrmError("that change conflicts with the data already stored") from e
            if state.startswith("08") or type(e).__name__ == "OperationalError":
                raise CrmUnavailable(str(e), "unreachable") from e
            raise
        finally:
            conn.close()

    def check(self) -> None:
        self._run(lambda cur: cur.execute(
            "SELECT 1 FROM crm_contacts, crm_lists, crm_memberships, crm_orgs, crm_suppressions, crm_deal_contacts "
            "LIMIT 0"))

    # contacts

    @staticmethod
    def _contact_filter(q: str) -> tuple[str, list]:
        if not q.strip():
            return "", []
        needle = f"%{q.strip()}%"
        return ("WHERE c.name ILIKE %s OR c.email ILIKE %s OR c.phone ILIKE %s "
                "OR c.whatsapp ILIKE %s OR c.notes ILIKE %s"), [needle] * 5

    def contacts(self, q: str = "", limit: int = 1000, offset: int = 0) -> list[dict]:
        where, params = self._contact_filter(q)

        def go(cur):
            cur.execute(
                "SELECT c.id, c.name, c.email, c.phone, c.whatsapp, c.notes, c.org_id, "
                "(SELECT count(*) FROM crm_deal_contacts d WHERE d.contact_id = c.id) AS list_count "
                f"FROM crm_contacts c {where} ORDER BY lower(c.name), c.id LIMIT %s OFFSET %s",
                (*params, limit, max(0, offset)))
            return cur.fetchall()
        return self._run(go)

    def count_contacts(self, q: str = "") -> int:
        where, params = self._contact_filter(q)

        def go(cur):
            cur.execute(f"SELECT count(*) AS n FROM crm_contacts c {where}", tuple(params))
            return int(cur.fetchone()["n"])
        return self._run(go)

    def contact(self, contact_id: int) -> dict | None:
        def go(cur):
            cur.execute("SELECT c.id, c.name, c.email, c.phone, c.whatsapp, c.notes, c.created_at, c.updated_at, "
                        "c.org_id, o.name AS org_name "
                        "FROM crm_contacts c LEFT JOIN crm_orgs o ON o.id = c.org_id WHERE c.id = %s", (contact_id,))
            return cur.fetchone()
        return self._run(go)

    def add_contact(self, fields: dict) -> int:
        def go(cur):
            cur.execute("INSERT INTO crm_contacts (name, email, phone, whatsapp, notes) "
                        "VALUES (%s, %s, %s, %s, %s) RETURNING id",
                        tuple(fields.get(f) for f in CONTACT_FIELDS))
            return int(cur.fetchone()["id"])
        return self._run(go)

    def update_contact(self, contact_id: int, fields: dict) -> bool:
        def go(cur):
            cur.execute("UPDATE crm_contacts SET name = %s, email = %s, phone = %s, whatsapp = %s, "
                        "notes = %s, updated_at = NOW() WHERE id = %s",
                        (*(fields.get(f) for f in CONTACT_FIELDS), contact_id))
            return cur.rowcount > 0
        return self._run(go)

    def delete_contact(self, contact_id: int) -> bool:
        def go(cur):
            cur.execute("DELETE FROM crm_contacts WHERE id = %s", (contact_id,))
            return cur.rowcount > 0
        return self._run(go)

    def memberships_of(self, contact_id: int) -> list[dict]:
        def go(cur):
            cur.execute("SELECT l.id AS list_id, l.name AS list_name, l.event_date, l.stages, m.id AS member_id, "
                        "m.status, m.headcount, m.stage, d.role, d.is_primary, o.name AS org_name "
                        "FROM crm_deal_contacts d JOIN crm_memberships m ON m.id = d.membership_id "
                        "JOIN crm_lists l ON l.id = m.list_id LEFT JOIN crm_orgs o ON o.id = m.org_id "
                        "WHERE d.contact_id = %s ORDER BY l.event_date DESC NULLS LAST, l.id DESC",
                        (contact_id,))
            return cur.fetchall()
        return self._run(go)

    # lists

    def lists(self) -> list[dict]:
        def go(cur):
            cur.execute(
                "SELECT l.id, l.name, l.event_date, l.notes, l.stages, count(m.id) AS members, "
                "coalesce(sum(m.headcount) FILTER (WHERE m.status = 'yes'), 0) AS headcount_yes, "
                "coalesce(sum(m.headcount) FILTER (WHERE m.status = 'maybe'), 0) AS headcount_maybe "
                "FROM crm_lists l LEFT JOIN crm_memberships m ON m.list_id = l.id "
                "GROUP BY l.id ORDER BY l.event_date DESC NULLS LAST, l.id DESC")
            return cur.fetchall()
        return self._run(go)

    def get_list(self, list_id: int) -> dict | None:
        def go(cur):
            cur.execute("SELECT id, name, event_date, notes, stages FROM crm_lists WHERE id = %s", (list_id,))
            return cur.fetchone()
        return self._run(go)

    def add_list(self, fields: dict) -> int:
        def go(cur):
            cur.execute("INSERT INTO crm_lists (name, event_date, notes, stages) VALUES (%s, %s, %s, %s) RETURNING id",
                        tuple(fields.get(f) for f in LIST_FIELDS))
            return int(cur.fetchone()["id"])
        return self._run(go)

    def update_list(self, list_id: int, fields: dict) -> bool:
        def go(cur):
            cur.execute("UPDATE crm_lists SET name = %s, event_date = %s, notes = %s, stages = %s, updated_at = NOW() "
                        "WHERE id = %s", (*(fields.get(f) for f in LIST_FIELDS), list_id))
            return cur.rowcount > 0
        return self._run(go)

    def delete_list(self, list_id: int) -> bool:
        def go(cur):
            cur.execute("DELETE FROM crm_lists WHERE id = %s", (list_id,))
            return cur.rowcount > 0
        return self._run(go)

    # memberships

    def members(self, list_id: int) -> list[dict]:
        def go(cur):
            cur.execute(
                "SELECT m.id AS member_id, m.contact_id, c.name, c.email, c.phone, c.whatsapp, m.status, m.headcount, "
                "m.channel, m.invited_on, m.last_followup_on, m.notes, m.raw_source, "
                "m.org_id, o.name AS org_name, o.domain AS org_domain, "
                "m.stage, m.owner, m.next_step, m.next_step_on, m.updated_at "
                "FROM crm_memberships m LEFT JOIN crm_contacts c ON c.id = m.contact_id "
                "LEFT JOIN crm_orgs o ON o.id = m.org_id "
                "WHERE m.list_id = %s ORDER BY lower(coalesce(o.name, c.name)), c.id NULLS FIRST, m.id", (list_id,))
            return cur.fetchall()
        return self._run(go)

    def add_member(self, list_id: int, contact_id: int, fields: dict | None = None,
                   raw_source: str | None = None) -> bool:
        """False when the contact is already on the list. raw_source is for
        importers; the web forms never set it."""
        f = {**clean_member({}), **(fields or {})}

        def go(cur):
            cur.execute(
                "INSERT INTO crm_memberships (list_id, contact_id, status, headcount, channel, "
                "invited_on, last_followup_on, notes, raw_source) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (list_id, contact_id) DO NOTHING",
                (list_id, contact_id, *(f.get(k) for k in MEMBER_FIELDS), raw_source))
            return cur.rowcount > 0
        return self._run(go)

    def update_member(self, list_id: int, contact_id: int, fields: dict) -> bool:
        """Changes only the fields given, so a form that leaves one out keeps it."""
        cols = [k for k in (*MEMBER_FIELDS, "raw_source") if k in fields]
        if not cols:
            raise CrmError("nothing to change")

        def go(cur):
            cur.execute(
                f"UPDATE crm_memberships SET {', '.join(f'{k} = %s' for k in cols)}, updated_at = NOW() "
                "WHERE list_id = %s AND contact_id = %s",
                (*(fields[k] for k in cols), list_id, contact_id))
            return cur.rowcount > 0
        return self._run(go)

    def remove_member(self, list_id: int, contact_id: int) -> bool:
        def go(cur):
            cur.execute("DELETE FROM crm_memberships WHERE list_id = %s AND contact_id = %s",
                        (list_id, contact_id))
            return cur.rowcount > 0
        return self._run(go)

    # organisations

    def orgs(self, q: str = "", limit: int = 1000) -> list[dict]:
        where, params = ("WHERE name ILIKE %s OR domain ILIKE %s ", [f"%{q.strip()}%"] * 2) if q.strip() else ("", [])

        def go(cur):
            cur.execute(f"SELECT id, name, domain, website, notes FROM crm_orgs {where}"
                        "ORDER BY lower(name), id LIMIT %s", (*params, limit))
            return cur.fetchall()
        return self._run(go)

    def org(self, org_id: int) -> dict | None:
        def go(cur):
            cur.execute("SELECT id, name, domain, website, notes FROM crm_orgs WHERE id = %s", (org_id,))
            return cur.fetchone()
        return self._run(go)

    def org_by_domain(self, domain: str) -> dict | None:
        def go(cur):
            cur.execute("SELECT id, name, domain, website, notes FROM crm_orgs WHERE domain = %s", (domain,))
            return cur.fetchone()
        return self._run(go)

    def add_org(self, fields: dict) -> int:
        """The id of the org with this domain when there is one, else a new org."""
        def go(cur):
            if fields.get("domain"):
                cur.execute("SELECT id FROM crm_orgs WHERE domain = %s", (fields["domain"],))
                row = cur.fetchone()
                if row:
                    return int(row["id"])
            cur.execute("INSERT INTO crm_orgs (name, domain, website, notes) VALUES (%s, %s, %s, %s) RETURNING id",
                        tuple(fields.get(f) for f in ORG_FIELDS))
            return int(cur.fetchone()["id"])
        return self._run(go)

    def update_org(self, org_id: int, fields: dict) -> bool:
        def go(cur):
            cur.execute("UPDATE crm_orgs SET name = %s, domain = %s, website = %s, notes = %s, updated_at = NOW() "
                        "WHERE id = %s", (*(fields.get(f) for f in ORG_FIELDS), org_id))
            return cur.rowcount > 0
        return self._run(go)

    def org_contacts(self, org_id: int) -> list[dict]:
        def go(cur):
            cur.execute("SELECT id, name, email, phone, org_id FROM crm_contacts WHERE org_id = %s "
                        "ORDER BY lower(name), id", (org_id,))
            return cur.fetchall()
        return self._run(go)

    def set_contact_org(self, contact_id: int, org_id: int | None) -> bool:
        def go(cur):
            cur.execute("UPDATE crm_contacts SET org_id = %s, updated_at = NOW() WHERE id = %s", (org_id, contact_id))
            return cur.rowcount > 0
        return self._run(go)

    # pipeline targets (memberships on a list with stages)

    def member(self, member_id: int) -> dict | None:
        def go(cur):
            cur.execute("SELECT id AS member_id, list_id, contact_id, org_id, status, stage, owner, next_step, "
                        "next_step_on, notes FROM crm_memberships WHERE id = %s", (member_id,))
            return cur.fetchone()
        return self._run(go)

    def add_target(self, list_id: int, org_id: int | None, contact_id: int | None, fields: dict,
                   raw_source: str | None = None) -> int | None:
        """The new membership id, or None when that org or contact is already on the list."""
        if org_id is None and contact_id is None:
            raise CrmError("a target needs an organisation or a contact")

        def go(cur):
            cur.execute(
                "INSERT INTO crm_memberships (list_id, org_id, contact_id, stage, owner, next_step, next_step_on, "
                "notes, raw_source) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING RETURNING id",
                (list_id, org_id, contact_id, *(fields.get(k) for k in TARGET_FIELDS), raw_source))
            row = cur.fetchone()
            return int(row["id"]) if row else None
        return self._run(go)

    def update_target(self, list_id: int, member_id: int, fields: dict) -> bool:
        """Changes only the fields given. contact_id may be set to attach a contact."""
        cols = [k for k in (*TARGET_FIELDS, "contact_id") if k in fields]
        if not cols:
            raise CrmError("nothing to change")

        def go(cur):
            cur.execute(
                f"UPDATE crm_memberships SET {', '.join(f'{k} = %s' for k in cols)}, updated_at = NOW() "
                "WHERE list_id = %s AND id = %s",
                (*(fields[k] for k in cols), list_id, member_id))
            return cur.rowcount > 0
        return self._run(go)

    def remove_target(self, list_id: int, member_id: int) -> bool:
        def go(cur):
            cur.execute("DELETE FROM crm_memberships WHERE list_id = %s AND id = %s", (list_id, member_id))
            return cur.rowcount > 0
        return self._run(go)

    # contacts on a deal (005_crm_deal_contacts.sql)

    DEAL_CONTACT_COLS = ("d.membership_id AS member_id, d.contact_id, c.name, c.email, c.phone, c.org_id, "
                         "d.role, d.is_primary, d.notes, d.created_at")

    def deal_contacts(self, member_id: int) -> list[dict]:
        """Primary first, then in the order they were added."""
        def go(cur):
            cur.execute(f"SELECT {self.DEAL_CONTACT_COLS} FROM crm_deal_contacts d "
                        "JOIN crm_contacts c ON c.id = d.contact_id WHERE d.membership_id = %s "
                        "ORDER BY d.is_primary DESC, d.created_at, d.contact_id", (member_id,))
            return cur.fetchall()
        return self._run(go)

    def deal_contacts_on_list(self, list_id: int) -> dict[int, list[dict]]:
        """Every deal's contacts on one list, keyed by membership id, in one query."""
        def go(cur):
            cur.execute(f"SELECT {self.DEAL_CONTACT_COLS} FROM crm_deal_contacts d "
                        "JOIN crm_memberships m ON m.id = d.membership_id "
                        "JOIN crm_contacts c ON c.id = d.contact_id WHERE m.list_id = %s "
                        "ORDER BY d.membership_id, d.is_primary DESC, d.created_at, d.contact_id", (list_id,))
            out: dict[int, list[dict]] = {}
            for row in cur.fetchall():
                out.setdefault(row["member_id"], []).append(row)
            return out
        return self._run(go)

    @staticmethod
    def _link(cur, member_id: int, contact_id: int, fields: dict) -> bool:
        cur.execute("INSERT INTO crm_deal_contacts (membership_id, contact_id, role, notes) VALUES (%s, %s, %s, %s) "
                    "ON CONFLICT (membership_id, contact_id) DO NOTHING",
                    (member_id, contact_id, fields.get("role") or "other", fields.get("notes")))
        if cur.rowcount == 0:
            return False
        # The first contact on a deal with no primary becomes its primary.
        cur.execute("UPDATE crm_memberships m SET contact_id = %s, updated_at = NOW() WHERE m.id = %s "
                    "AND m.contact_id IS NULL AND NOT EXISTS (SELECT 1 FROM crm_memberships x "
                    "WHERE x.list_id = m.list_id AND x.contact_id = %s)", (contact_id, member_id, contact_id))
        return True

    def add_deal_contact(self, member_id: int, contact_id: int, fields: dict) -> bool:
        """False when the contact is already on this deal."""
        return self._run(lambda cur: self._link(cur, member_id, contact_id, fields))

    def add_new_deal_contact(self, member_id: int, contact: dict, fields: dict) -> int:
        """A new contact at the deal's organisation, linked to the deal, in one transaction."""
        def go(cur):
            cur.execute("SELECT org_id FROM crm_memberships WHERE id = %s", (member_id,))
            row = cur.fetchone()
            if row is None:
                raise CrmError("that deal no longer exists")
            cur.execute("INSERT INTO crm_contacts (name, email, phone, whatsapp, notes, org_id) "
                        "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                        (*(contact.get(f) for f in CONTACT_FIELDS), row["org_id"]))
            cid = int(cur.fetchone()["id"])
            self._link(cur, member_id, cid, fields)
            return cid
        return self._run(go)

    def update_deal_contact(self, member_id: int, contact_id: int, fields: dict) -> bool:
        cols = [k for k in ("role", "notes") if k in fields]
        if not cols:
            raise CrmError("nothing to change")

        def go(cur):
            cur.execute(f"UPDATE crm_deal_contacts SET {', '.join(f'{k} = %s' for k in cols)} "
                        "WHERE membership_id = %s AND contact_id = %s",
                        (*(fields[k] for k in cols), member_id, contact_id))
            return cur.rowcount > 0
        return self._run(go)

    def set_primary(self, member_id: int, contact_id: int) -> bool:
        """False when the contact is not on this deal."""
        def go(cur):
            cur.execute("SELECT m.list_id, d.contact_id FROM crm_memberships m LEFT JOIN crm_deal_contacts d "
                        "ON d.membership_id = m.id AND d.contact_id = %s WHERE m.id = %s", (contact_id, member_id))
            row = cur.fetchone()
            if row is None or row["contact_id"] is None:
                return False
            cur.execute("SELECT 1 FROM crm_memberships WHERE list_id = %s AND contact_id = %s AND id <> %s",
                        (row["list_id"], contact_id, member_id))
            if cur.fetchone():
                raise CrmError("that contact is already the primary of another deal on this list")
            cur.execute("UPDATE crm_memberships SET contact_id = %s, updated_at = NOW() WHERE id = %s",
                        (contact_id, member_id))
            return True
        return self._run(go)

    def remove_deal_contact(self, member_id: int, contact_id: int) -> bool:
        """Takes the contact off the deal; the contact stays in the CRM. Removing
        the primary hands it to the next contact on the deal. A deal with no
        organisation keeps at least one contact."""
        def go(cur):
            cur.execute("SELECT m.org_id, m.contact_id, m.list_id FROM crm_memberships m "
                        "JOIN crm_deal_contacts d ON d.membership_id = m.id AND d.contact_id = %s "
                        "WHERE m.id = %s", (contact_id, member_id))
            row = cur.fetchone()
            if row is None:
                return False
            if row["contact_id"] == contact_id:
                cur.execute("SELECT d.contact_id FROM crm_deal_contacts d WHERE d.membership_id = %s "
                            "AND d.contact_id <> %s AND NOT EXISTS (SELECT 1 FROM crm_memberships x "
                            "WHERE x.list_id = %s AND x.contact_id = d.contact_id) "
                            "ORDER BY d.created_at, d.contact_id LIMIT 1", (member_id, contact_id, row["list_id"]))
                nxt = cur.fetchone()
                if nxt is None and row["org_id"] is None:
                    raise CrmError("this deal has no organisation, so it needs a contact; add another first")
                cur.execute("UPDATE crm_memberships SET contact_id = %s, updated_at = NOW() WHERE id = %s",
                            (nxt["contact_id"] if nxt else None, member_id))
            cur.execute("DELETE FROM crm_deal_contacts WHERE membership_id = %s AND contact_id = %s",
                        (member_id, contact_id))
            return True
        return self._run(go)

    # do-not-contact

    def suppress(self, reason: str, address: str | None = None, domain: str | None = None,
                 note: str | None = None) -> bool:
        """True when this added a row; False when the address or domain was already suppressed."""
        if reason not in SUPPRESSION_REASONS:
            raise CrmError(f"reason must be one of {', '.join(SUPPRESSION_REASONS)}")
        address = norm_address(address)
        domain = norm_domain(domain)
        if not (address or domain):
            raise CrmError("suppress an address or a domain")

        def go(cur):
            cur.execute("INSERT INTO crm_suppressions (address, domain, reason, note) VALUES (%s, %s, %s, %s) "
                        "ON CONFLICT DO NOTHING", (address, domain, reason, _text(note, "Note")))
            return cur.rowcount > 0
        return self._run(go)

    def suppressed(self, address: str) -> dict | None:
        """The row that blocks this address (by address or by its domain), or None."""
        address = norm_address(address)
        if address is None:
            raise CrmError("no address to check")
        domain = address.split("@", 1)[1]

        def go(cur):
            cur.execute("SELECT id, address, domain, reason, created_at FROM crm_suppressions "
                        "WHERE address = %s OR domain = %s ORDER BY id LIMIT 1", (address, domain))
            return cur.fetchone()
        return self._run(go)

    def suppressions(self) -> list[dict]:
        def go(cur):
            cur.execute("SELECT id, address, domain, reason, note, created_at FROM crm_suppressions "
                        "ORDER BY created_at DESC, id DESC")
            return cur.fetchall()
        return self._run(go)
