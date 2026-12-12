"""Notion adapter — page+block model via Notion's REST API.

Implements both surfaces:

- `notes` over the Pages + Blocks endpoints (free-form prose pages with
  appendable block children).
- `database` over the Databases endpoint (structured rows with property schemas).

Per-installer config (chassis.config.yaml):

    second_brain:
      backend: notion
      notion:
        token: ${NOTION_API_TOKEN}        # from .env / Vaultwarden
        notes_root: <page-id>                       # parent page for create_doc
        databases:                                  # named handles → uuid
          lp_crm: <database-id>
          startup_pipeline: <database-id>
        natural_keys:                               # which property is the
          lp_crm: email                             # uniqueness key per DB
          startup_pipeline: deal_name

Writes go through Notion's native markdown API (Notion-flavored Markdown,
`markdown_version: "v2"`): `create_doc` creates a child page under
`notes_root` with the body in `markdown`, and `append_to_doc` inserts markdown
at the end of a page via `PATCH /pages/{id}/markdown`. Notion does the parsing,
so headings, lists, to-dos and bold/italic land as real blocks and annotations
(behalfbot#373). Reads still walk the block tree: `read_doc` reconstructs
markdown from it, and `read_doc_source` needs the block shape for page ids.

`databases` config holds database ids. Since API version 2025-09-03 rows live
in a database's data source, so each database id is resolved once to its
single data source and queries / row creates go to that.

For databases the natural-key map drives `upsert_row` semantics: query by the
natural-key value, patch if found, create if not.
"""

from __future__ import annotations

import email.utils
import json
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any

from chassis.second_brain.base import (
    DatabaseAdapter,
    NotesAdapter,
    SearchHit,
    SecondBrainAdapter,
)

# 2026-12-01 is the version whose markdown endpoints default to Notion-flavored
# Markdown (v2). Moving here from 2022-06-28 also crossed 2025-09-03 (databases
# -> data sources) and 2026-03-11 (`archived` -> `in_trash`, unused here).
NOTION_API_VERSION = "2026-12-01"
NOTION_MARKDOWN_VERSION = "v2"
NOTION_API_ROOT = "https://api.notion.com/v1"

# list_recent scans the /search endpoint newest-first until it walks past the
# window. Cap the scan so a huge workspace cannot turn one call into an
# unbounded crawl - 500 pages (5 API calls) covers any sane daily window.
_LIST_RECENT_SCAN_CAP = 500

# list_children must fetch EVERY child block before it can sort by title and
# truncate, so the pagination bound lives here rather than in the caller's
# `limit`. 1000 blocks (10 API calls) is well past any hand-maintained
# container; beyond it the listing is truncated in Notion's document order,
# which is the one case where the title-order guarantee cannot hold.
_LIST_CHILDREN_SCAN_CAP = 1000

# 429 handling: Notion averages ~3 requests/second per integration. Retries
# are bounded and each sleep is capped so a hostile Retry-After header cannot
# park the process for minutes.
_MAX_RATE_LIMIT_RETRIES = 5
_MAX_RETRY_AFTER_SECONDS = 30.0


def _to_utc(value: datetime) -> datetime:
    """Normalize to aware-UTC. Naive datetimes are interpreted as local time
    (that is `datetime.astimezone`'s behavior for naive input)."""
    return value.astimezone(timezone.utc)


def _parse_notion_ts(raw: str | None) -> datetime | None:
    """Parse Notion's ISO-8601 timestamps (e.g. `2026-07-09T10:00:00.000Z`)."""
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None


class NotionError(RuntimeError):
    """Raised when Notion API returns a non-2xx response."""


def _retry_after_seconds(exc: urllib.error.HTTPError, attempt: int) -> float:
    """Delay before retrying a 429. Honours Retry-After (seconds or HTTP-date),
    falls back to linear backoff, and is always capped."""
    raw = (exc.headers.get("Retry-After") or "").strip() if exc.headers else ""
    delay: float | None = None
    if raw:
        try:
            delay = float(raw)
        except ValueError:
            try:
                parsed = email.utils.parsedate_to_datetime(raw)
                delay = (parsed - datetime.now(timezone.utc)).total_seconds()
            except (TypeError, ValueError):
                delay = None
    if delay is None or delay < 0:
        delay = float(attempt + 1)
    return min(delay, _MAX_RETRY_AFTER_SECONDS)


