#!/usr/bin/env python3
"""CRM: input cleaning, the yes/maybe headcount, how database failures turn
into the setup page, and the dashboard tab (origin check, forms, escaping).

The tab tests run against an in-memory store with the same interface as
_crm.Store, so they need no database. The Postgres class applies the real
migrations and drives the real store and tab; it runs only when
CHASSIS_TEST_PG_DSN points at a throwaway database.

Run:
    python3 -m pytest chassis/scripts/tests/test_crm.py -v
    CHASSIS_TEST_PG_DSN=postgresql://... python3 -m pytest chassis/scripts/tests/test_crm.py -v
"""
from __future__ import annotations

import importlib.util
import itertools
import os
import re
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent
DASHBOARD = SCRIPTS.parent / "dashboard"
for p in (str(SCRIPTS), str(DASHBOARD)):
    if p not in sys.path:
        sys.path.insert(0, p)
import _crm as crm  # noqa: E402
from chassis.db.connection import DSN_ENV_VARS, ChassisDBUnavailable  # noqa: E402

try:
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient
    HAVE_FASTAPI = True
except ImportError:
    HAVE_FASTAPI = False
HAVE_MULTIPART = any(importlib.util.find_spec(m) for m in ("python_multipart", "multipart"))

PG_DSN = os.environ.get("CHASSIS_TEST_PG_DSN", "").strip()
IMPORT_FIX = SCRIPTS / "tests" / "fixtures" / "crm-import"


class Cleaning(unittest.TestCase):
    def test_contact_needs_a_name_and_blanks_become_null(self) -> None:
        with self.assertRaises(crm.CrmError):
            crm.clean_contact({"name": "   "})
        got = crm.clean_contact({"name": " Ana ", "email": "", "whatsapp": " +1 555 0100 "})
        self.assertEqual(got, {"name": "Ana", "email": None, "phone": None, "whatsapp": "+1 555 0100", "notes": None})

    def test_list_date_must_be_iso(self) -> None:
        self.assertEqual(crm.clean_list({"name": "Picnic", "event_date": "2026-05-01"})["event_date"], date(2026, 5, 1))
        with self.assertRaises(crm.CrmError):
            crm.clean_list({"name": "Picnic", "event_date": "May 1st"})

    def test_member_status_and_headcount_are_checked(self) -> None:
        self.assertEqual(crm.clean_member({})["status"], "invited")
        self.assertEqual(crm.clean_member({"headcount": ""})["headcount"], 1)
        self.assertEqual(crm.clean_member({"status": "YES", "headcount": "3"})["status"], "yes")
        for bad in ({"status": "attending"}, {"headcount": "two"}, {"headcount": "-1"}, {"headcount": "1000"},
                    {"last_followup_on": "yesterday"}):
            with self.subTest(bad), self.assertRaises(crm.CrmError):
                crm.clean_member(bad)

    def test_partial_member_keeps_only_sent_fields(self) -> None:
        self.assertEqual(crm.clean_member({"status": "no", "channel": ""}, partial=True),
                         {"status": "no", "channel": None})

    def test_summary_counts_heads_for_yes_and_maybe_only(self) -> None:
        got = crm.summarize([{"status": "yes", "headcount": 2}, {"status": "yes", "headcount": 3},
                             {"status": "maybe", "headcount": 1}, {"status": "no", "headcount": 4},
                             {"status": "invited", "headcount": 1}])
        self.assertEqual(got["counts"], {"invited": 1, "yes": 2, "maybe": 1, "no": 1, "unknown": 0})
        self.assertEqual((got["total"], got["headcount_yes"], got["headcount_maybe"], got["headcount_coming"]),
                         (5, 5, 1, 6))


class DealContactCleaning(unittest.TestCase):
    def test_role_defaults_to_other_and_takes_spaces_or_dashes(self) -> None:
        self.assertEqual(crm.clean_role(""), "other")
        self.assertEqual(crm.clean_role("Decision maker"), "decision_maker")
        self.assertEqual(crm.clean_role("budget-owner"), "budget_owner")
        with self.assertRaises(crm.CrmError):
            crm.clean_role("ceo")

    def test_partial_keeps_only_sent_fields(self) -> None:
        self.assertEqual(crm.clean_deal_contact({"role": "gatekeeper", "notes": " screens calls "}),
                         {"role": "gatekeeper", "notes": "screens calls"})
        self.assertEqual(crm.clean_deal_contact({"notes": ""}, partial=True), {"notes": None})


class PipelineCleaning(unittest.TestCase):
    def test_stages_parse_in_order_and_blank_means_an_event_list(self) -> None:
        self.assertEqual(crm.clean_stages(" Researching, drafted\nsent ,"), ["researching", "drafted", "sent"])
        self.assertIsNone(crm.clean_stages(""))
        self.assertIsNone(crm.clean_list({"name": "Picnic"})["stages"])
        for bad in ("a, a", "ok, <b>", ",".join(f"s{i}" for i in range(crm.MAX_STAGES + 1))):
            with self.subTest(bad), self.assertRaises(crm.CrmError):
                crm.clean_stages(bad)

    def test_domain_is_normalised_from_a_url_or_an_address(self) -> None:
        for raw in ("https://www.Example.com/about?x=1", "EXAMPLE.com", "ana@example.com", "www.example.com."):
            with self.subTest(raw):
                self.assertEqual(crm.norm_domain(raw), "example.com")
        self.assertIsNone(crm.norm_domain("  "))
        for bad in ("localhost", "not a domain", "http://", "a..b"):
            with self.subTest(bad), self.assertRaises(crm.CrmError):
                crm.norm_domain(bad)

    def test_stage_must_be_on_the_list(self) -> None:
        stages = list(crm.DEFAULT_STAGES)
        self.assertEqual(crm.clean_stage("Sent", stages), "sent")
        self.assertEqual(crm.clean_stage("", stages), "researching")
        with self.assertRaises(crm.CrmError):
            crm.clean_stage("negotiating", stages)
        with self.assertRaises(crm.CrmError):
            crm.clean_stage("sent", None)

    def test_target_fields_and_partial(self) -> None:
        stages = list(crm.DEFAULT_STAGES)
        got = crm.clean_target({"stage": "drafted", "owner": "Jax", "next_step_on": "2026-12-01"}, stages)
        self.assertEqual((got["stage"], got["owner"], got["next_step_on"]), ("drafted", "jax", date(2026, 12, 1)))
        self.assertEqual(crm.clean_target({"next_step": "Call"}, stages, partial=True), {"next_step": "Call"})
        for bad in ({"owner": "two words"}, {"next_step_on": "Thursday"}, {"stage": "won-ish"}):
            with self.subTest(bad), self.assertRaises(crm.CrmError):
                crm.clean_target(bad, stages)

    def test_address_and_stage_summary(self) -> None:
        self.assertEqual(crm.norm_address(" Ana@Example.COM "), "ana@example.com")
        for bad in ("ana", "ana@", "a@b@example.com", "ana@localhost"):
            with self.subTest(bad), self.assertRaises(crm.CrmError):
                crm.norm_address(bad)
        got = crm.summarize_stages([{"stage": "sent"}, {"stage": "sent"}, {"stage": "gone"}], ["drafted", "sent"])
        self.assertEqual(got, {"counts": {"drafted": 0, "sent": 2}, "other": 1, "total": 3})

class FakeError(Exception):
    def __init__(self, sqlstate: str) -> None:
        super().__init__(f"sqlstate {sqlstate}")
        self.sqlstate = sqlstate


class FakeConn:
    def __init__(self, raise_on_execute: Exception | None = None) -> None:
        self.error = raise_on_execute
        self.closed = self.committed = self.rolled_back = False

    def cursor(self):
        conn = self

        class Cur:
            rowcount = 0

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def execute(self, sql, params=()):
                if conn.error:
                    raise conn.error
        return Cur()

    def commit(self):
        self.committed = True

    def rollback(self):
        self.rolled_back = True

    def close(self):
        self.closed = True


class Failures(unittest.TestCase):
    def test_no_dsn_is_reported_as_unconfigured(self) -> None:
        env = {k: v for k, v in os.environ.items() if k not in DSN_ENV_VARS}
        with mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaises(crm.CrmUnavailable) as got:
                crm.Store().contacts()
        self.assertEqual(got.exception.reason, "unconfigured")
        self.assertIn("CHASSIS_PG_DSN", crm.unavailable_hint("unconfigured"))

    def test_driver_and_reachability_reasons_pass_through(self) -> None:
        for reason in ("driver_missing", "unreachable"):
            def boom(reason=reason):
                raise ChassisDBUnavailable("nope", reason=reason)
            with self.subTest(reason), self.assertRaises(crm.CrmUnavailable) as got:
                crm.Store(boom).lists()
            self.assertEqual(got.exception.reason, reason)

    def test_missing_tables_ask_for_the_migration(self) -> None:
        conn = FakeConn(FakeError("42P01"))
        with self.assertRaises(crm.CrmUnavailable) as got:
            crm.Store(lambda: conn).contacts()
        self.assertEqual(got.exception.reason, "no_tables")
        self.assertIn("chassis.db.migrate", crm.unavailable_hint("no_tables"))
        self.assertTrue(conn.rolled_back and conn.closed)

    def test_constraint_violation_is_a_user_error_not_a_crash(self) -> None:
        with self.assertRaises(crm.CrmError):
            crm.Store(lambda: FakeConn(FakeError("23503"))).add_member(1, 2)

    def test_success_commits_and_closes(self) -> None:
        conn = FakeConn()
        crm.Store(lambda: conn).check()
        self.assertTrue(conn.committed and conn.closed)


