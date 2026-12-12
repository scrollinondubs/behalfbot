# Second-brain adapters

Per-installer chassis writes prose (briefings, content stubs, daily logs) and structured rows (LP CRMs, deal pipelines, contact records) to a backend the installer chose at install time. The chassis abstracts the backend so plugins don't carry per-installer branches.

> **Source-of-truth issue:** [<v1-reference-install> #512](<v1-reference-install>#512). Design rationale: `project_behalfbot_install_architecture.md` (Sean voice memo 2026-05-02 13:54).

## Two surfaces

A second brain has both prose and structured semantics. We split them into two cooperating adapters rather than collapsing into one shape:

| Surface | Use cases | Backed by |
|---|---|---|
| `notes` | Briefings, content stubs, daily logs, Pacman proposals, free-form prose | Page/block APIs |
| `database` | LP CRM rows, deal pipelines, contacts, tasks, scheduling | Database / property APIs |

Notion implements both natively. SiYuan, Obsidian and Joplin implement `notes` natively and raise `NotImplementedError` on `database`. Faking `database` via structured frontmatter index files in Obsidian is a possible follow-up.

## V1 backends

| Backend | Status | Notes |
|---|---|---|
| `siyuan` | ✅ V1 (notes only; `database` raises `NotImplementedError`) | Sean's primary; HTTP kernel API + SQL search |
| `notion` | ✅ V1 (both surfaces) | V1 installer #1 primary; Notion REST API |
| `obsidian` | ✅ V1 (notes only; `database` raises `NotImplementedError`) | Direct file IO on the vault directory; read-only vaults first-class ([#55](https://github.com/scrollinondubs/behalfbot/issues/55)) |
| `joplin` | ✅ (notes only; `database` raises `NotImplementedError`) | Joplin Data API (port 41184), served by Joplin desktop or the headless terminal client. See [Joplin](#joplin) |

## Configuration

Pick the backend in `chassis.config.yaml`.

### Credential resolution order

**Credentials live in `.env`, not in `chassis.config.yaml`.** Adapter mode and direct mode read the same vars from the same place, so a secret is never duplicated and flipping `mode` cannot strand one of them. `chassis.config.yaml` is committed; a token must never be pasted into it.

| Backend | Env var (source of truth) | YAML override (optional) | Fallback |
|---|---|---|---|
| siyuan | `SIYUAN_TOKEN` | `second_brain.siyuan.token` | none - **empty token raises `ValueError` at startup** |
| siyuan | `SIYUAN_URL` | `second_brain.siyuan.base_url` | `http://127.0.0.1:6806` |
| siyuan | - | `second_brain.siyuan.notebook_id` | `second_brain.databases.notes_root`; empty raises `ValueError` |
| siyuan | `SIYUAN_DEEPLINK_BASE` | `second_brain.siyuan.deeplink_template` | `siyuan://blocks/` - **desktop-app URI, does not open on a phone** (see below) |
| notion | `NOTION_API_TOKEN` | `second_brain.notion.token` | none - **empty token raises `ValueError` at startup** |
| notion | - | `second_brain.notion.notes_root` | `second_brain.databases.notes_root`; empty raises `ValueError` |
| obsidian | - (no credential) | `second_brain.obsidian.vault_path` | none - required |
| joplin | `JOPLIN_TOKEN` | `second_brain.joplin.token` | none - **empty token raises `ValueError` at startup** |
| joplin | `JOPLIN_HOST` + `JOPLIN_PORT` | `second_brain.joplin.base_url` | `http://localhost:41184`; an unhydrated `<JOPLIN_HOST>` counts as unset |
| joplin | - | `second_brain.joplin.notebook` | `second_brain.databases.notes_root` (notebook id or title path); empty or `TBD_at_install` raises `ValueError` |

Resolution is: **YAML key if set, else env var, else the documented default.** A YAML value of `${SIYUAN_TOKEN}` that expands to nothing counts as unset and falls through rather than shadowing the env var.

The SiYuan and Notion adapters refuse to construct with an empty token or an empty write target (`notebook_id` / `notes_root`), and reject an unhydrated `<PLACEHOLDER>` in place of a token. Both used to be silently tolerated, which produced an adapter that answered every call with `Auth failed [session]`. Failing loudly at server startup is deliberate - `mcp_server.main()` resolves the adapter eagerly so a broken config shows up in `claude mcp list` and the server log, not mid-task.

> **Container gotcha:** from inside the chassis container, `127.0.0.1` is the container itself. A SiYuan kernel running on the host is reachable at `http://host.docker.internal:6806`. Set `SIYUAN_URL` accordingly.

### SiYuan deeplinks: the default does not open on a phone

`get_deeplink(doc_id)` returns `deeplink_template + doc_id` - the template is a prefix a block id is appended to verbatim, so it must keep its trailing separator (`/` or `=`).

Resolution is three-level, same shape as the credentials:

1. `second_brain.siyuan.deeplink_template` in `chassis.config.yaml` (explicit per-install override)
2. env `SIYUAN_DEEPLINK_BASE`
3. the chassis default, `siyuan://blocks/`

**The default is a desktop-app URI. It does NOT open on mobile.** `siyuan://blocks/<id>` hands off to the SiYuan desktop application; tapping it on an iPhone does nothing. Any install that wants links a human can actually tap from a phone (briefings, Pacman proposals, anything delivered over Discord or email) must set `SIYUAN_DEEPLINK_BASE` to its SiYuan **web UI** prefix:

```
SIYUAN_DEEPLINK_BASE=https://<your-siyuan-host>:6806/stage/build/desktop/?id=
```

Substitute a hostname that is actually reachable from the phone - public DNS, a Tailnet address, or a reverse proxy. **The chassis ships no hostname**: it is per-install, and in practice it moves (a public host today, a Tailnet address while DNS is broken, back again later). That is exactly why it is a parameter and not a constant. Set it in `.env`, in one place, and nothing in the code or the committed config has to change when it moves.

### SiYuan

Every key below is an optional override. With `SIYUAN_URL` / `SIYUAN_TOKEN` in `.env` and `second_brain.databases.notes_root` set, the block can be omitted entirely.

```yaml
second_brain:
  backend: siyuan
  siyuan:
    base_url: http://127.0.0.1:6806              # default; env SIYUAN_URL wins over this default
    token: ${SIYUAN_TOKEN}                        # default: env SIYUAN_TOKEN
    notebook_id: 20231101120000-abc123            # default: second_brain.databases.notes_root
    deeplink_template: siyuan://blocks/           # default; point at a reverse proxy
                                                  # (https://siyuan.example.com/?id=) for
                                                  # phone-clickable links
```

### Notion

```yaml
second_brain:
  backend: notion
  notion:
    token: ${NOTION_API_TOKEN}
    notes_root: 1234abcd-5678-90ef-1234-567890abcdef   # parent page for create_doc
    databases:
      lp_crm: aaaa1111-bbbb-2222-cccc-333333333333
      startup_pipeline: bbbb2222-cccc-3333-dddd-444444444444
    natural_keys:                                       # uniqueness key per DB
      lp_crm: email
      startup_pipeline: deal_name
    active_database: lp_crm                             # default for upsert/query
```

**Writes use Notion's native markdown API** (API version `2026-12-01`, Notion-flavored Markdown `v2`). `create_doc` sends the body as `markdown` on `POST /pages`; `append_to_doc` sends `insert_content` at `position: end` on `PATCH /pages/{id}/markdown`. Notion parses the markdown, so headings, bullets, numbered lists, to-dos and bold/italic land as real blocks and annotations (behalfbot#373). Consequences:

- **Blank lines separate blocks.** The body is CommonMark: two lines joined by a single newline are one paragraph. Put a blank line between lines that should be separate blocks.
- **A leading `# <title>` is dropped.** Notion shows the page title above the body, and swallows a leading H1 on create, so a body whose first line is an H1 matching the title has that line removed before sending. Any other body is sent untouched.
- **One request per write, no chunking.** The old 100-children-per-request ceiling belonged to the blocks API. A markdown create is capped at 5,000 blocks; past that Notion returns a `validation_error`.
- **Capabilities.** `append_to_doc` needs the integration's "Update content" capability, where the blocks append needed only "Insert content". Without it Notion answers `restricted_resource`.
- **Unknown tags.** Notion-flavored Markdown treats `<tag>`s as Notion XML; HTML it does not know is saved as literal text.

Reads still walk the block tree (`GET /blocks/{id}/children`), because `read_doc_source` and the map loader need block-level page ids.

**Databases resolve to their data source.** Since API version `2025-09-03`, rows belong to a database's data source. `databases:` config still holds database ids; the adapter looks up each one's data source once (`GET /databases/{id}`), then queries `POST /data_sources/{id}/query` and creates rows with a `data_source_id` parent. A database with more than one data source raises `NotionError`. On `2026-12-01` query and search results carry only the title property, so `SearchHit.raw["properties"]` holds just the title.

**429s are retried, bounded.** Notion allows ~3 requests/second per integration, and `list_recent` scans will trip that. `_request` retries HTTP 429 up to 5 times, honouring the `Retry-After` header (seconds or HTTP-date, capped at 30s per sleep; linear backoff fallback when absent), then gives up with an error naming the attempt count. Retrying a 429 is safe even for writes - Notion's limiter rejects the request before executing it, so a rate-limited append never half-landed. Network errors and 5xx are deliberately NOT retried: there the write may have been applied before the failure surfaced, and a blind retry double-writes.

### Obsidian

```yaml
second_brain:
  backend: obsidian
  obsidian:
    vault_path: /home/hugues/second-brain   # absolute path to the vault root
    vault_name: second-brain                 # for obsidian:// deeplinks; defaults to the directory name
    read_only: true                          # pull-only vault clone (e.g. read-only deploy key)
    frontmatter: false                       # emit YAML frontmatter (created, tags) on create_doc
    frontmatter_tags: jax, briefing          # tags for emitted frontmatter (YAML list under PyYAML,
                                             # comma-separated string under the fallback parser)
    daily_notes_dir: Journal/Daily           # where YYYY-MM-DD.md daily notes live; unset = vault root
```

Doc ids are vault-relative paths (`Briefings/2026-07-09.md`; the `.md` suffix is optional on input). `create_doc` treats `parent` as a vault-relative directory and empty `parent` as the vault root. No Obsidian process or plugin is required - the adapter reads and writes the vault files directly.

Read-only vaults are first-class: with `read_only: true`, or when the filesystem itself denies writes (pull-only git clone through a read-only deploy key), `create_doc` / `append_to_doc` raise `ObsidianReadOnlyError` naming the cause. Config states intent, the filesystem states truth - a write is refused if either side blocks it, and the error says which. Writes that do proceed are atomic (temp file + rename), doc ids that resolve outside the vault root are rejected, and `create_doc` refuses to overwrite an existing note.

**Frontmatter** is opt-in and conservative. With `frontmatter: true`, `create_doc` prepends a YAML fence carrying `created` (local-time ISO-8601) and the configured `frontmatter_tags` - but ONLY when the body does not already start with a `---` fence, so a caller- or template-supplied fence always wins and is never double-wrapped. Appends never touch frontmatter, and the adapter never rewrites existing notes - Templater syntax and Dataview blocks in a real vault pass through untouched. On the read side, `search` and `list_recent` build their SNIPPETS from the frontmatter-stripped body (no more YAML noise at the top of every hit), while matching still runs against the full text so a query that hits only a tag still finds the note (scored 0.5, below a body match). `read_doc` always returns the raw file verbatim. Stripping only happens when the note starts with a `---` line and a closing `---`/`...` line exists (Obsidian's own definition); an unterminated fence is returned unchanged rather than guessed at.

**Daily notes** follow the Daily Notes plugin's default `YYYY-MM-DD.md` convention. `second_brain.obsidian.daily_notes_dir` names the folder the plugin is configured to use (unset = vault root). Two helpers on `ObsidianNotes`:

- `daily_note_id(day=None)` - the doc id for a given date (default today, local time), e.g. `Journal/Daily/2026-07-21.md`.
- `append_to_daily_note(content, day=None)` - append to the daily note, creating it first (with frontmatter, when enabled) if it does not exist yet. Returns the doc id. This is the call briefing and daily-log writers should use - they cannot know whether today's note exists.

Custom plugin date formats (anything other than `YYYY-MM-DD`) are not supported - that is a Phase 2 config key if an install needs it.

`${VAR}` references resolve against `os.environ` at import time; chassis bootstrap loads `.env` before any plugin imports the adapter.

### Joplin

```yaml
second_brain:
  backend: joplin
  mode: adapter                     # see "Which mode" below
  databases:
    notes_root: "Second Brain"      # root notebook: id, or title path created on first write
```

`.env` carries `JOPLIN_TOKEN`, `JOPLIN_HOST` and `JOPLIN_PORT`, the names the native `joplin-mcp` server reads, so both modes share one source.

**Where the API comes from.** Joplin has no cloud API. The adapter talks to the Joplin Data API, which is served on the install host by one of:

- **Joplin desktop** with Tools > Options > Web Clipper > "Enable Web Clipper Service" on. The token is on the same screen under "Advanced options". The app must stay open, which on a Mac means a logged-in GUI session.
- **The Joplin terminal client** (npm `joplin`), headless: `joplin --profile ~/.joplin-api server start`, token from `joplin --profile ~/.joplin-api config api.token`. Joplin calls this "an experimental feature" and wants a profile no other client opens at the same time. Point that profile's sync target at the installer's Joplin Server / Joplin Cloud / Dropbox and it becomes a headless replica of their notes.

Joplin Server and Joplin Cloud are sync targets only. They do not serve the Data API, so the chassis cannot use them directly.

Both servers bind `127.0.0.1`. From inside the chassis container set `JOPLIN_HOST=host.docker.internal`. Verified on Colima (macOS), which forwards that name to the host loopback. Docker Desktop and Linux Docker are untested. Linux Docker usually cannot reach a loopback-only host port; there, run the terminal client inside the container or put a relay in front of it. The SessionStart map hook runs on the host, so `second-brain-map.py` retries `127.0.0.1` and `host.docker.internal` on the configured port, the same fallback SiYuan gets.

**Data model.** A note is a doc; its id is 32 lowercase hex chars. A notebook is a container, not a doc: notes cannot hold notes. PARA maps onto notebooks (`Projects`, `Areas`, `Resources`, `Archive`). `parent` in `create_doc` / `list_children` is a notebook id or a `/`-separated title path from the top of the notebook tree (`Projects/Client X`), and `""` is the root notebook. `create_doc` creates missing notebooks on the path and refuses a duplicate note title in the target notebook. Two sibling notebooks with the same title make a path ambiguous, and the adapter refuses rather than guessing. Tags have no slot in the `NotesAdapter` contract and are left alone.

**Search is client-side.** Joplin's `/search` endpoint reads a full-text index the desktop app builds asynchronously, so a note written a moment ago is not findable yet. Under the terminal client's `server start` the index never got built at all: a title that existed returned zero hits for two minutes. The seeder's idempotency check searches for a sentinel it may have just written, so `search` scans notes over the API instead, as a case-insensitive substring match on title and body ranked like Obsidian's (title 2, body 1, newest first within a score). Every call reads all notes, capped at 20000, which is fine over loopback for a personal notebook.

**Links.** `link_blocks(from, to)` appends Joplin's own note link `[title](:/<id>)`, the form the app inserts. The map drift check matches on the same form. There are no block-level ids, so links point at notes.

**Deeplinks** are `joplin://x-callback-url/openNote?id=<id>`. They open Joplin desktop and do nothing on a phone. Override with `second_brain.joplin.deeplink_template`.

**Token in the URL.** The Data API only accepts the token as a `token=` query parameter. Adapter and smoke-check error messages are built from the request path, never the URL, and any echo of the token in a response body is scrubbed.

**Which mode.** Direct mode registers `joplin-mcp` (PyPI, `alondmnt/joplin-mcp`, pinned to 0.10.0, run through `uvx`): 19 tools by default including tags, with deletes off. Its `find_notes` goes through Joplin's own search, so on the headless terminal client it returns nothing. Use adapter mode there. On desktop, direct mode works, with the index-lag caveat. This is not the server in the Joplin forum announcement (`jakubfrieb/mcp-joplin`), which is install-from-clone only, and the `joplin-mcp-server` name on npm and PyPI belongs to two other, unrelated authors.

## Usage

```python
from chassis.second_brain import get_adapter

sb = get_adapter()                       # reads chassis.config.yaml
print(sb.backend)                         # 'notion'

# Notes — free-form prose
doc_id = sb.notes.create_doc(
    parent="<parent-id-or-empty-for-default>",
    title="2026-05-07 morning briefing",
    body="# Daily roundup\n\nThree items today:\n- ..."
)
sb.notes.append_to_doc(doc_id, "\n\n**Update 18:00:** ...")
print(sb.notes.get_deeplink(doc_id))      # iPhone-clickable URL

# Database — structured rows (Notion only in V1)
hit = sb.database.upsert_row({
    "_database": "lp_crm",
    "email": "alice@fund.com",
    "name": "Alice Investor",
    "stage": "warm",
})
sb.database.update_property(hit, "last_outreach_at", "2026-05-07")

# Search
hits = sb.notes.search("morning briefing", limit=5)
for h in hits:
    print(h.title, h.deeplink)

# Direct children of a container - first level only, title order
for child in sb.notes.list_children(parent="1 Projects", limit=200):
    print(child.title, child.id)

# Recent activity - docs created/modified in a time window, newest first
from datetime import datetime, timedelta
hits = sb.notes.list_recent(
    since=datetime.now() - timedelta(days=1),
    until=datetime.now(),
    min_content_len=200,
    limit=50,
)
```

## `list_recent` per-backend divergences

All three backends implement `list_recent(since, until, min_content_len, limit)` - docs created or modified in `[since, until)`, newest first. The implementations are honest but the underlying signals are NOT equivalent. Naive datetimes are interpreted as local time.

| | Timestamp source | Granularity | `min_content_len` measure | Caveats |
|---|---|---|---|---|
| SiYuan | `blocks.updated` (kernel-local clock) | second | `SUM(LENGTH(content))` over the doc's child blocks via correlated subquery - the doc row's own `content` column holds only the TITLE (verified against a live kernel: max 81 chars over 283 docs), so it cannot be used for length filtering | cleanest of the three; block timestamps reflect actual edits |
| Obsidian | filesystem mtime of `*.md` | filesystem-dependent | file size in bytes (frontmatter and markdown syntax count toward it; multi-byte characters count per byte) | NOISIEST: a git pull, iCloud resync, or any sync tool that rewrites files produces false "activity". Treat hits as candidates, not facts |
| Notion | `last_edited_time` via `/search`, descending scan with client-side windowing (the endpoint has no timestamp filter) | MINUTE - Notion truncates seconds, so edits at a window boundary can fall on either side | reconstructed-markdown length of the first 100 blocks; costs one extra API call per candidate page, so leave at 0 unless needed | only pages shared with the integration are visible; scan is capped at 500 pages per call |
| Joplin | `user_updated_time` via `GET /notes` sorted newest first, stopping once past the window | millisecond | markdown body length in characters (title excluded) | `user_updated_time` is the edit time Joplin shows and does not move on sync, unlike `updated_time`. Trashed notes are excluded. `raw` carries `hpath` as `/Notebook/Sub/Title` |

### SiYuan's SQL index is eventually consistent

`search()` and `list_recent()` read SiYuan's SQL index (`SELECT ... FROM blocks`), which the kernel populates **asynchronously** after a write commits.

Verified against a live kernel: immediately after `appendBlock` returned success, the new block was absent from the `blocks` table for several seconds, then appeared once the kernel flushed its transaction.

This is **not a write failure** - the write persists correctly and `read_doc` on the returned id reflects it right away. Only the index lags. The consequence:

> A caller that writes with `create_doc` / `append_to_doc` and then immediately reads back via `search()` or `list_recent()` will NOT see the doc it just wrote.

Callers that write-then-read-back must tolerate the lag: keep the id `create_doc` returned rather than searching for the doc by title, or poll. Obsidian (direct filesystem IO) and Notion (API-backed) have no equivalent lag - a write is visible to the next read. This divergence is SiYuan-only, and it is the one place where the adapters' shared interface hides genuinely different semantics.

### SiYuan `search()`: LIKE wildcards pass through, and cannot be escaped

`SiYuanNotes.search(query)` interpolates `query` into a SQL `LIKE '%...%'` pattern. **`%` and `_` in a query stay live as LIKE wildcards.** A search for `50%` also matches `50 percent`; `a_b` also matches `axb`.

This is a known tradeoff, not an oversight. **SiYuan's `/api/query/sql` does not accept an `ESCAPE` clause**, so the wildcards cannot be neutralized. Measured against a live kernel:

| Statement | Result |
|---|---|
| `... content LIKE '%Vibecode%'` | `code 0`, 397 rows |
| `... content LIKE '%Vibecode%' ESCAPE '\'` | `code 0`, `data: null` - **zero rows** |
| same with `ESCAPE '!'` or `ESCAPE '#'` | `code 0`, `data: null` - **zero rows** |

Any escape character makes the kernel refuse the query. An earlier revision of the adapter added `ESCAPE '\'` to tame the wildcards and thereby broke `search()` outright: every query returned no hits, against a kernel holding hundreds of matches. Do not re-add it.

Wildcard pass-through is safe. The single-quote doubling in `_escape()` is the injection defense - a query can never break out of the string literal it sits in - and results are `LIMIT`-capped. The only cost is that a query containing a wildcard matches more broadly than the caller may have intended.

### SiYuan `data: null` means the query was REFUSED, not "no matches"

Related, and the reason the above was silent for so long. SiYuan answers a SQL statement it will not run with a **success-shaped null**:

```json
{"code": 0, "msg": "", "data": null}
```

A genuinely empty result set comes back as `[]`. The adapter's `_query_sql()` therefore raises `SiYuanError` (naming the offending statement) on a null payload rather than coercing it to an empty list. Treating null as "no rows" is what turned a rejected query into a plausible-looking "nothing found". Only the `/api/query/sql` path is hardened this way - other endpoints (`appendBlock`) return null legitimately.

## `list_children` per-backend divergences

`list_children(parent, limit=200)` returns the docs sitting DIRECTLY under `parent`, never the recursive subtree, ordered ascending by title (code-point order, case-sensitive, so `Zebra` sorts before `apple`) with `limit` applied after ordering. It exists because `list_recent` is time-filtered and cannot answer "what is in this container", which is what a drift check between an agent-maintained `_MAP` doc and the real shape of the second brain needs - see [#208](https://github.com/scrollinondubs/behalfbot/issues/208).

Empty and missing are kept distinct on every backend: a parent that exists and holds no child docs returns `[]`, a parent that does not exist raises. Returning `[]` for a typo would tell a drift check "the container is empty" when the truth is "the container is not there".

| | Enumeration source | Parent forms | Caveats |
|---|---|---|---|
| SiYuan | one SQL query over `blocks` where `type='d'`, `hpath LIKE '<parent>/%'` and `NOT LIKE '<parent>/%/%'` | hpath (`/1 Projects`), doc block id, or `""`/`"/"` for the notebook root | Scoped to ONE notebook (`box`), unlike `search`/`list_recent`, which are whole-brain - hpath is only unique within a notebook, and the notebook chosen is the one the parent itself lives in. The prefix is re-checked in Python because sqlite's LIKE is ASCII case-insensitive and `_`/`%` in the parent path are live wildcards that SiYuan will not let us escape (a doc named `_MAP` is the motivating case). SQL scan capped at 2000 rows. Subject to the same eventually-consistent index lag documented above |
| Obsidian | `iterdir()` on one directory, `*.md` only | vault-relative directory (`1 Projects`, `1 Projects/`), `""` for the vault root | Subdirectories are NOT returned - a folder has no id that `read_doc` or `get_deeplink` would accept, so a recursive walk drives itself from its own directory listing on this backend. Non-note files (PDFs, `.canvas`) are skipped. A `read_only: true` vault lists normally; this is a read |
| Joplin | paginated `GET /folders/{id}/notes` | notebook id, title path (`Projects`, `/Projects/Client X`), or `""` for the root notebook | Sub-notebooks are NOT returned, for the same reason Obsidian skips folders: a notebook has no id `read_doc` accepts. Trashed notes are excluded |
| Notion | paginated `GET /blocks/{id}/children`, keeping `child_page` blocks | page id, or `""` for the configured `notes_root` | `child_database` children are skipped - a database belongs to the `DatabaseAdapter` surface and `read_doc` cannot render one. Notion's document order is DISCARDED in favour of title order; the source block is preserved under `raw`. A 404 is ambiguous: Notion returns it both for "no such page" and for "page not shared with the integration". Pagination capped at 1000 blocks, and all children are fetched before sorting |

## `second_brain.mode` and the `secondbrain` MCP server

`chassis.config.yaml` carries a `mode` key next to `backend`:

```yaml
second_brain:
  backend: siyuan     # siyuan | notion | obsidian | joplin
  mode: direct        # direct | adapter (direct is the default, and what a missing key means)
```

- **`direct`** (default): today's behavior. The backend's own MCP server (`siyuan` / `notion`) is registered in `.mcp.json`; chassis scripts talk to the backend natively. Installs whose config predates the key see zero change.
- **`adapter`**: the chassis-owned `secondbrain` MCP server (`chassis/second_brain/mcp_server.py`) is registered INSTEAD, exposing one fixed tool namespace over `get_adapter()`: `create_doc`, `append_to_doc`, `read_doc`, `search`, `list_recent`, `get_deeplink`. The native backend server is deliberately NOT registered - tool availability is the guardrail that keeps prompts backend-neutral. One server over N adapter classes, not one server per backend: MCP tool names are namespaced by server name, so per-backend servers would mean per-backend prompt text, which defeats the abstraction.

Registration is driven by `_enable_when` predicates in `chassis/.mcp.json.template`, evaluated by `chassis/scripts/hydrate-mcp-json.py` (which supports `==`, `!=`, and `&&`; a missing `mode` key satisfies `mode != 'adapter'`, keeping legacy configs on the direct path).

Backend support per mode:

| backend | direct | adapter |
|---|---|---|
| siyuan | `siyuan` MCP server (`siyuan-mcp@1.0.4`) | `secondbrain` |
| notion | `notion` MCP server (`@suekou/mcp-notion-server`) | `secondbrain` |
| joplin | `joplin` MCP server (`joplin-mcp==0.10.0` via `uvx`); its `find_notes` returns nothing on the headless terminal client | `secondbrain` |
| obsidian | NO second-brain MCP surface - no suitable native server exists (community options require the Obsidian desktop app + Local REST API plugin, which headless container installs do not run) | `secondbrain` |

Obsidian installs are therefore adapter-mode-only if they want a second-brain MCP surface at all.

## Contract

The `NotesAdapter` and `DatabaseAdapter` Protocols live in `chassis/second_brain/base.py`. Implementations MUST:

- Raise the appropriate adapter-error subclass (e.g. `SiYuanError`, `NotionError`) on backend failures, not bare `Exception`.
- Return real ids / urls — never empty strings on success.
- Treat empty `parent` in `create_doc` as a signal to use the configured default (`notes_root` for Notion, hpath="/" for SiYuan).
- Survive content over the backend's hard limits rather than failing where the backend allows it. Truncation is a last resort reserved for pathological input.

The `SearchHit` dataclass is the canonical return shape for both `notes.search` and `database.query`. Adapters MAY put backend-specific extras under `raw` for callers that need them.

## V1 caveats

- **No simultaneous writes.** One backend per install. Migration tools (e.g. SiYuan→Notion bulk migration for an installer who switches) are V2.
- **Notion `read_doc` returns the first 100 blocks only.** Pages can exceed 100 blocks, but `read_doc` still fetches a single unpaginated children page. Paginated + recursive read is Phase 2; until then a long briefing reads back truncated.
- **Notion `read_doc` is plain text.** Writes keep markdown formatting, but `read_doc` rebuilds markdown from block plain text: headings and list markers come back, bold/italic and links do not.
- **Notion `database.query` filters are `equals`-only on rich_text properties.** Numeric/date filters land in the follow-up; the natural-key upsert flow only needs equality.
- **Notion property type inference is heuristic.** For exact schema fidelity, callers can pass already-shaped Notion property dicts under the `_raw_properties` key (passes through verbatim).

## Migration to V2

Obsidian landed in V1 via [#55](https://github.com/scrollinondubs/behalfbot/issues/55) (`chassis/second_brain/obsidian.py`, direct file IO, `obsidian` branch in `factory.get_adapter`). Still V2:

1. Multi-backend writes / migration tooling - likely `chassis/scripts/sb-migrate.py` running source→destination via the adapter interfaces.
2. Obsidian `database` surface faked via structured frontmatter index files, if an installer needs it.
3. Obsidian Local REST API plugin integration (live-app features like block-level linking), if direct file IO proves insufficient.

Until then, the adapters above cover the installer set (SiYuan / Notion / Obsidian / Joplin).