def _request(token: str, method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """One Notion API call, with bounded retry on 429 only.

    Retrying a rate-limited request is safe even for non-idempotent writes:
    a 429 means Notion's limiter rejected the request BEFORE executing it, so
    a retried append cannot double-write. Network errors and 5xx responses are
    deliberately NOT retried - there the request may have been applied before
    the failure surfaced, and a blind retry of an append double-writes.
    """
    url = NOTION_API_ROOT + path
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    for attempt in range(_MAX_RATE_LIMIT_RETRIES + 1):
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "Authorization": f"Bearer {token}",
                "Notion-Version": NOTION_API_VERSION,
                "Content-Type": "application/json",
            },
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:500]
            if exc.code == 429:
                if attempt < _MAX_RATE_LIMIT_RETRIES:
                    time.sleep(_retry_after_seconds(exc, attempt))
                    continue
                raise NotionError(
                    f"Notion {method} {path} → HTTP 429 (rate limited) after "
                    f"{_MAX_RATE_LIMIT_RETRIES + 1} attempts, giving up: {detail}"
                ) from exc
            raise NotionError(f"Notion {method} {path} → HTTP {exc.code}: {detail}") from exc
        except urllib.error.URLError as exc:
            raise NotionError(f"Notion {method} {path} request failed: {exc}") from exc
    raise NotionError(f"Notion {method} {path}: retry loop exited without a response")


def _blocks_to_markdown(blocks: list[dict[str, Any]]) -> str:
    """Reconstruct markdown from Notion block children (plain text, no annotations)."""
    lines: list[str] = []
    for block in blocks:
        block_type = block.get("type")
        if block_type == "paragraph":
            rich_text = block.get("paragraph", {}).get("rich_text", [])
            lines.append("".join(part.get("plain_text", "") for part in rich_text))
        elif block_type in ("heading_1", "heading_2", "heading_3", "heading_4"):
            level = int(block_type[-1])
            rich_text = block.get(block_type, {}).get("rich_text", [])
            text = "".join(part.get("plain_text", "") for part in rich_text)
            lines.append(f"{'#' * level} {text}")
        elif block_type in ("bulleted_list_item", "numbered_list_item"):
            rich_text = block.get(block_type, {}).get("rich_text", [])
            text = "".join(part.get("plain_text", "") for part in rich_text)
            prefix = "- " if block_type == "bulleted_list_item" else "1. "
            lines.append(f"{prefix}{text}")
        else:
            for value in block.get(block_type or "", {}).values():
                if isinstance(value, list):
                    lines.append(
                        "".join(part.get("plain_text", "") for part in value if isinstance(part, dict))
                    )
    return "\n".join(lines)


def _strip_title_heading(body: str, title: str) -> str:
    """Drop a leading `# <title>` line from a page body.

    Notion renders the title above the body, so a body that repeats it as an
    H1 shows the title twice - and on create Notion swallows a leading H1
    instead of rendering it (reported live in behalfbot#373). Every seed doc
    opens this way. Only an H1 whose text matches the title is removed; any
    other body goes through untouched.
    """
    lines = body.split("\n")
    for index, line in enumerate(lines):
        if not line.strip():
            continue
        stripped = line.strip()
        if stripped.startswith("# ") and stripped[2:].strip() == title.strip():
            return "\n".join(lines[index + 1 :]).lstrip("\n")
        return body
    return body