class RecordingConn(FakeConn):
    """Keeps every statement and hands back one canned row."""

    def __init__(self, row: dict) -> None:
        super().__init__()
        self.row, self.calls = row, []

    def cursor(self):
        conn = self

        class Cur:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def execute(self, sql, params=()):
                conn.calls.append((sql, tuple(params)))

            def fetchone(self):
                return conn.row

            def fetchall(self):
                return [conn.row]
        return Cur()


class ContactQueries(unittest.TestCase):
    @staticmethod
    def where(sql: str) -> str:
        return sql[sql.index("FROM crm_contacts c"):].split(" ORDER BY")[0]

    def test_count_uses_the_same_filter_as_the_listing(self) -> None:
        conn = RecordingConn({"n": 2165})
        store = crm.Store(lambda: conn)
        self.assertEqual(store.count_contacts(), 2165)
        store.contacts("ana", limit=500, offset=1000)
        store.count_contacts("ana")
        (count_all, _), (listing, lparams), (count_q, cparams) = conn.calls
        self.assertNotIn("WHERE", count_all)
        self.assertEqual(self.where(listing), self.where(count_q))
        self.assertIn("ILIKE", count_q)
        self.assertEqual(cparams, ("%ana%",) * 5)
        self.assertEqual(lparams, ("%ana%",) * 5 + (500, 1000))
        self.assertIn("LIMIT %s OFFSET %s", listing)

    def test_negative_offset_is_clamped(self) -> None:
        conn = RecordingConn({})
        crm.Store(lambda: conn).contacts(offset=-5)
        self.assertEqual(conn.calls[0][1][-1], 0)


class MemoryStore(crm.Store):
    """Same interface as crm.Store, held in dicts, for the tab tests."""

    def __init__(self) -> None:
        self.c: dict[int, dict] = {}
        self.l: dict[int, dict] = {}
        self.m: dict[tuple[int, int], dict] = {}
        self.o: dict[int, dict] = {}
        self.t: dict[int, dict] = {}
        self.dc: dict[tuple[int, int], dict] = {}
        self.ids = itertools.count(1)
        self.tick = itertools.count(1)

    def contacts(self, q="", limit=1000, offset=0):
        out = [{**c, "list_count": sum(1 for (_, cid) in self.m if cid == c["id"])} for c in self.c.values()
               if not q or any(q.lower() in (c.get(f) or "").lower() for f in crm.CONTACT_FIELDS)]
        return sorted(out, key=lambda c: (c["name"].lower(), c["id"]))[offset:offset + limit]

    def count_contacts(self, q=""):
        return len(self.contacts(q, limit=len(self.c)))

    def contact(self, contact_id):
        c = self.c.get(contact_id)
        if c is None:
            return None
        return {"org_id": None, **c, "org_name": (self.o.get(c.get("org_id")) or {}).get("name")}

    def add_contact(self, fields):
        cid = next(self.ids)
        self.c[cid] = {"id": cid, **fields}
        return cid

    def update_contact(self, contact_id, fields):
        if contact_id not in self.c:
            return False
        self.c[contact_id].update(fields)
        return True

    def delete_contact(self, contact_id):
        self.m = {k: v for k, v in self.m.items() if k[1] != contact_id}
        return self.c.pop(contact_id, None) is not None

    def memberships_of(self, contact_id):
        return [{"list_id": lid, "list_name": self.l[lid]["name"], "event_date": self.l[lid]["event_date"],
                 "status": m["status"], "headcount": m["headcount"]}
                for (lid, cid), m in self.m.items() if cid == contact_id]

    def lists(self):
        def heads(lid, s):
            return sum(m["headcount"] for (l2, _), m in self.m.items() if l2 == lid and m["status"] == s)
        return [{**l, "members": sum(1 for (l2, _) in self.m if l2 == l["id"]),
                 "headcount_yes": heads(l["id"], "yes"), "headcount_maybe": heads(l["id"], "maybe")}
                for l in self.l.values()]

    def get_list(self, list_id):
        return self.l.get(list_id)

    def add_list(self, fields):
        lid = next(self.ids)
        self.l[lid] = {"id": lid, **fields}
        return lid

    def update_list(self, list_id, fields):
        if list_id not in self.l:
            return False
        self.l[list_id].update(fields)
        return True

    def delete_list(self, list_id):
        self.m = {k: v for k, v in self.m.items() if k[0] != list_id}
        return self.l.pop(list_id, None) is not None

    def members(self, list_id):
        rows = [{"contact_id": cid, **{k: self.c[cid].get(k) for k in ("name", "email", "phone", "whatsapp")},
                 **m} for (lid, cid), m in self.m.items() if lid == list_id]
        for mid, t in self.t.items():
            if t["list_id"] != list_id:
                continue
            c = self.c.get(t["contact_id"]) or {}
            o = self.o.get(t["org_id"]) or {}
            rows.append({**t, "member_id": mid, "name": c.get("name"), "email": c.get("email"),
                         "org_name": o.get("name"), "org_domain": o.get("domain")})
        return sorted(rows, key=lambda r: (r.get("org_name") or r["name"]).lower())

    def orgs(self, q="", limit=1000):
        return sorted(self.o.values(), key=lambda o: o["name"].lower())[:limit]

    def org(self, org_id):
        return self.o.get(org_id)

    def add_org(self, fields):
        for o in self.o.values():
            if fields.get("domain") and o.get("domain") == fields["domain"]:
                return o["id"]
        oid = next(self.ids)
        self.o[oid] = {"id": oid, **fields}
        return oid

    def org_contacts(self, org_id):
        return [c for c in self.contacts() if c.get("org_id") == org_id]

    def set_contact_org(self, contact_id, org_id):
        if contact_id not in self.c:
            return False
        self.c[contact_id]["org_id"] = org_id
        return True

    def _sync_primary(self, mid):
        """What the 005 trigger does when crm_memberships.contact_id changes."""
        cid = self.t[mid]["contact_id"]
        for (m2, c2), d in self.dc.items():
            if m2 == mid:
                d["is_primary"] = c2 == cid
        if cid is not None and (mid, cid) not in self.dc:
            self.dc[(mid, cid)] = {"role": "other", "notes": None, "is_primary": True, "order": next(self.tick)}

    def _taken(self, list_id, contact_id, mid):
        return any(t["list_id"] == list_id and t["contact_id"] == contact_id and m2 != mid
                   for m2, t in self.t.items())

    def add_target(self, list_id, org_id, contact_id, fields, raw_source=None):
        for t in self.t.values():
            if t["list_id"] == list_id and ((org_id and t["org_id"] == org_id)
                                            or (contact_id and t["contact_id"] == contact_id)):
                return None
        mid = next(self.ids)
        self.t[mid] = {"list_id": list_id, "org_id": org_id, "contact_id": contact_id, **fields}
        self._sync_primary(mid)
        return mid

    def update_target(self, list_id, member_id, fields):
        t = self.t.get(member_id)
        if not t or t["list_id"] != list_id:
            return False
        if "contact_id" in fields and fields["contact_id"] and self._taken(list_id, fields["contact_id"], member_id):
            raise crm.CrmError("that change conflicts with the data already stored")
        t.update(fields)
        if "contact_id" in fields:
            self._sync_primary(member_id)
        return True

    def member(self, member_id):
        t = self.t.get(member_id)
        return {**t, "member_id": member_id} if t else None

    def deal_contacts(self, member_id):
        rows = [{"member_id": mid, "contact_id": cid, "name": self.c[cid]["name"], "email": self.c[cid].get("email"),
                 "phone": self.c[cid].get("phone"), "org_id": self.c[cid].get("org_id"), **d}
                for (mid, cid), d in self.dc.items() if mid == member_id and cid in self.c]
        return sorted(rows, key=lambda r: (not r["is_primary"], r["order"]))

    def deal_contacts_on_list(self, list_id):
        return {mid: self.deal_contacts(mid) for mid, t in self.t.items()
                if t["list_id"] == list_id and self.deal_contacts(mid)}

    def add_deal_contact(self, member_id, contact_id, fields):
        if (member_id, contact_id) in self.dc:
            return False
        self.dc[(member_id, contact_id)] = {"role": fields.get("role") or "other", "notes": fields.get("notes"),
                                            "is_primary": False, "order": next(self.tick)}
        t = self.t[member_id]
        if t["contact_id"] is None and not self._taken(t["list_id"], contact_id, member_id):
            t["contact_id"] = contact_id
            self._sync_primary(member_id)
        return True

    def add_new_deal_contact(self, member_id, contact, fields):
        cid = self.add_contact(contact)
        self.c[cid]["org_id"] = self.t[member_id]["org_id"]
        self.add_deal_contact(member_id, cid, fields)
        return cid

    def update_deal_contact(self, member_id, contact_id, fields):
        d = self.dc.get((member_id, contact_id))
        if d is None:
            return False
        d.update({k: v for k, v in fields.items() if k in ("role", "notes")})
        return True

    def set_primary(self, member_id, contact_id):
        if (member_id, contact_id) not in self.dc:
            return False
        if self._taken(self.t[member_id]["list_id"], contact_id, member_id):
            raise crm.CrmError("that contact is already the primary of another deal on this list")
        self.t[member_id]["contact_id"] = contact_id
        self._sync_primary(member_id)
        return True

    def remove_deal_contact(self, member_id, contact_id):
        if (member_id, contact_id) not in self.dc:
            return False
        t = self.t[member_id]
        if t["contact_id"] == contact_id:
            rest = [r["contact_id"] for r in sorted(self.deal_contacts(member_id), key=lambda r: r["order"])
                    if r["contact_id"] != contact_id and not self._taken(t["list_id"], r["contact_id"], member_id)]
            if not rest and t["org_id"] is None:
                raise crm.CrmError("this deal has no organisation, so it needs a contact; add another first")
            t["contact_id"] = rest[0] if rest else None
            self._sync_primary(member_id)
        del self.dc[(member_id, contact_id)]
        return True

    def remove_target(self, list_id, member_id):
        t = self.t.get(member_id)
        if not t or t["list_id"] != list_id:
            return False
        del self.t[member_id]
        return True

    def add_member(self, list_id, contact_id, fields=None, raw_source=None):
        if (list_id, contact_id) in self.m:
            return False
        self.m[(list_id, contact_id)] = {**crm.clean_member({}), **(fields or {}), "raw_source": raw_source}
        return True

    def update_member(self, list_id, contact_id, fields):
        if (list_id, contact_id) not in self.m:
            return False
        self.m[(list_id, contact_id)].update(fields)
        return True

    def remove_member(self, list_id, contact_id):
        return self.m.pop((list_id, contact_id), None) is not None