class NotionNotes(NotesAdapter):
    def __init__(self, token: str, notes_root: str) -> None:
        self._token = token
        self._notes_root = notes_root

    def create_doc(self, parent: str, title: str, body: str) -> str:
        parent_id = parent or self._notes_root
        payload: dict[str, Any] = {
            "parent": {"page_id": parent_id},
            "properties": {
                "title": [{"type": "text", "text": {"content": title[:200]}}],
            },
        }
        markdown = _strip_title_heading(body, title)
        if markdown.strip():
            # markdown_version without markdown is a 400, so both or neither.
            payload["markdown"] = markdown
            payload["markdown_version"] = NOTION_MARKDOWN_VERSION
        result = _request(self._token, "POST", "/pages", payload)
        return result.get("id", "")

    def append_to_doc(self, doc_id: str, content: str) -> None:
        if not content.strip():
            return
        _request(
            self._token,
            "PATCH",
            f"/pages/{doc_id}/markdown",
            {
                "markdown_version": NOTION_MARKDOWN_VERSION,
                "type": "insert_content",
                "insert_content": {"content": content, "position": {"type": "end"}},
            },
        )

    def read_doc(self, doc_id: str) -> str:
        children = _request(self._token, "GET", f"/blocks/{doc_id}/children?page_size=100")
        return _blocks_to_markdown(children.get("results", []))

    def read_doc_source(self, doc_id: str) -> str:
        """`read_doc`, plus the page id of every page link.

        `read_doc` keeps only `plain_text`, which drops the id a page mention or
        a `link_to_page` block carries, so a caller checking which pages a doc
        links to could only match titles. Here each link also renders as
        `notion:<page id>`, the chassis pointer format.
        """
        children = _request(self._token, "GET", f"/blocks/{doc_id}/children?page_size=100")
        blocks = children.get("results", [])
        lines = [_blocks_to_markdown(blocks)]
        for block in blocks:
            if block.get("type") == "link_to_page":
                page_id = (block.get("link_to_page") or {}).get("page_id")
                if page_id:
                    lines.append(f"notion:{page_id}")
            for value in (block.get(block.get("type") or "") or {}).values():
                if not isinstance(value, list):
                    continue
                for part in value:
                    page = ((part or {}).get("mention") or {}).get("page") if isinstance(part, dict) else None
                    if page and page.get("id"):
                        lines.append(f"notion:{page['id']} {part.get('plain_text', '')}".rstrip())
        return "\n".join(line for line in lines if line)

    def get_deeplink(self, doc_id: str) -> str:
        return f"https://www.notion.so/{doc_id.replace('-', '')}"

    def link_blocks(self, from_id: str, to_id: str) -> None:
        _request(
            self._token,
            "PATCH",
            f"/blocks/{from_id}/children",
            {
                "children": [
                    {
                        "object": "block",
                        "type": "link_to_page",
                        "link_to_page": {"type": "page_id", "page_id": to_id},
                    }
                ]
            },
        )

    def search(self, query: str, limit: int = 10) -> list[SearchHit]:
        result = _request(
            self._token,
            "POST",
            "/search",
            {"query": query, "page_size": limit, "filter": {"value": "page", "property": "object"}},
        )
        hits: list[SearchHit] = []
        for page in result.get("results", [])[:limit]:
            page_id = page.get("id", "")
            title = _extract_page_title(page)
            hits.append(
                SearchHit(
                    id=page_id,
                    title=title,
                    snippet="",
                    deeplink=f"https://www.notion.so/{page_id.replace('-', '')}",
                    raw=page,
                )
            )
        return hits

    def list_children(self, parent: str, limit: int = 200) -> list[SearchHit]:
        """Child pages of `parent`, ascending by title, code-point order.

        `parent` is a page id, or `""` for the configured `notes_root` - the
        same convention `create_doc` uses. Children come from the block tree
        (`GET /blocks/{id}/children`), because in Notion a sub-page IS a block
        of type `child_page` sitting among the parent's prose. Paragraphs,
        headings and every other block type are skipped; only `child_page`
        survives.

        A `child_page` block's id IS the page id, so `read_doc(hit.id)` and
        `get_deeplink(hit.id)` both work on what comes back. The title is read
        from `child_page.title` rather than from the page's properties, which
        saves one API call per child.

        `child_database` children are deliberately NOT returned. A database is
        the `DatabaseAdapter` surface's concern, `read_doc` cannot render one,
        and quietly mixing rows-containers into a prose listing would make a
        drift check report a mismatch it has no way to fix.

        Not-found: Notion answers 404 and `_request` raises `NotionError`, the
        same path `read_doc` takes. Be aware the 404 is AMBIGUOUS - Notion
        returns it both for a page that does not exist and for one that exists
        but was never shared with the integration, and the response body does
        not distinguish them. An empty-but-existing page returns `[]`.

        Ordering is applied client-side, which discards Notion's document
        order - the sequence the page actually reads in. That is a real loss
        and it is accepted on purpose: a cross-backend contract needs one
        ordering rule, and document order has no equivalent on the other two
        backends. The source block is preserved verbatim under `raw` for
        callers that need more.
        """
        page_id = parent or self._notes_root
        blocks: list[dict[str, Any]] = []
        cursor: str | None = None
        while len(blocks) < _LIST_CHILDREN_SCAN_CAP:
            path = f"/blocks/{page_id}/children?page_size=100"
            if cursor:
                path += f"&start_cursor={cursor}"
            result = _request(self._token, "GET", path)
            blocks.extend(result.get("results", []))
            if not result.get("has_more"):
                break
            cursor = result.get("next_cursor")
            if not cursor:
                break
        hits: list[SearchHit] = []
        for block in blocks[:_LIST_CHILDREN_SCAN_CAP]:
            if block.get("type") != "child_page":
                continue
            child_id = block.get("id", "")
            hits.append(
                SearchHit(
                    id=child_id,
                    title=block.get("child_page", {}).get("title", "") or "(untitled)",
                    snippet="",
                    deeplink=f"https://www.notion.so/{child_id.replace('-', '')}",
                    raw=block,
                )
            )
        hits.sort(key=lambda hit: (hit.title, hit.id))
        return hits[: int(limit)]

    def list_recent(
        self,
        since: datetime,
        until: datetime,
        min_content_len: int = 0,
        limit: int = 50,
    ) -> list[SearchHit]:
        """Pages with `last_edited_time` in [since, until), newest first.

        Honest divergences from the SiYuan implementation:
          - Notion's /search endpoint has NO timestamp filter, only a sort.
            This scans newest-first and windows client-side, stopping as soon
            as results predate `since` (or after `_LIST_RECENT_SCAN_CAP`
            pages, whichever comes first).
          - `last_edited_time` has MINUTE granularity - Notion truncates
            seconds. Edits within the same minute as a window boundary can
            fall on either side of it.
          - Only pages shared with the integration are visible at all.
          - `min_content_len` costs one extra API call per candidate page
            (Notion does not expose content length on search results); the
            length measured is the reconstructed-markdown length of the first
            100 blocks.
        """
        since_utc = _to_utc(since)
        until_utc = _to_utc(until)
        hits: list[SearchHit] = []
        cursor: str | None = None
        scanned = 0
        while scanned < _LIST_RECENT_SCAN_CAP:
            payload: dict[str, Any] = {
                "page_size": 100,
                "sort": {"direction": "descending", "timestamp": "last_edited_time"},
                "filter": {"value": "page", "property": "object"},
            }
            if cursor:
                payload["start_cursor"] = cursor
            result = _request(self._token, "POST", "/search", payload)
            for page in result.get("results", []):
                scanned += 1
                edited = _parse_notion_ts(page.get("last_edited_time"))
                if edited is None or edited >= until_utc:
                    continue
                if edited < since_utc:
                    return hits  # sorted descending - everything after is older
                if min_content_len > 0:
                    body = self.read_doc(page.get("id", ""))
                    if len(body) < min_content_len:
                        continue
                page_id = page.get("id", "")
                hits.append(
                    SearchHit(
                        id=page_id,
                        title=_extract_page_title(page),
                        snippet="",
                        deeplink=f"https://www.notion.so/{page_id.replace('-', '')}",
                        raw=page,
                    )
                )
                if len(hits) >= limit:
                    return hits
            if not result.get("has_more"):
                break
            cursor = result.get("next_cursor")
        return hits