class TabBase(unittest.TestCase):
    SAME = {"origin": "http://testserver"}

    def make_store(self):
        return MemoryStore()

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        patcher = mock.patch.dict(os.environ, {"CUSTOMER_HOME": str(home), "CHASSIS_PLUGINS_ROOT": str(home / "none")})
        patcher.start()
        self.addCleanup(patcher.stop)
        from fastapi import FastAPI
        from core import crm as tab
        self.store = self.make_store()
        self.stash = home / "import-stash"
        app = FastAPI()
        app.include_router(tab.build_router(store=self.store, import_dir=self.stash), prefix="/crm")
        self.client = TestClient(app, follow_redirects=False)

    def post(self, path: str, data: dict, **kw):
        return self.client.post(path, data=data, headers=self.SAME, **kw)


@unittest.skipUnless(HAVE_FASTAPI, "needs fastapi and httpx")
class Tab(TabBase):
    def test_empty_pages_render(self) -> None:
        self.assertIn("No contacts yet", self.client.get("/crm").text)
        self.assertIn("No lists yet", self.client.get("/crm/lists").text)

    def test_every_post_needs_our_origin(self) -> None:
        cid = self.store.add_contact(crm.clean_contact({"name": "Ana"}))
        lid = self.store.add_list(crm.clean_list({"name": "Picnic"}))
        self.store.add_member(lid, cid)
        posts = ["/crm/contacts", f"/crm/contacts/{cid}", f"/crm/contacts/{cid}/delete", "/crm/lists",
                 f"/crm/lists/{lid}", f"/crm/lists/{lid}/delete", f"/crm/lists/{lid}/members",
                 f"/crm/lists/{lid}/members/{cid}", f"/crm/lists/{lid}/members/{cid}/remove",
                 "/crm/import", "/crm/import/confirm", "/crm/import/cancel"]
        for path in posts:
            for headers in ({}, {"origin": "https://evil.example"}, {"sec-fetch-site": "cross-site"}):
                with self.subTest(path=path, headers=headers):
                    got = self.client.post(path, data={"name": "X", "status": "no"}, headers=headers)
                    self.assertEqual(got.status_code, 403)
        self.assertEqual([c["name"] for c in self.store.contacts()], ["Ana"])
        self.assertEqual(self.store.m[(lid, cid)]["status"], "invited")
        self.assertIn(self.client.get(f"/crm/contacts/{cid}/delete").status_code, (404, 405))

    def test_add_edit_search_and_delete_a_contact(self) -> None:
        got = self.post("/crm/contacts", {"name": "Ana Example", "email": "ana@example.com", "whatsapp": "+1 555 0100"})
        self.assertEqual(got.status_code, 303)
        cid = int(got.headers["location"].rsplit("/", 1)[1])
        self.assertIn('value="ana@example.com"', self.client.get(got.headers["location"]).text)
        self.post("/crm/contacts", {"name": "Bo Sample"})
        self.assertEqual(self.post(f"/crm/contacts/{cid}", {"name": "Ana E.", "phone": "555"}).status_code, 303)
        self.assertEqual(self.store.contact(cid)["phone"], "555")
        self.assertIsNone(self.store.contact(cid)["email"])
        page = self.client.get("/crm?q=bo").text
        self.assertIn("Bo Sample", page)
        self.assertNotIn("Ana E.", page)
        self.assertEqual(self.post(f"/crm/contacts/{cid}/delete", {}).headers["location"], "/crm")
        self.assertIsNone(self.store.contact(cid))
        self.assertEqual(self.post(f"/crm/contacts/{cid}/delete", {}).status_code, 404)

    def test_bad_input_shows_the_error_and_keeps_what_was_typed(self) -> None:
        got = self.post("/crm/contacts", {"name": " ", "email": "kept@example.com"})
        self.assertEqual(got.status_code, 400)
        self.assertIn("Name is required", got.text)
        self.assertIn('value="kept@example.com"', got.text)
        got = self.post("/crm/lists", {"name": "Picnic", "event_date": "soon"})
        self.assertEqual(got.status_code, 400)
        self.assertIn("must be a date", got.text)

    def test_list_view_counts_and_inline_member_edits(self) -> None:
        lid = int(self.post("/crm/lists", {"name": "Picnic", "event_date": "2026-05-01"}).headers["location"].rsplit("/", 1)[1])
        ids = [self.store.add_contact(crm.clean_contact({"name": n})) for n in ("Ana", "Bo", "Cy", "Di")]
        for cid, (status, heads) in zip(ids, [("yes", "2"), ("yes", "3"), ("maybe", "1"), ("no", "4")]):
            self.assertEqual(self.post(f"/crm/lists/{lid}/members",
                                       {"contact_id": str(cid), "status": status, "headcount": heads}).status_code, 303)
        page = self.client.get(f"/crm/lists/{lid}").text
        self.assertIn('<div class="stat-num">6</div><div class="stat-label">Heads yes + maybe</div>', page)
        self.assertIn("5 + 1", page)
        self.assertIn("Every contact is already on this list", page)

        got = self.post(f"/crm/lists/{lid}/members/{ids[3]}",
                        {"status": "maybe", "headcount": "2", "channel": "email", "last_followup_on": "2026-04-20",
                         "back_status": "no"})
        self.assertEqual(got.headers["location"], f"/crm/lists/{lid}?status=no#m{ids[3]}")
        self.assertEqual(self.store.m[(lid, ids[3])]["last_followup_on"], date(2026, 4, 20))
        self.assertEqual(crm.summarize(self.store.members(lid))["headcount_coming"], 8)

        filtered = self.client.get(f"/crm/lists/{lid}?status=yes").text
        self.assertIn("Ana", filtered)
        self.assertNotIn(">Cy<", filtered)
        self.assertIn("Picnic", self.client.get(f"/crm/contacts/{ids[0]}").text)

    def test_bad_member_values_and_duplicates_are_refused(self) -> None:
        lid = self.store.add_list(crm.clean_list({"name": "Picnic"}))
        cid = self.store.add_contact(crm.clean_contact({"name": "Ana"}))
        self.post(f"/crm/lists/{lid}/members", {"contact_id": str(cid)})
        got = self.post(f"/crm/lists/{lid}/members", {"contact_id": str(cid)})
        self.assertEqual(got.status_code, 400)
        self.assertIn("already on this list", got.text)
        for bad in ({"status": "attending"}, {"headcount": "lots"}):
            with self.subTest(bad):
                self.assertEqual(self.post(f"/crm/lists/{lid}/members/{cid}", bad).status_code, 400)
        self.assertEqual(self.store.m[(lid, cid)]["status"], "invited")
        self.assertEqual(self.post(f"/crm/lists/{lid}/members", {"contact_id": "abc"}).status_code, 400)
        self.assertEqual(self.post(f"/crm/lists/{lid}/members/999", {"status": "yes"}).status_code, 404)

    def test_remove_member_and_delete_list_keep_the_contact(self) -> None:
        lid = self.store.add_list(crm.clean_list({"name": "Picnic"}))
        cid = self.store.add_contact(crm.clean_contact({"name": "Ana"}))
        self.store.add_member(lid, cid)
        self.assertEqual(self.post(f"/crm/lists/{lid}/members/{cid}/remove", {}).status_code, 303)
        self.assertEqual(self.store.members(lid), [])
        self.store.add_member(lid, cid)
        self.assertEqual(self.post(f"/crm/lists/{lid}/delete", {}).headers["location"], "/crm/lists")
        self.assertIsNone(self.store.get_list(lid))
        self.assertIsNotNone(self.store.contact(cid))
        self.assertEqual(self.client.get(f"/crm/lists/{lid}").status_code, 404)

    def test_count_is_the_true_total_and_pages_keep_the_search(self) -> None:
        from core import crm as tab
        per = tab.CONTACTS_PER_PAGE
        for i in range(per * 2 + 3):
            self.store.add_contact(crm.clean_contact({"name": f"Person {i:04d}", "notes": "vip" if i % 2 else None}))
        page = self.client.get("/crm").text
        self.assertIn(f"{per * 2 + 3:,} contacts, showing 1-{per:,} of {per * 2 + 3:,}", page)
        self.assertIn("Person 0000", page)
        self.assertNotIn(f"Person {per:04d}", page)
        self.assertIn('href="/crm?page=2" rel="next"', page)
        self.assertNotIn('rel="prev"', page)

        page = self.client.get("/crm?page=3").text
        self.assertIn(f"showing {per * 2 + 1:,}-{per * 2 + 3:,} of {per * 2 + 3:,}", page)
        self.assertIn(f"Person {per * 2 + 2:04d}", page)
        self.assertIn('href="/crm?page=2" rel="prev"', page)
        self.assertNotIn('rel="next"', page)
        for bad in ("99", "0", "-1", "x"):
            with self.subTest(page=bad):
                self.assertIn("Page", self.client.get(f"/crm?page={bad}").text)
        self.assertIn("Page 3 of 3", self.client.get("/crm?page=99").text)
        self.assertIn("Page 1 of 3", self.client.get("/crm?page=x").text)

        matches = (per * 2 + 3) // 2
        page = self.client.get("/crm?q=vip&page=2").text
        self.assertIn(f'{matches:,} contacts matching "vip", showing {per + 1:,}-{matches:,} of {matches:,}', page)
        self.assertIn('href="/crm?q=vip" rel="prev"', page)
        self.assertNotIn('rel="next"', page)

    def test_small_result_shows_the_count_without_a_pager(self) -> None:
        for name in ("Ana", "Bo"):
            self.store.add_contact(crm.clean_contact({"name": name}))
        page = self.client.get("/crm").text
        self.assertIn("2 contacts<", page.replace("</span>", "<"))
        self.assertNotIn("showing", page)
        self.assertNotIn("crm-pager", page.split("</style>")[-1])
        self.assertIn("1 contact matching", self.client.get("/crm?q=bo").text)

    def test_contacts_page_offers_import_even_when_empty(self) -> None:
        page = self.client.get("/crm").text
        self.assertIn('action="/crm/import"', page)
        self.assertIn('enctype="multipart/form-data"', page)

    def test_import_result_line_takes_only_known_formats_and_numbers(self) -> None:
        self.assertIn("Imported from vCard: 2 added, 1 enriched, 4 unchanged, 0 skipped.",
                      self.client.get("/crm?imported=vcard&new=2&enriched=1&unchanged=4&skipped=0").text)
        self.assertNotIn("Imported from", self.client.get("/crm?imported=<b>x</b>&new=1").text)
        self.assertNotIn("Imported from", self.client.get("/crm?imported=linkedin&new=lots").text)

    def test_upload_without_python_multipart_says_what_to_install(self) -> None:
        with mock.patch("core.crm._multipart_installed", return_value=False):
            got = self.client.post("/crm/import", files={"file": ("c.csv", b"x", "text/csv")}, headers=self.SAME)
        self.assertEqual(got.status_code, 503)
        self.assertIn("python-multipart", got.text)

    def test_authored_text_is_escaped(self) -> None:
        cid = self.store.add_contact(crm.clean_contact({"name": "<script>alert(1)</script>"}))
        lid = self.store.add_list(crm.clean_list({"name": "<img src=x onerror=alert(1)>"}))
        self.store.add_member(lid, cid)
        for path in ("/crm", f"/crm/contacts/{cid}", "/crm/lists", f"/crm/lists/{lid}"):
            with self.subTest(path):
                text = self.client.get(path).text
                self.assertNotIn("<script>alert(1)", text)
                self.assertNotIn("<img src=x", text)


@unittest.skipUnless(HAVE_FASTAPI, "needs fastapi and httpx")
class PipelineTab(TabBase):
    def pipeline(self) -> int:
        r = self.post("/crm/lists", {"name": "Bizdev", "stages": ", ".join(crm.DEFAULT_STAGES)})
        return int(r.headers["location"].rsplit("/", 1)[1])

    def test_pipeline_shows_stage_counts_and_takes_an_org_only_target(self) -> None:
        lid = self.pipeline()
        r = self.post(f"/crm/lists/{lid}/targets", {"org_name": "Example Hub", "org_domain": "https://www.example.org/",
                                                    "stage": "researching", "owner": "jax"})
        self.assertEqual(r.status_code, 303)
        page = self.client.get(f"/crm/lists/{lid}").text
        self.assertIn("Example Hub", page)
        self.assertIn("example.org", page)
        self.assertIn("no contact yet", page)
        self.assertIn('<div class="stat-num">1</div><div class="stat-label">researching</div>', page)
        self.assertNotIn("Heads yes + maybe", page)
        self.assertIn("pipeline", self.client.get("/crm/lists").text)

    def test_target_edits_check_the_stage_and_attach_a_contact(self) -> None:
        lid = self.pipeline()
        cid = self.store.add_contact(crm.clean_contact({"name": "Ana", "email": "ana@example.org"}))
        self.post(f"/crm/lists/{lid}/targets", {"org_name": "Example Org", "org_domain": "example.org"})
        mid = next(iter(self.store.t))
        r = self.post(f"/crm/lists/{lid}/targets/{mid}", {"stage": "sent", "contact_id": str(cid),
                                                          "next_step": "Follow-up 2", "next_step_on": "2026-12-03",
                                                          "back_stage": "sent"})
        self.assertEqual((r.status_code, r.headers["location"]), (303, f"/crm/lists/{lid}?stage=sent#t{mid}"))
        t = self.store.t[mid]
        self.assertEqual((t["stage"], t["contact_id"], t["next_step_on"]), ("sent", cid, date(2026, 12, 3)))
        bad = self.post(f"/crm/lists/{lid}/targets/{mid}", {"stage": "negotiating"})
        self.assertEqual(bad.status_code, 400)
        self.assertIn("stage must be one of", bad.text)
        self.assertEqual(self.store.t[mid]["stage"], "sent")
        self.assertIn("Ana", self.client.get(f"/crm/lists/{lid}?stage=sent").text)
        self.assertNotIn("Example Org", self.client.get(f"/crm/lists/{lid}?stage=lost").text.split("Add a target")[0])

    def test_same_org_twice_and_an_empty_target_are_refused(self) -> None:
        lid = self.pipeline()
        oid = self.store.add_org(crm.clean_org({"name": "Example Org", "domain": "example.org"}))
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets", {"org_id": str(oid)}).status_code, 303)
        again = self.post(f"/crm/lists/{lid}/targets", {"org_name": "Same Org", "org_domain": "EXAMPLE.org"})
        self.assertEqual(again.status_code, 400)
        self.assertIn("already on this list", again.text)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets", {}).status_code, 400)

    def test_targets_only_go_on_a_pipeline(self) -> None:
        lid = int(self.post("/crm/lists", {"name": "Dinner"}).headers["location"].rsplit("/", 1)[1])
        r = self.post(f"/crm/lists/{lid}/targets", {"org_name": "Example Org"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("event list", r.text)

    def test_event_lists_render_as_before(self) -> None:
        lid = int(self.post("/crm/lists", {"name": "Dinner"}).headers["location"].rsplit("/", 1)[1])
        cid = self.store.add_contact(crm.clean_contact({"name": "Bo"}))
        self.store.add_member(lid, cid, crm.clean_member({"status": "yes", "headcount": "2"}))
        page = self.client.get(f"/crm/lists/{lid}").text
        self.assertIn("Heads yes + maybe", page)
        self.assertIn(f'id="m{cid}"', page)
        self.assertNotIn("Add a target", page)

    def test_contact_links_to_an_org_and_text_is_escaped(self) -> None:
        cid = self.store.add_contact(crm.clean_contact({"name": "Ana"}))
        oid = self.store.add_org(crm.clean_org({"name": "<script>x</script>", "domain": "example.org"}))
        self.assertEqual(self.post(f"/crm/contacts/{cid}/org", {"org_id": str(oid)}).status_code, 303)
        self.assertEqual(self.store.c[cid]["org_id"], oid)
        self.assertNotIn("<script>x", self.client.get(f"/crm/contacts/{cid}").text)
        self.assertEqual(self.post(f"/crm/contacts/{cid}/org", {"org_id": "999"}).status_code, 400)
        self.assertEqual(self.post(f"/crm/contacts/{cid}/org", {"org_id": ""}).status_code, 303)
        self.assertIsNone(self.store.c[cid]["org_id"])

    def test_pipeline_posts_need_our_origin(self) -> None:
        lid = self.pipeline()
        for path in (f"/crm/lists/{lid}/targets", f"/crm/lists/{lid}/targets/1", f"/crm/lists/{lid}/targets/1/remove",
                     "/crm/contacts/1/org"):
            with self.subTest(path):
                got = self.client.post(path, data={}, headers={"origin": "https://evil.example"})
                self.assertEqual(got.status_code, 403)

@unittest.skipUnless(HAVE_FASTAPI, "needs fastapi and httpx")
class DealContactsTab(TabBase):
    def deal(self) -> tuple[int, int, int, int]:
        lid = int(self.post("/crm/lists", {"name": "Bizdev", "stages": ", ".join(crm.DEFAULT_STAGES)})
                  .headers["location"].rsplit("/", 1)[1])
        oid = self.store.add_org(crm.clean_org({"name": "Acme", "domain": "acme.example"}))
        ana = self.store.add_contact(crm.clean_contact({"name": "Ana", "email": "ana@acme.example"}))
        self.store.set_contact_org(ana, oid)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets", {"org_id": str(oid), "contact_id": str(ana),
                                                                 "contact_role": "champion"}).status_code, 303)
        return lid, next(iter(self.store.t)), oid, ana

    def test_add_target_with_a_role_shows_a_chip_and_links_the_deal_page(self) -> None:
        lid, mid, _, ana = self.deal()
        self.assertEqual(self.store.dc[(mid, ana)]["role"], "champion")
        page = self.client.get(f"/crm/lists/{lid}").text
        self.assertIn('class="crm-chip crm-primary"', page)
        self.assertIn('<span class="crm-role">champion</span>', page)
        self.assertIn(f'href="/crm/lists/{lid}/targets/{mid}">Contacts (1)</a>', page)
        self.assertNotIn('name="contact_id" form=', page)

    def test_add_existing_and_new_contacts_with_roles(self) -> None:
        lid, mid, oid, ana = self.deal()
        bo = self.store.add_contact(crm.clean_contact({"name": "Bo", "email": "bo@acme.example"}))
        self.store.set_contact_org(bo, oid)
        elsewhere = self.store.add_contact(crm.clean_contact({"name": "Cy"}))
        page = self.client.get(f"/crm/lists/{lid}/targets/{mid}").text
        self.assertIn("Someone already at Acme", page)
        at_org = page.split("<optgroup")[0].split("New contact (fill in below)")[1]
        self.assertIn("Bo (bo@acme.example)", at_org)
        self.assertNotIn(">Cy<", at_org)
        r = self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {"contact_id": str(bo), "role": "gatekeeper",
                                                                   "notes": "screens the inbox"})
        self.assertEqual((r.status_code, r.headers["location"]), (303, f"/crm/lists/{lid}/targets/{mid}"))
        r = self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {"contact_id": "", "name": "Dee",
                                                                   "email": "dee@acme.example",
                                                                   "role": "technical", "notes": "Director of IT"})
        self.assertEqual(r.status_code, 303)
        dee = next(cid for cid, c in self.store.c.items() if c["name"] == "Dee")
        self.assertEqual(self.store.c[dee]["org_id"], oid)
        self.assertIsNone(self.store.c[dee]["notes"], "the deal note stays on the deal, not the person")
        roles = {c["name"]: (c["role"], c["is_primary"]) for c in self.store.deal_contacts(mid)}
        self.assertEqual(roles, {"Ana": ("champion", True), "Bo": ("gatekeeper", False), "Dee": ("technical", False)})
        page = self.client.get(f"/crm/lists/{lid}/targets/{mid}").text
        self.assertIn("Director of IT", page)
        self.assertIn("Cy", page)
        self.assertIn("Contacts (3)", self.client.get(f"/crm/lists/{lid}").text)
        self.assertNotIn(elsewhere, {c["contact_id"] for c in self.store.deal_contacts(mid)})

    def test_bad_adds_are_refused_and_keep_what_was_typed(self) -> None:
        lid, mid, _, ana = self.deal()
        dup = self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {"contact_id": str(ana)})
        self.assertEqual(dup.status_code, 400)
        self.assertIn("already on this deal", dup.text)
        bad = self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {"name": "Eve", "email": "eve@acme.example",
                                                                     "role": "ceo"})
        self.assertEqual(bad.status_code, 400)
        self.assertIn("role must be one of", bad.text)
        self.assertIn('value="eve@acme.example"', bad.text)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {}).status_code, 400)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {"contact_id": "999"}).status_code, 400)
        self.assertEqual(self.client.get(f"/crm/lists/{lid}/targets/999").status_code, 404)
        other = int(self.post("/crm/lists", {"name": "Other", "stages": "a, b"}).headers["location"].rsplit("/", 1)[1])
        self.assertEqual(self.client.get(f"/crm/lists/{other}/targets/{mid}").status_code, 404)

    def test_change_role_set_primary_and_remove(self) -> None:
        lid, mid, oid, ana = self.deal()
        bo = self.store.add_new_deal_contact(mid, crm.clean_contact({"name": "Bo"}), {"role": "finance"})
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{bo}",
                                   {"role": "budget_owner", "notes": "the accountant"}).status_code, 303)
        self.assertEqual((self.store.dc[(mid, bo)]["role"], self.store.dc[(mid, bo)]["notes"]),
                         ("budget_owner", "the accountant"))
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{bo}", {"role": "boss"}).status_code, 400)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{bo}/primary", {}).status_code, 303)
        self.assertEqual(self.store.t[mid]["contact_id"], bo)
        self.assertEqual([c["contact_id"] for c in self.store.deal_contacts(mid) if c["is_primary"]], [bo])
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{bo}/remove", {}).status_code, 303)
        self.assertEqual(self.store.t[mid]["contact_id"], ana)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{ana}/remove", {}).status_code, 303)
        self.assertIsNone(self.store.t[mid]["contact_id"])
        self.assertIn(ana, self.store.c)
        self.assertEqual(self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{ana}/remove", {}).status_code, 404)
        self.assertIn("No contacts on this deal yet", self.client.get(f"/crm/lists/{lid}/targets/{mid}").text)

    def test_a_deal_without_an_org_keeps_its_last_contact(self) -> None:
        lid = int(self.post("/crm/lists", {"name": "People", "stages": "a, b"}).headers["location"].rsplit("/", 1)[1])
        ana = self.store.add_contact(crm.clean_contact({"name": "Ana"}))
        self.post(f"/crm/lists/{lid}/targets", {"contact_id": str(ana)})
        mid = next(iter(self.store.t))
        r = self.post(f"/crm/lists/{lid}/targets/{mid}/contacts/{ana}/remove", {})
        self.assertEqual(r.status_code, 400)
        self.assertIn("needs a contact", r.text)
        self.assertEqual(self.store.t[mid]["contact_id"], ana)

    def test_names_and_notes_are_escaped(self) -> None:
        lid, mid, _, _ = self.deal()
        self.post(f"/crm/lists/{lid}/targets/{mid}/contacts", {"name": "<img src=x onerror=1>", "notes": "<b>hi</b>"})
        for path in (f"/crm/lists/{lid}/targets/{mid}", f"/crm/lists/{lid}"):
            with self.subTest(path):
                page = self.client.get(path).text
                self.assertNotIn("<img src=x", page)
                self.assertNotIn("<b>hi</b>", page)

    def test_deal_contact_posts_need_our_origin(self) -> None:
        lid, mid, _, ana = self.deal()
        base = f"/crm/lists/{lid}/targets/{mid}/contacts"
        for path in (base, f"{base}/{ana}", f"{base}/{ana}/primary", f"{base}/{ana}/remove"):
            with self.subTest(path):
                got = self.client.post(path, data={"role": "legal"}, headers={"origin": "https://evil.example"})
                self.assertEqual(got.status_code, 403)
        self.assertEqual(self.store.dc[(mid, ana)]["role"], "champion")


@unittest.skipUnless(HAVE_FASTAPI and HAVE_MULTIPART, "needs fastapi, httpx and python-multipart")
class Import(TabBase):
    """Upload a contacts export, preview the dry run, confirm, through the tab."""

    def upload(self, name: str, data: bytes, headers: dict | None = None):
        return self.client.post("/crm/import", files={"file": (name, data, "application/octet-stream")},
                                headers=self.SAME if headers is None else headers)

    def stashed(self) -> list[Path]:
        return sorted(self.stash.iterdir()) if self.stash.exists() else []

    @staticmethod
    def token(page: str) -> str:
        return re.search(r'name="token" value="([^"]+)"', page).group(1)

    def test_import_previews_then_applies_once_then_finds_nothing_new(self) -> None:
        csv = (IMPORT_FIX / "linkedin-Connections.csv").read_bytes()
        got = self.upload("Connections.csv", csv)
        self.assertEqual(got.status_code, 200)
        self.assertIn("Read as LinkedIn Connections.csv: 5 rows", got.text)
        for num, label in ((3, "New"), (0, "Enriched"), (1, "Unchanged"), (1, "Skipped")):
            self.assertIn(f'<div class="stat-num">{num}</div><div class="stat-label">{label}</div>', got.text)
        for name in ("Alba Quintero", "Bram Oosterveld", "Cleo Varga"):
            self.assertIn(f"<li>{name}</li>", got.text)
        self.assertEqual(self.store.contacts(), [])
        self.assertEqual(len(self.stashed()), 1)
        self.assertEqual(self.stashed()[0].stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.stash.stat().st_mode & 0o777, 0o700)

        token = self.token(got.text)
        done = self.post("/crm/import/confirm", {"token": token})
        self.assertEqual(done.status_code, 303)
        self.assertEqual(done.headers["location"],
                         "/crm?imported=linkedin&new=3&enriched=0&unchanged=1&skipped=1")
        self.assertEqual(sorted(c["name"] for c in self.store.contacts()),
                         ["Alba Quintero", "Bram Oosterveld", "Cleo Varga"])
        self.assertEqual(self.stashed(), [])
        self.assertIn("Imported from LinkedIn Connections.csv: 3 added, 0 enriched, 1 unchanged, 1 skipped.",
                      self.client.get(done.headers["location"]).text)

        again = self.post("/crm/import/confirm", {"token": token})
        self.assertEqual(again.status_code, 400)
        self.assertIn("expired or was already applied", again.text)
        self.assertEqual(len(self.store.contacts()), 3)

        second = self.upload("Connections.csv", csv)
        self.assertIn('<div class="stat-num">0</div><div class="stat-label">New</div>', second.text)
        self.assertIn('<div class="stat-num">4</div><div class="stat-label">Unchanged</div>', second.text)
        self.assertEqual(self.post("/crm/import/confirm", {"token": self.token(second.text)}).headers["location"],
                         "/crm?imported=linkedin&new=0&enriched=0&unchanged=4&skipped=1")
        self.assertEqual(len(self.store.contacts()), 3)

    def test_name_only_contact_is_merged_and_shared_names_are_held_until_picked(self) -> None:
        alba = self.store.add_contact(crm.clean_contact({"name": "Alba Quintero"}))
        for _ in range(2):
            self.store.add_contact(crm.clean_contact({"name": "Cleo Varga"}))
        data = (IMPORT_FIX / "linkedin-Connections.csv").read_bytes()
        cleos = lambda: sum(1 for c in self.store.contacts() if c["name"] == "Cleo Varga")  # noqa: E731
        got = self.upload("Connections.csv", data)
        self.assertIn('<div class="stat-num">1</div><div class="stat-label">New</div>', got.text)
        self.assertIn("matches (1):", got.text)
        self.assertIn("<li>Cleo Varga</li>", got.text)
        done = self.post("/crm/import/confirm", {"token": self.token(got.text)})
        self.assertTrue(done.headers["location"].endswith("&same_name=1"))
        self.assertIn("1 left out because someone with that name", self.client.get(done.headers["location"]).text)
        self.assertEqual(self.store.contact(alba)["email"], "alba.q@example.com")
        self.assertEqual(sum(1 for c in self.store.contacts() if c["name"] == "Alba Quintero"), 1)
        self.assertEqual(cleos(), 2)
        token = self.token(self.upload("Connections.csv", data).text)
        self.assertEqual(self.post("/crm/import/confirm", {"token": token, "same_name": "x"}).status_code, 400)
        self.post("/crm/import/confirm", {"token": token, "same_name": "add"})
        self.assertEqual(cleos(), 3)

    def test_each_export_format_is_detected_from_an_upload(self) -> None:
        for fixture, label in (("google-contacts.csv", "Google Contacts CSV"), ("outlook-contacts.csv", "Outlook CSV"),
                               ("contacts.vcf", "vCard"), ("facebook-your_friends.json", "Facebook friends JSON"),
                               ("instagram-following.json", "Instagram followers/following JSON")):
            with self.subTest(fixture):
                got = self.upload(fixture, (IMPORT_FIX / fixture).read_bytes())
                self.assertEqual(got.status_code, 200)
                self.assertIn(f"Read as {label}:", got.text)

    def test_zip_other_types_unknown_csv_and_oversize_are_refused_and_nothing_is_kept(self) -> None:
        from core import crm as tab
        cases = [("linkedin.zip", b"PK\x03\x04", 400, "whole archive"),
                 ("notes.txt", b"hello", 400, "not a .csv, .vcf or .json"),
                 ("people.csv", b"Who,When\nAna,today\n", 400, "cannot tell what export people.csv is"),
                 ("big.csv", b"x" * (tab.IMPORT_MAX_BYTES + 1), 413, "larger than 10 MB")]
        for name, data, status, message in cases:
            with self.subTest(name):
                got = self.upload(name, data)
                self.assertEqual(got.status_code, status)
                self.assertIn(message, got.text)
                self.assertNotIn("--format", got.text)
        self.assertEqual(self.client.post("/crm/import", data={"x": "1"}, headers=self.SAME).status_code, 400)
        # Over the Content-Length ceiling: refused before the form is parsed,
        # which is why the missing-package check never gets a say.
        with mock.patch("core.crm._multipart_installed", return_value=False):
            got = self.upload("huge.csv", b"x" * (tab.IMPORT_MAX_BYTES + tab.MAX_FORM_BYTES + 1))
        self.assertEqual(got.status_code, 413)
        self.assertEqual(self.stashed(), [])
        self.assertEqual(self.store.contacts(), [])

    def test_foreign_upload_is_refused_before_anything_is_read(self) -> None:
        csv = (IMPORT_FIX / "linkedin-Connections.csv").read_bytes()
        for headers in ({}, {"origin": "https://evil.example"}, {"sec-fetch-site": "cross-site"}):
            with self.subTest(headers=headers):
                self.assertEqual(self.upload("Connections.csv", csv, headers).status_code, 403)
        self.assertEqual(self.stashed(), [])
        token = self.token(self.upload("Connections.csv", csv).text)
        self.assertEqual(self.client.post("/crm/import/confirm", data={"token": token},
                                          headers={"origin": "https://evil.example"}).status_code, 403)
        self.assertEqual(self.store.contacts(), [])
        self.assertEqual(len(self.stashed()), 1)

    def test_uploaded_names_and_filename_are_escaped(self) -> None:
        csv = (b"First Name,Last Name,URL,Email Address,Company,Position,Connected On\n"
               b"<script>alert(1)</script>,X,https://www.linkedin.com/in/x-test,,,,01 Jan 2024\n")
        got = self.upload("<img src=x onerror=alert(1)>.csv", csv)
        self.assertEqual(got.status_code, 200)
        self.assertNotIn("<script>alert(1)", got.text)
        self.assertNotIn("<img src=x", got.text)
        refused = self.upload("<img src=x onerror=alert(1)>.zip", b"PK")
        self.assertNotIn("<img src=x", refused.text)

    def test_abandoned_previews_are_swept_when_contacts_load(self) -> None:
        self.upload("Connections.csv", (IMPORT_FIX / "linkedin-Connections.csv").read_bytes())
        os.utime(self.stashed()[0], (1_000_000_000, 1_000_000_000))
        self.client.get("/crm")
        self.assertEqual(self.stashed(), [])

    def test_cancel_expiry_and_bad_tokens_leave_the_crm_alone(self) -> None:
        csv = (IMPORT_FIX / "linkedin-Connections.csv").read_bytes()
        token = self.token(self.upload("Connections.csv", csv).text)
        self.assertEqual(self.post("/crm/import/cancel", {"token": token}).headers["location"], "/crm")
        self.assertEqual(self.stashed(), [])
        self.assertEqual(self.post("/crm/import/confirm", {"token": token}).status_code, 400)

        token = self.token(self.upload("Connections.csv", csv).text)
        old = 1_000_000_000
        os.utime(self.stashed()[0], (old, old))
        self.assertEqual(self.post("/crm/import/confirm", {"token": token}).status_code, 400)
        self.assertEqual(self.stashed(), [])
        for bad in ("", "../../etc/passwd", "x" * 200):
            with self.subTest(bad):
                self.assertEqual(self.post("/crm/import/confirm", {"token": bad}).status_code, 400)
        self.assertEqual(self.store.contacts(), [])


@unittest.skipUnless(HAVE_FASTAPI, "needs fastapi and httpx")
class Mounted(unittest.TestCase):
    def test_core_tab_without_a_dsn_shows_setup_not_an_error(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        env = {k: v for k, v in os.environ.items() if k not in DSN_ENV_VARS}
        env.update({"CUSTOMER_HOME": str(home), "CHASSIS_PLUGINS_ROOT": str(home / "none")})
        with mock.patch.dict(os.environ, env, clear=True):
            import app as dash_app
            import tabs
            client = TestClient(dash_app.create_app(tabs.Registry(), home / "none", home / "none"),
                                follow_redirects=False)
            for path in ("/crm", "/crm/lists", "/crm/lists/1"):
                with self.subTest(path):
                    got = client.get(path)
                    self.assertEqual(got.status_code, 503)
                    self.assertIn("CRM needs Postgres", got.text)
                    self.assertIn("CHASSIS_PG_DSN", got.text)
            got = client.post("/crm/contacts", data={"name": "Ana"}, headers={"origin": "http://testserver"})
            self.assertEqual(got.status_code, 503)
            if HAVE_MULTIPART:
                csv = (IMPORT_FIX / "linkedin-Connections.csv").read_bytes()
                got = client.post("/crm/import", files={"file": ("Connections.csv", csv, "text/csv")},
                                  headers={"origin": "http://testserver"})
                self.assertEqual(got.status_code, 503)
                self.assertIn("CHASSIS_PG_DSN", got.text)
            self.assertIn('href="/crm"', client.get("/briefings").text)

    def test_router_mounts_in_another_app_with_its_own_renderer(self) -> None:
        from fastapi import FastAPI
        from fastapi.responses import JSONResponse
        from core import crm as tab

        store = MemoryStore()
        store.add_contact(crm.clean_contact({"name": "Ana"}))

        def render(request, template, context, status_code=200):
            return JSONResponse({"template": template, "names": [c["name"] for c in context["contacts"]],
                                 "section": context["active_section"]}, status_code=status_code)
        other = FastAPI()
        other.include_router(tab.build_router(render, store), prefix="/people")
        self.assertEqual(TestClient(other).get("/people").json(),
                         {"template": "crm_contacts.html", "names": ["Ana"], "section": "crm"})


@unittest.skipUnless(PG_DSN and HAVE_FASTAPI, "set CHASSIS_TEST_PG_DSN to a throwaway database")
class Postgres(TabBase):
    """The real migration, store and constraints. Drops the CRM tables first."""

    @classmethod
    def setUpClass(cls) -> None:
        from chassis.db.connection import connect
        from chassis.db.migrate import apply_migrations
        with connect(dsn=PG_DSN) as conn:
            conn.execute("DROP TABLE IF EXISTS crm_deal_contacts, crm_suppressions, crm_memberships, crm_lists, "
                         "crm_contacts, crm_orgs")
            if conn.execute("SELECT to_regclass('chassis_schema_migrations')").fetchone()[0]:
                conn.execute("DELETE FROM chassis_schema_migrations WHERE name IN "
                             "('003_crm.sql', '004_crm_pipeline.sql', '005_crm_deal_contacts.sql')")
            conn.commit()
            cls.applied = apply_migrations(conn)

    def make_store(self):
        from chassis.db.connection import connect
        return crm.Store(lambda: connect(dsn=PG_DSN, dict_rows=True))

    def setUp(self) -> None:
        super().setUp()
        from chassis.db.connection import connect
        with connect(dsn=PG_DSN) as conn:
            conn.execute("TRUNCATE crm_deal_contacts, crm_suppressions, crm_memberships, crm_lists, crm_contacts, "
                         "crm_orgs")
            conn.commit()

    def test_migration_applied_and_reruns_as_a_no_op(self) -> None:
        from chassis.db.connection import connect
        from chassis.db.migrate import apply_migrations
        self.assertIn("003_crm.sql", self.applied)
        with connect(dsn=PG_DSN) as conn:
            self.assertEqual(apply_migrations(conn), [])

    def test_store_round_trip_and_constraints(self) -> None:
        s = self.store
        cid = s.add_contact(crm.clean_contact({"name": "Ana", "email": "a@example.com"}))
        lid = s.add_list(crm.clean_list({"name": "Picnic", "event_date": "2026-05-01"}))
        self.assertTrue(s.add_member(lid, cid, crm.clean_member({"status": "yes", "headcount": "2"}),
                                     raw_source="Ana +1 yes"))
        self.assertFalse(s.add_member(lid, cid))
        self.assertEqual(s.members(lid)[0]["raw_source"], "Ana +1 yes")
        self.assertTrue(s.update_member(lid, cid, {"raw_source": "Ana +1 (yes)"}))
        self.assertEqual(s.members(lid)[0]["raw_source"], "Ana +1 (yes)")
        self.assertTrue(s.update_contact(cid, crm.clean_contact({"name": "Ana B", "whatsapp": "+1 555 0100"})))
        self.assertEqual((s.contact(cid)["name"], s.contact(cid)["email"], s.contact(cid)["whatsapp"]),
                         ("Ana B", None, "+1 555 0100"))
        self.assertEqual(s.memberships_of(cid)[0]["list_name"], "Picnic")
        self.assertTrue(s.update_list(lid, crm.clean_list({"name": "Picnic 2", "event_date": ""})))
        self.assertEqual((s.get_list(lid)["name"], s.get_list(lid)["event_date"]), ("Picnic 2", None))
        self.assertFalse(s.update_contact(999999, crm.clean_contact({"name": "X"})))
        self.assertTrue(s.update_member(lid, cid, crm.clean_member({"last_followup_on": "2026-04-20"}, partial=True)))
        m = s.members(lid)[0]
        self.assertEqual((m["status"], m["headcount"], m["last_followup_on"]), ("yes", 2, date(2026, 4, 20)))
        self.assertEqual(s.lists()[0]["headcount_yes"], 2)
        self.assertEqual(s.contacts("+1 555")[0]["list_count"], 1)
        bo = s.add_contact(crm.clean_contact({"name": "Bo", "notes": "met at Picnic"}))
        self.assertEqual((s.count_contacts(), s.count_contacts("picnic"), s.count_contacts("nobody")), (2, 1, 0))
        self.assertEqual([c["name"] for c in s.contacts(limit=1, offset=1)], ["Bo"])
        self.assertTrue(s.delete_contact(bo))
        with self.assertRaises(crm.CrmError):
            s.update_member(lid, cid, {"status": "attending"})
        with self.assertRaises(crm.CrmError):
            s.add_member(lid, 999999)
        self.assertTrue(s.delete_contact(cid))
        self.assertEqual(s.members(lid), [])
        self.assertTrue(s.delete_list(lid))

    def test_tab_end_to_end(self) -> None:
        lid = int(self.post("/crm/lists", {"name": "Dinner"}).headers["location"].rsplit("/", 1)[1])
        cid = int(self.post("/crm/contacts", {"name": "Bo"}).headers["location"].rsplit("/", 1)[1])
        self.assertEqual(self.post(f"/crm/lists/{lid}/members", {"contact_id": str(cid), "headcount": "3",
                                                                 "status": "maybe"}).status_code, 303)
        self.assertIn('<div class="stat-num">3</div><div class="stat-label">Heads yes + maybe</div>',
                      self.client.get(f"/crm/lists/{lid}").text)
        self.assertEqual(self.post(f"/crm/contacts/{cid}", {"name": "Bo Edited", "email": "bo@example.com"}).status_code, 303)
        self.assertIn("Dinner", self.client.get(f"/crm/contacts/{cid}").text)
        self.assertEqual(self.post(f"/crm/lists/{lid}", {"name": "Dinner moved", "event_date": "2026-06-01"}).status_code, 303)
        self.assertIn("Bo Edited", self.client.get(f"/crm/lists/{lid}").text)
        self.assertIn("2026-06-01", self.client.get("/crm/lists").text)
        self.assertEqual(self.post(f"/crm/contacts/{cid}/delete", {}).status_code, 303)
        self.assertEqual(self.post(f"/crm/lists/{lid}/delete", {}).status_code, 303)

    def test_pipeline_store_round_trip_and_constraints(self) -> None:
        s = self.store
        lid = s.add_list(crm.clean_list({"name": "Bizdev", "stages": ",".join(crm.DEFAULT_STAGES)}))
        self.assertEqual(s.get_list(lid)["stages"], list(crm.DEFAULT_STAGES))
        oid = s.add_org(crm.clean_org({"name": "Example Org", "domain": "www.example.org"}))
        self.assertEqual(s.add_org(crm.clean_org({"name": "Dupe", "domain": "example.org"})), oid)
        mid = s.add_target(lid, oid, None, crm.clean_target({"owner": "jax"}, crm.DEFAULT_STAGES))
        self.assertIsNotNone(mid)
        self.assertIsNone(s.add_target(lid, oid, None, crm.clean_target({}, crm.DEFAULT_STAGES)))
        row = s.members(lid)[0]
        self.assertEqual((row["member_id"], row["contact_id"], row["org_name"], row["stage"]),
                         (mid, None, "Example Org", "researching"))
        cid = s.add_contact(crm.clean_contact({"name": "Ana", "email": "ana@example.org"}))
        self.assertTrue(s.set_contact_org(cid, oid))
        self.assertEqual(s.contact(cid)["org_name"], "Example Org")
        self.assertTrue(s.update_target(lid, mid, {"stage": "sent", "contact_id": cid,
                                                   "next_step_on": date(2026, 12, 3)}))
        self.assertEqual(s.member(mid)["contact_id"], cid)
        self.assertEqual(s.memberships_of(cid)[0]["stage"], "sent")
        with self.assertRaises(crm.CrmError):
            s.add_target(lid, None, None, {})
        with self.assertRaises(crm.CrmError):  # crm_memberships_who: a target needs an org or a contact
            s._run(lambda cur: cur.execute(
                "UPDATE crm_memberships SET org_id = NULL, contact_id = NULL WHERE id = %s", (mid,)))
        self.assertFalse(s.update_target(lid + 999, mid, {"stage": "lost"}))
        self.assertTrue(s.remove_target(lid, mid))
        self.assertTrue(s.delete_list(lid))
        self.assertTrue(s.delete_contact(cid))

    def test_suppression_blocks_by_address_and_by_domain(self) -> None:
        s = self.store
        self.assertTrue(s.suppress("opt_out", address="Ana@Example.org"))
        self.assertFalse(s.suppress("opt_out", address="ana@example.org"))
        self.assertEqual(s.suppressed("ANA@example.org")["reason"], "opt_out")
        self.assertIsNone(s.suppressed("bo@example.org"))
        self.assertTrue(s.suppress("complaint", domain="https://www.blocked.example/"))
        self.assertEqual(s.suppressed("anyone@blocked.example")["domain"], "blocked.example")
        with self.assertRaises(crm.CrmError):
            s.suppress("because", address="x@example.org")
        with self.assertRaises(crm.CrmError):
            s.suppress("manual")
        self.assertEqual(len(s.suppressions()), 2)

    def test_004_runs_twice_on_its_own(self) -> None:
        from chassis.db.connection import connect
        from chassis.db.migrate import MIGRATIONS_DIR
        sql = (MIGRATIONS_DIR / "004_crm_pipeline.sql").read_text()
        with connect(dsn=PG_DSN) as conn:
            conn.execute(sql)
            conn.execute(sql)
            conn.commit()
            n = conn.execute("SELECT count(*) FROM pg_constraint WHERE conname = 'crm_memberships_who'").fetchone()[0]
        self.assertEqual(n, 1)


    def deal(self, s: crm.Store) -> tuple[int, int, int, int]:
        lid = s.add_list(crm.clean_list({"name": "Deals", "stages": "open, won"}))
        oid = s.add_org(crm.clean_org({"name": "Acme", "domain": f"acme{lid}.example"}))
        ana = s.add_contact(crm.clean_contact({"name": "Ana", "email": f"ana@acme{lid}.example"}))
        mid = s.add_target(lid, oid, ana, crm.clean_target({}, ["open", "won"]))
        return lid, oid, ana, mid

    def test_deal_contacts_round_trip_through_the_real_store(self) -> None:
        s = self.store
        lid, oid, ana, mid = self.deal(s)
        self.assertEqual([(c["contact_id"], c["role"], c["is_primary"]) for c in s.deal_contacts(mid)],
                         [(ana, "other", True)])
        self.assertTrue(s.update_deal_contact(mid, ana, {"role": "champion"}))
        bo = s.add_new_deal_contact(mid, crm.clean_contact({"name": "Bo", "email": "bo@example.org"}),
                                    {"role": "gatekeeper", "notes": "front desk"})
        self.assertEqual(s.contact(bo)["org_id"], oid)
        self.assertEqual([c["name"] for c in s.org_contacts(oid)], ["Bo"])
        cy = s.add_contact(crm.clean_contact({"name": "Cy"}))
        self.assertTrue(s.add_deal_contact(mid, cy, {"role": "finance"}))
        self.assertFalse(s.add_deal_contact(mid, cy, {"role": "legal"}))
        rows = s.deal_contacts(mid)
        self.assertEqual([(c["name"], c["role"], c["is_primary"]) for c in rows],
                         [("Ana", "champion", True), ("Bo", "gatekeeper", False), ("Cy", "finance", False)])
        self.assertEqual(len(s.deal_contacts_on_list(lid)[mid]), 3)
        self.assertTrue(s.set_primary(mid, bo))
        self.assertEqual(s.member(mid)["contact_id"], bo)
        self.assertEqual([c["name"] for c in s.deal_contacts(mid) if c["is_primary"]], ["Bo"])
        self.assertFalse(s.set_primary(mid, s.add_contact(crm.clean_contact({"name": "Not on it"}))))
        self.assertTrue(s.remove_deal_contact(mid, bo))
        self.assertEqual(s.member(mid)["contact_id"], ana)
        self.assertEqual({c["name"] for c in s.deal_contacts(mid)}, {"Ana", "Cy"})
        self.assertEqual(s.memberships_of(cy)[0]["role"], "finance")
        self.assertEqual(s.contacts("Cy")[0]["list_count"], 1)
        with self.assertRaises(crm.CrmError):  # the CHECK on role
            s.update_deal_contact(mid, cy, {"role": "ceo"})
        self.assertTrue(s.remove_deal_contact(mid, ana))
        self.assertTrue(s.remove_deal_contact(mid, cy))
        self.assertIsNone(s.member(mid)["contact_id"])
        self.assertTrue(s.add_deal_contact(mid, cy, {"role": "finance"}))
        self.assertEqual(s.member(mid)["contact_id"], cy, "the first contact on a deal with none becomes primary")

    def test_old_writers_of_contact_id_keep_the_primary_in_step(self) -> None:
        s = self.store
        lid, oid, ana, mid = self.deal(s)
        bo = s.add_contact(crm.clean_contact({"name": "Bo"}))
        self.assertTrue(s.update_target(lid, mid, {"contact_id": bo}))
        got = {c["name"]: c["is_primary"] for c in s.deal_contacts(mid)}
        self.assertEqual(got, {"Ana": False, "Bo": True})
        self.assertTrue(s.update_target(lid, mid, {"contact_id": None}))
        self.assertEqual([c["is_primary"] for c in s.deal_contacts(mid)], [False, False])
        with self.assertRaises(crm.CrmError):  # one primary per deal
            s._run(lambda cur: cur.execute("UPDATE crm_deal_contacts SET is_primary = TRUE WHERE membership_id = %s",
                                           (mid,)))

    def test_primary_cannot_be_the_primary_of_another_deal_on_the_list(self) -> None:
        s = self.store
        lid, oid, ana, mid = self.deal(s)
        other = s.add_target(lid, s.add_org(crm.clean_org({"name": "Beta", "domain": f"beta{lid}.example"})), None,
                             crm.clean_target({}, ["open", "won"]))
        self.assertTrue(s.add_deal_contact(other, ana, {"role": "legal"}))
        self.assertIsNone(s.member(other)["contact_id"])
        with self.assertRaises(crm.CrmError):
            s.set_primary(other, ana)

    def test_deleting_the_primary_contact_keeps_the_deal(self) -> None:
        s = self.store
        lid, oid, ana, mid = self.deal(s)
        bo = s.add_new_deal_contact(mid, crm.clean_contact({"name": "Bo"}), {"role": "technical"})
        self.assertTrue(s.delete_contact(ana))
        self.assertEqual(s.member(mid)["contact_id"], bo)
        self.assertEqual([(c["name"], c["is_primary"]) for c in s.deal_contacts(mid)], [("Bo", True)])
        self.assertTrue(s.delete_contact(bo))
        self.assertIsNotNone(s.member(mid), "an org's deal outlives its last contact")
        self.assertIsNone(s.member(mid)["contact_id"])
        elist = s.add_list(crm.clean_list({"name": "Dinner"}))
        cy = s.add_contact(crm.clean_contact({"name": "Cy"}))
        s.add_member(elist, cy)
        self.assertTrue(s.delete_contact(cy))
        self.assertEqual(s.members(elist), [], "event lists still lose the person with the contact")

    def test_005_runs_twice_on_its_own(self) -> None:
        from chassis.db.connection import connect
        from chassis.db.migrate import MIGRATIONS_DIR
        sql = (MIGRATIONS_DIR / "005_crm_deal_contacts.sql").read_text()
        with connect(dsn=PG_DSN) as conn:
            conn.execute(sql)
            conn.execute(sql)
            conn.commit()
            n = conn.execute("SELECT count(*) FROM pg_trigger WHERE tgname IN "
                             "('crm_memberships_primary_sync', 'crm_contacts_handover')").fetchone()[0]
        self.assertEqual(n, 2)


@unittest.skipUnless(PG_DSN, "set CHASSIS_TEST_PG_DSN to a throwaway database")
class FreshDatabase(unittest.TestCase):
    """Every migration on an empty database, and 004 over 003 data already in use.
    Each test makes its own database next to CHASSIS_TEST_PG_DSN and removes it."""

    def setUp(self) -> None:
        import secrets
        from chassis.db.connection import connect
        self.name = f"crm_fresh_{secrets.token_hex(4)}"
        with connect(dsn=PG_DSN) as admin:
            admin.autocommit = True
            admin.execute(f"CREATE DATABASE {self.name}")
        self.dsn = f"{PG_DSN.rsplit('/', 1)[0]}/{self.name}"

        def cleanup() -> None:
            with connect(dsn=PG_DSN) as admin:
                admin.autocommit = True
                admin.execute(f"DROP DATABASE IF EXISTS {self.name} WITH (FORCE)")
        self.addCleanup(cleanup)

    def store(self) -> crm.Store:
        from chassis.db.connection import connect
        return crm.Store(lambda: connect(dsn=self.dsn, dict_rows=True))

    def test_every_migration_applies_on_an_empty_database_then_reruns_as_a_no_op(self) -> None:
        from chassis.db.connection import connect
        from chassis.db.migrate import apply_migrations
        with connect(dsn=self.dsn) as conn:
            ran = apply_migrations(conn)
            self.assertIn("004_crm_pipeline.sql", ran)
            self.assertEqual(apply_migrations(conn), [])
            tables = {r[0] for r in conn.execute(
                "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'crm_%'").fetchall()}
        self.assertEqual(tables, {"crm_contacts", "crm_lists", "crm_memberships", "crm_orgs", "crm_suppressions",
                                  "crm_deal_contacts"})
        self.store().check()

    def test_004_keeps_existing_event_lists(self) -> None:
        import shutil
        from chassis.db.connection import connect
        from chassis.db.migrate import MIGRATIONS_DIR, apply_migrations
        with tempfile.TemporaryDirectory() as tmp:
            for f in MIGRATIONS_DIR.glob("00[123]_*.sql"):
                shutil.copy(f, tmp)
            with connect(dsn=self.dsn) as conn:
                self.assertEqual(apply_migrations(conn, Path(tmp)),
                                 ["001_pacman_queue.sql", "002_contacts.sql", "003_crm.sql"])
        with connect(dsn=self.dsn) as conn:
            cid = conn.execute("INSERT INTO crm_contacts (name) VALUES ('Ana') RETURNING id").fetchone()[0]
            lid = conn.execute("INSERT INTO crm_lists (name) VALUES ('Dinner') RETURNING id").fetchone()[0]
            conn.execute("INSERT INTO crm_memberships (list_id, contact_id, status, headcount) "
                         "VALUES (%s, %s, 'yes', 2)", (lid, cid))
            conn.commit()
            self.assertEqual(apply_migrations(conn), ["004_crm_pipeline.sql", "005_crm_deal_contacts.sql"])
        store = self.store()
        self.assertIsNone(store.get_list(lid)["stages"])
        m = store.members(lid)[0]
        self.assertEqual((m["name"], m["status"], m["headcount"], m["org_id"]), ("Ana", "yes", 2, None))
        self.assertEqual([(c["contact_id"], c["role"], c["is_primary"]) for c in store.deal_contacts(m["member_id"])],
                         [(cid, "other", True)])

    def test_005_backfills_each_deal_s_contact_as_its_primary(self) -> None:
        import shutil
        from chassis.db.connection import connect
        from chassis.db.migrate import MIGRATIONS_DIR, apply_migrations
        with tempfile.TemporaryDirectory() as tmp:
            for f in MIGRATIONS_DIR.glob("00[1234]_*.sql"):
                shutil.copy(f, tmp)
            with connect(dsn=self.dsn) as conn:
                apply_migrations(conn, Path(tmp))
        with connect(dsn=self.dsn) as conn:
            lid = conn.execute("INSERT INTO crm_lists (name, stages) VALUES ('Bizdev', '{open,won}') "
                               "RETURNING id").fetchone()[0]
            oid = conn.execute("INSERT INTO crm_orgs (name, domain) VALUES ('Acme', 'acme.example') "
                               "RETURNING id").fetchone()[0]
            cid = conn.execute("INSERT INTO crm_contacts (name, org_id) VALUES ('Ana', %s) RETURNING id",
                               (oid,)).fetchone()[0]
            with_contact = conn.execute("INSERT INTO crm_memberships (list_id, org_id, contact_id, stage) "
                                        "VALUES (%s, %s, %s, 'open') RETURNING id", (lid, oid, cid)).fetchone()[0]
            oid2 = conn.execute("INSERT INTO crm_orgs (name) VALUES ('Beta') RETURNING id").fetchone()[0]
            org_only = conn.execute("INSERT INTO crm_memberships (list_id, org_id, stage) VALUES (%s, %s, 'open') "
                                    "RETURNING id", (lid, oid2)).fetchone()[0]
            conn.commit()
            self.assertEqual(apply_migrations(conn), ["005_crm_deal_contacts.sql"])
            rows = conn.execute("SELECT membership_id, contact_id, role, is_primary FROM crm_deal_contacts").fetchall()
        self.assertEqual(rows, [(with_contact, cid, "other", True)])
        self.assertEqual(self.store().deal_contacts(org_only), [])


if __name__ == "__main__":
    unittest.main()