def _extract_page_title(page: dict[str, Any]) -> str:
    properties = page.get("properties", {})
    for prop in properties.values():
        if prop.get("type") == "title":
            rich_text = prop.get("title", [])
            return "".join(part.get("plain_text", "") for part in rich_text)
    return "(untitled)"


class NotionDatabase(DatabaseAdapter):
    def __init__(
        self,
        token: str,
        databases: dict[str, str],
        natural_keys: dict[str, str],
        active_database: str | None = None,
    ) -> None:
        self._token = token
        self._databases = databases
        self._natural_keys = natural_keys
        self._active = active_database
        self._data_sources: dict[str, str] = {}

    def _data_source_id(self, db_id: str) -> str:
        """The data source behind a configured database id, looked up once.

        Since API version 2025-09-03 a database is a container of data
        sources, and rows are queried and created against a data source.
        A database with more than one source is refused rather than guessed
        at - it also failed on the old version.
        """
        if db_id in self._data_sources:
            return self._data_sources[db_id]
        database = _request(self._token, "GET", f"/databases/{db_id}")
        sources = database.get("data_sources") or []
        if len(sources) != 1 or not sources[0].get("id"):
            names = [source.get("name", "") for source in sources]
            raise NotionError(
                f"Notion database {db_id} has {len(sources)} data sources {names}; "
                f"the adapter needs exactly one."
            )
        self._data_sources[db_id] = sources[0]["id"]
        return self._data_sources[db_id]

    def _resolve_database(self, properties: dict[str, Any] | None) -> str:
        name = (properties or {}).pop("_database", None) if properties else None
        chosen = name or self._active
        if not chosen:
            raise ValueError(
                "NotionDatabase: no active database set and properties._database not provided"
            )
        if chosen not in self._databases:
            raise KeyError(
                f"NotionDatabase: unknown database name {chosen!r}. "
                f"Configured: {sorted(self._databases)}"
            )
        return self._databases[chosen]

    def query(self, filters: dict[str, Any] | None = None, limit: int = 50) -> list[SearchHit]:
        db_id = self._resolve_database(filters)
        payload: dict[str, Any] = {"page_size": min(limit, 100)}
        if filters:
            and_clauses = [
                {"property": key, "rich_text": {"equals": str(value)}}
                for key, value in filters.items()
            ]
            if and_clauses:
                payload["filter"] = {"and": and_clauses} if len(and_clauses) > 1 else and_clauses[0]
        # On 2026-12-01 each row's `properties` (and so `SearchHit.raw`) holds
        # only the title unless filter_properties is passed.
        data_source_id = self._data_source_id(db_id)
        result = _request(self._token, "POST", f"/data_sources/{data_source_id}/query", payload)
        hits: list[SearchHit] = []
        for row in result.get("results", []):
            row_id = row.get("id", "")
            hits.append(
                SearchHit(
                    id=row_id,
                    title=_extract_page_title(row),
                    snippet="",
                    deeplink=f"https://www.notion.so/{row_id.replace('-', '')}",
                    raw=row,
                )
            )
        return hits

    def upsert_row(self, properties: dict[str, Any]) -> str:
        properties = dict(properties)
        db_id = self._resolve_database(properties)
        friendly_name = next(
            (name for name, uuid in self._databases.items() if uuid == db_id),
            None,
        )
        natural_key = self._natural_keys.get(friendly_name or "")
        if not natural_key or natural_key not in properties:
            return self._create_row(db_id, properties)
        existing = self.query(
            filters={natural_key: properties[natural_key], "_database": friendly_name},
            limit=1,
        )
        if existing:
            for key, value in properties.items():
                self.update_property(existing[0].id, key, value)
            return existing[0].id
        return self._create_row(db_id, properties)

    def _create_row(self, db_id: str, properties: dict[str, Any]) -> str:
        result = _request(
            self._token,
            "POST",
            "/pages",
            {
                "parent": {"type": "data_source_id", "data_source_id": self._data_source_id(db_id)},
                "properties": _properties_to_notion(properties),
            },
        )
        return result.get("id", "")

    def update_property(self, row_id: str, key: str, value: Any) -> None:
        _request(
            self._token,
            "PATCH",
            f"/pages/{row_id}",
            {"properties": _properties_to_notion({key: value})},
        )


def _properties_to_notion(properties: dict[str, Any]) -> dict[str, Any]:
    """Convert flat key/value dict to Notion's property shape.

    V1 strategy: infer property type from value Python type. Strings → rich_text;
    ints/floats → number; bools → checkbox; lists → multi_select. Notion's
    actual schema lookup (which property is `title`, etc.) is deferred — callers
    that need exact schema fidelity can pass already-shaped Notion property dicts
    via the `_raw_properties` key, which is passed through verbatim.
    """
    if "_raw_properties" in properties:
        return properties["_raw_properties"]  # type: ignore[no-any-return]
    out: dict[str, Any] = {}
    for key, value in properties.items():
        if key.startswith("_"):
            continue
        if isinstance(value, bool):
            out[key] = {"checkbox": value}
        elif isinstance(value, (int, float)):
            out[key] = {"number": value}
        elif isinstance(value, list):
            out[key] = {"multi_select": [{"name": str(item)[:100]} for item in value]}
        else:
            out[key] = {"rich_text": [{"type": "text", "text": {"content": str(value)[:2000]}}]}
    return out


class NotionAdapter(SecondBrainAdapter):
    backend = "notion"

    def __init__(
        self,
        token: str,
        notes_root: str,
        databases: dict[str, str] | None = None,
        natural_keys: dict[str, str] | None = None,
        active_database: str | None = None,
    ) -> None:
        self.notes = NotionNotes(token, notes_root)
        self.database = NotionDatabase(
            token=token,
            databases=databases or {},
            natural_keys=natural_keys or {},
            active_database=active_database,
        )
