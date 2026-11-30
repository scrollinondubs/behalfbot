# FounderOS tenant-scoped ledger API (contract)

Status: **contract, v1.** The executor side is built and tested against a mock
(behalfbot#215). The VCL side is built in
[vibecodelisboa#508](https://github.com/scrollinondubs/vibecodelisboa/issues/508),
on top of the Turso ledger adapter from
[vibecodelisboa#506](https://github.com/scrollinondubs/vibecodelisboa/issues/506).

The reference mock that the executor tests run against is
`founder-os/test/mock-vcl.mjs`. It implements every rule below and is the
quickest way to see the contract as code.

## Why this API exists

A FounderOS coach session runs a founder-os skill on the Cloudflare executor.
The session needs to read and write one founder's ledger. It must never be able
to read or write another founder's rows, even if the skill, the founder's own
input, or a prompt injection inside that input asks it to.

So the executor holds no database credential at all. It holds one short-lived
**session token** that VCL minted for one `founder_id`, and it reaches the
ledger only through the HTTP endpoints below. VCL derives the tenant from the
token on every request. Nothing the executor sends can name a different tenant.

## Session lifecycle

```
student clicks "start coach session" in the VCL dashboard
  VCL: resolve founder_id from the student's login session
  VCL: mint session token T  -> { founder_id, session_id, expires_at }
  VCL -> Worker  POST /founder-os/sessions          (Bearer FOUNDER_OS_TRIGGER_TOKEN)
        { founder_id, stage, skill, message?, artifact_refs?, focus?, session_token: T }
    Worker -> FounderOSContainer instance named by founder_id
      shim -> VCL  GET  /me                         (Bearer T)  must equal founder_id
      shim -> VCL  GET  /content/skill              (Bearer T)  the session's skill
      shim -> VCL  GET  /founder, /stage-progress, ... (context prefetch)
      shim <- 202 to the Worker, then runs claude in the background
      shim -> VCL  GET  /content/stage?stage=N      (Bearer T)  the stage's cards and gate
      shim -> VCL  GET  /safari/corpus              (Bearer T)  only with focus; 404 = skip
      shim -> VCL  POST /artifacts, /pains, ...     (writes the skill asked for)
      shim -> VCL  POST /session/result             (reply + write outcomes)
  VCL: revoke T (or let it expire)
```

`focus` is optional: `{ "type": "thread" | "ebomb", "id": "..." }`, the item
the student has open in the Safari Hub's Ask Jax panel. `id` is a string of at
most 128 chars. Any other shape is `400 bad_request`. See "Safari corpus" below
for what the executor does with it.

The Worker answers 400, 403, 404, 409 or 503 synchronously when the session
cannot start (bad input, token/founder mismatch, stage mismatch, unknown skill,
VCL unable to serve the skill). Once it answers 202, the outcome arrives only through
`POST /session/result`.

## Base URL and auth

- Base: `https://vibecodelisboa.com/api/founder-os/v1/ledger` (the executor
  reads it from the `FOUNDER_OS_VCL_API_BASE` Worker var). Every path below is
  relative to it.
- Every request carries `Authorization: Bearer <session token>`.
- `Content-Type: application/json` on every request with a body.

## The session token

| Property | Rule |
|---|---|
| Minted by | VCL, when the dashboard starts a session. Never by the executor. |
| Bound to | exactly one `founder_id` and one `session_id` |
| Lifetime | 15 minutes from mint. The executor's own session cap is 10 minutes, so a live session never outlives its token. Autopilot sessions run longer and need 75 minutes or more (see "Autopilot sessions"). |
| Format | opaque to the executor. A random 32-byte value stored hashed in VCL, or a signed token, is VCL's call. The executor never parses it. |
| Revocation | VCL may revoke it after `POST /session/result`, and should. |
| Scope | only the endpoints in this document. It is not a student login session and must not work on any other VCL route. |

## Tenant rules (the part the tests prove)

1. **No `founder_id` in any request.** Not in a path, not in a query string, not
   in a body, at any depth. The tenant is the token's `founder_id`, full stop.
   A request body containing a `founder_id` key anywhere is rejected with
   `400 founder_id_not_accepted`, even when the value matches the token. The
   executor client also refuses to send one, so this is enforced on both sides.
2. **Another tenant's row is a row that does not exist.** A lookup, audit target
   or evidence ref naming a row owned by a different founder answers exactly
   what a nonexistent id answers: `404 not_found`. The response must not say
   whether the row exists elsewhere. This matches the convention of the
   founder ledger interface VCL implements.
3. **Rows come back with their `founder_id`**, as the interface returns them.
   The executor checks every returned row against the token's founder and
   aborts the session (`tenant_mismatch`) if one ever differs. That is a
   tripwire for a VCL bug, not a substitute for rule 2.
4. **Cross-tenant and destructive calls are not on this surface at all.**
   `export_corrected_labels`, `delete_founder`, `create_founder`,
   `update_founder_context`, and the Laya label calls (`add_label`,
   `correct_label`, `list_labels`) have no endpoint here. They belong to the
   dashboard, instructor and Laya job paths, which authenticate differently.
5. **Gate rules are VCL's to enforce**, through the same checks as the ledger
   interface (evidence refs owned by this founder, stage 3+ pass needs Sean's
   sign-off, fail needs `routes_to_stage`). A session token can never assert
   Sean's sign-off: VCL rejects `sean_signoff: true` or
   `decided_by: "claude+sean"` from a session token with `403 signoff_not_allowed`.

## Errors

Every error is JSON: `{ "error": "<code>", "message": "<human text>" }`.

| Status | Codes | Meaning |
|---|---|---|
| 400 | `bad_request`, `founder_id_not_accepted` | malformed body or query, or a `founder_id` was sent |
| 401 | `unauthorized` | missing or unknown token |
| 403 | `token_expired`, `token_revoked`, `signoff_not_allowed` | the token cannot do this |
| 404 | `not_found` | no such row for this token's founder (including rows that belong to someone else) |
| 422 | `ledger_error` | the ledger rejected the call (`LedgerError` in the interface: bad stage, bad evidence, a gate rule) |
| 5xx | any | VCL fault. The executor records it and does not retry writes. |

## Endpoints

Each maps to one method of the founder ledger interface (in VCL). Request and response
fields use the interface's snake_case names and row shapes: ids are UUID
strings, timestamps ISO-8601 UTC, JSON columns decoded, 0/1 columns booleans.

### Identity

| Method and path | Interface | Response |
|---|---|---|
| `GET /me` | none | `{ founder_id, session_id, expires_at }` for this token |

The executor calls `/me` before anything else and refuses the session with
`403 token_founder_mismatch` unless `founder_id` equals the one in the session
request.

### Founder and stage progress

| Method and path | Interface | Body / query | Response |
|---|---|---|---|
| `GET /founder` | `get_founder` | none | founder row |
| `GET /stage-progress` | `list_stage_progress` | none | `{ rows: [...] }` |
| `POST /stage-progress/{stage}/gate-pending` | `mark_gate_pending` | none | stage_progress row |

### Artifacts

| Method and path | Interface | Body / query | Response |
|---|---|---|---|
| `GET /artifacts` | `list_artifacts` | `?stage=&kind=` (both optional) | `{ rows: [...] }` |
| `GET /artifacts/{id}` | `get_artifact` | none | artifact row or 404 |
| `POST /artifacts` | `add_artifact` | `{ stage, kind, body, title?, meta? }` | 201, artifact row |

### Pains and interviews

| Method and path | Interface | Body / query | Response |
|---|---|---|---|
| `GET /pains` | `list_pains` | `?job=` (optional) | `{ rows: [...] }` |
| `POST /pains` | `add_pain` | `{ quote, source_url?, watering_hole?, segment?, job?, tags? }` | 201, pain row |
| `GET /interviews` | `list_interviews` | none | `{ rows: [...] }` |
| `POST /interviews` | `add_interview` | `{ interviewee, notes, conducted_on?, segment?, commitment?, earlyvangelist? }` | 201, interview row |

### Audits

| Method and path | Interface | Body / query | Response |
|---|---|---|---|
| `GET /audits` | `list_audits` | `?target_table=&target_id=` (optional) | `{ rows: [...] }` |
| `POST /audits` | `add_audit` | `{ target_table, target_id, auditor, check_name, verdict, findings? }` | 201, audit row. 404 if `target_id` is not this founder's row in `target_table`. |

### PR/FAQ

| Method and path | Interface | Body / query | Response |
|---|---|---|---|
| `GET /prfaq` | `list_prfaq_versions` | none | `{ rows: [...] }` |
| `GET /prfaq/latest` | `latest_prfaq` | none | row, or `null` with 200 when there is none |
| `POST /prfaq` | `add_prfaq_version` | `{ stage, body, assumptions? }` | 201, prfaq row |

### Gate decisions

| Method and path | Interface | Body / query | Response |
|---|---|---|---|
| `GET /gate-decisions` | `list_gate_decisions` | `?stage=` (optional) | `{ rows: [...] }` |
| `POST /gate-decisions` | `record_gate_decision` | `{ stage, gate_id, decision, decided_by, evidence, rationale, sean_signoff?, routes_to_stage? }` | 201, decision row. 404 if any evidence ref is not this founder's row. |

### Session content

VCL is the only copy of FounderOS skills and cards. The executor image holds
none, so every session reads both from these routes.

| Method and path | Body / query | Response |
|---|---|---|
| `GET /content/skill` | none | `{ base_sha, name, text }` |
| `GET /content/stage` | `?stage=` (required) | `{ base_sha, files: [{ path, text }] }` |

Neither is a ledger row. `base_sha` identifies the content version VCL holds.

`/content/skill` answers the skill VCL minted the token for, whole `SKILL.md`
with its frontmatter. It takes no name from the request, so a token can only
ever read its own session's skill. A session whose skill VCL does not have is
`404 not_found`. The executor fetches it in the preflight, before the
founder context, with a 5 second timeout, and refuses the session with:

- `404 skill_not_found` on a 404, or when the text is not a well-formed skill
  of a known type whose frontmatter `name` is the requested skill
- `409 skill_mismatch` when `name` is not the skill in the session request
- a 5xx on any other error or the timeout

`/content/stage` answers the card files and gate file of one stage on the
session venture's track, whole files (frontmatter and Coach checks included)
with the admin's edits from VCL applied. Paths by track:

- Basic and Post-revenue: `basic/stage-N/<card>.md` and
  `basic/gates/stage-N-<slug>.md`
- Advanced: `core/stage-N/<card>.md` and `gates/stage-N-<slug>.md`

A missing or out-of-track stage is `400 bad_request`.

The executor fetches it after the 202, with a 5 second timeout, and writes the
files into the session workdir: Basic at the same paths, Advanced as
`cards/<card>.md` and `gate-stage-N-<slug>.md`. It uses them only if every file
is safe: a path in that stage's card dir or its gate file for the skill's
track, `.md`, at most 64 KB, at most 32 files, at least one card. Otherwise,
or on any error or the timeout, the session fails with `content_unavailable`
before claude runs: there is no copy to fall back to. Each session logs one
`founder_os_materials` line with the file count or the reason.

### Safari corpus

| Method and path | Body / query | Response |
|---|---|---|
| `GET /safari/corpus` | none | `{ watering_holes, threads, ebombs, truncated }` |

Not a ledger row. The founder's whole Sales Safari work, founder-scoped by the
token like every other route:

```json
{
  "watering_holes": [{ "id": "", "url": "", "title": "", "status": "" }],
  "threads": [{ "id": "", "title": "", "url": "", "watering_hole_id": "", "text": "", "notes": [{ "id": "", "kind": "", "quote": "", "body": "", "tags": [] }] }],
  "ebombs": [{ "id": "", "title": "", "status": "", "draft_markdown": "", "sources": [{ "note_id": "", "quote": "" }] }],
  "truncated": false
}
```

VCL owns the exact field contents. The executor ignores extra fields and
tolerates missing optional ones. VCL caps the payload at about 4 MB and sets
`truncated: true` when it had to cut, dropping the oldest threads' `text`
first. Any row that carries a `founder_id` must carry the token's, or the
executor aborts the session (`tenant_mismatch`), the same tripwire as rule 3.

The executor fetches it only for a session request with a `focus` (the Safari
Hub's Ask Jax panels always send one), after the preflight, with a 15 second
timeout. Lesson sessions without a `focus` never call this route. It writes the
corpus into the session workdir:

- `safari/index.md`: one line per watering hole, thread and ebomb (id, title,
  counts, file), plus a note when `truncated` is set
- `safari/threads/<id>.md`: title, url, watering hole, text, notes with their ids
- `safari/ebombs/<id>.md`: title, status, draft, sources

File names are the id with anything outside `[A-Za-z0-9_-]` turned into `_`,
cut at 128 chars; the real id stays in the file. An item with no id, or whose
name is already taken, gets no file. Every path goes through the same
inside-the-workdir guard as the stage files. When the corpus was written, the
system prompt tells the model to read `safari/index.md` and use Grep and Read
to find what the student names by id or keyword.

That focus item's file goes inline in the
user prompt under `# OPEN ITEM`, cut at 128 KB with a pointer to the
file. The user prompt reaches claude on stdin, not as an argument, so Linux's
128 KB cap on one argv element does not apply. If the
item is not in the corpus, or the corpus was skipped, the prompt says it could
not be loaded.

A `404` (a VCL without the route), any other error, a timeout or a payload of
the wrong shape skips all of this. The session runs as it did before the
route existed. Each session logs one `founder_os_safari` line with the counts
or the skip reason.

### Autopilot sessions: tracking setup and post reach

Used only by the two Autopilot skills, `setup-tracking` and
`read-substack-stats` (README "Autopilot sessions"). Same token, same tenant
rules: the venture is the one the token's session was minted for, and no
request names it.

| Method and path | Body | Effect |
|---|---|---|
| `POST /tracking-setup/status` | `{ status: 'pairing' \| 'running' \| 'human_step' \| 'done' \| 'failed', pair_code?, step?, message? }` | Updates the venture's `fos_tracking_setups` row; the UI polls it |
| `POST /tracking-setup/secret` | `{ item: 'amplitude_api_key' \| 'amplitude_secret_key', value }` | Held encrypted until both arrive. Then it runs the existing Amplitude connect path (region detect + event-list proof) and stores it in `fos_funnel_connections`. It never echoes the value back. |
| `POST /tracking-setup/result` | `{ gtm_container_id?, amplitude_region?, events?: { engaged: string[], actions: string[], purchase: string[] }, notes? }` | Saves the GTM id on the venture and the event mapping in `FunnelEvents` |
| `POST /funnel/posts/reach-email` | `{ rows: [{ campaign, opens }] }` | Sets `reach_email` on `fos_funnel_posts` (a typed value still wins) |
| `POST /funnel/posts/history` | `{ rows: [{ campaign, title, published_at?, views?, opens?, sent?, clicks? }] }` | The blog's own numbers for its past posts: sets `substack_views`, `substack_opens`, `substack_sent`, `substack_clicks` and `history_source = 'substack'` on `fos_funnel_posts`. Idempotent by `(project_id, campaign)`; a post with no FounderOS row gets one |

Any 2xx is success. The executor reads one field from one response:
`POST /tracking-setup/secret` answers `{ "connected": true }` once both keys
are held and the Amplitude connect proof passed with them, and
`{ "connected": false }` (or no field) otherwise. Until it has seen
`connected: true` on the latest secret post, the executor will not type the
saved API key into Google Tag Manager for the model, and the founder pastes
it by hand instead. The proof is what tells a correctly filed API key from a
secret key the model filed under the wrong name.

What the executor sends, and when:

- **`status`.** Shim code sends `pairing` with `pair_code` (`XXX-XXX`, and
  again with a new code if the founder has not paired when the first is about
  to lapse), `running` once the extension connects, `human_step` with the
  text the founder sees in the side panel as `message`, `running` when they
  press Done, and one final `done` (with the model's closing summary as
  `message`, at most 500 chars) or `failed` (with a code as `message`:
  `pair_timeout`, `timeout`, `claude_failed`, `incomplete`, `aborted`,
  `relay_failed`, `relay_refused`, `relay_unreachable`). The model's
  `report_progress` tool sends `running` with `step` (a short name, at most
  80 chars) and `message` (at most 300). A failed status post is logged and
  does not end the session.
- **`secret`.** Only shim code sends it, straight after it takes the value
  from the relay. `value` is 8 to 512 characters with no whitespace. If VCL
  answers non-2xx the model is told the save failed and the value is not
  kept for typing.
- **`result`.** At least one field. `gtm_container_id` matches
  `^GTM-[A-Z0-9]{4,12}$`, `amplitude_region` is `us` or `eu` (lower case),
  each event list holds at most 20 names of at most 100 chars, `notes` is at
  most 2000 chars. The model may send it more than once; the session counts
  as done after the first for `setup-tracking`.
- **`reach-email`.** 1 to 200 rows; `campaign` is the post's slug as the
  model read it (at most 200 chars), `opens` a whole number.
- **`history`.** 1 to 100 rows a call; the model calls again for more.
  `campaign` is the post's slug (at most 200 chars), `title` at most 300,
  `published_at` an ISO timestamp when the model read a date. `views`,
  `opens`, `sent` and `clicks` are whole numbers, each sent only when the
  page showed it: a number that was not read is left out, never sent as 0,
  and VCL keeps the value it had. The answer's counts and `unmatched` list go
  back to the model as text, as they do for `reach-email`.
- **`POST /session/result`** still closes the session, with `writes: []` and
  the summary as `reply`.

**Token lifetime.** These sessions call the ledger for up to an hour after
the 202 (15 minutes to pair, 45 to work), so VCL mints their token for 75
minutes or more. The 15-minute default would lapse while the founder is
still signing in.

**Session request.** `POST /founder-os/sessions` for these skills is
`{ founder_id, skill, session_token, project_id, site_host, blog_host?,
blog_kind?, message? }`: `project_id` 1 to 60 of `a-z 0-9 -`, hosts bare
hostnames (`site_host` required for `setup-tracking`). `stage`,
`artifact_refs` and `focus` are ignored. Extra synchronous refusals:
`400 bad_request` for a bad `project_id` or host, and
`503 autopilot_not_configured` when the Worker has no relay bearer.

### Session result

| Method and path | Body | Response |
|---|---|---|
| `POST /session/result` | `{ session_id, status, reply?, error?, writes, usage? }` | 204 |

- `status` is `"completed"` or `"failed"`.
- `reply` is the coach's message to the founder, markdown, on completion.
- `error` is an error code on failure (`envelope_rejected`, `claude_failed`,
  `timeout`, `parse_error`, ...). A `parse_error` is followed by the format
  check that failed (`no_json`, `invalid_json`, `no_reply`,
  `writes_not_list`), its message, and the first 1,500 characters of the
  model output: `parse_error: no_reply: envelope has no reply\n--- model
  output (first N chars) ---\n...`. Match on the prefix, not the whole string.
- `writes` is one entry per write the skill asked for, in order:
  `{ method, status: "applied" | "rejected" | "failed", id?, error? }`.
- `session_id` must equal the token's `session_id`, or VCL answers
  `403 token_founder_mismatch`.

VCL stores the reply against the session and shows it in the dashboard. It is
also the signal to revoke the token.

## What the executor lets a skill write

The executor does not give the model live access to this API. Claude runs with
`Read`, `Glob` and `Grep` over a scratch directory holding only the skill, the
stage's cards and, when VCL serves it, the founder's `safari/` corpus, and returns an envelope `{ reply, ledger_writes: [...] }`.
The executor validates the whole envelope, then applies the writes itself
through the token-scoped client. If any write in the envelope is invalid, none
are applied.

| Skill `type` | Writes it may request |
|---|---|
| `stage-skill`, `coach` | `add_artifact`, `add_pain`, `add_interview`, `add_prfaq_version`, `mark_gate_pending` |
| `auditor` | `add_audit`, `record_gate_decision` |

Extra executor-side rules, on top of VCL's:

- a write whose args contain a `founder_id` key at any depth rejects the envelope
- `add_artifact`, `add_prfaq_version`, `mark_gate_pending` and
  `record_gate_decision` must name the founder's current stage
- `record_gate_decision` is always sent with `decided_by: "claude"` and
  `sean_signoff: false`, so a stage 3+ pass cannot come from a session
- at most 25 writes per session

## Checklist for vibecodelisboa#508

- [ ] Mint and store session tokens (hashed), 15-minute TTL, bound to
      `founder_id` + `session_id`, usable only on `/api/founder-os/v1/ledger/*`.
- [ ] Every handler resolves `founder_id` from the token and passes it to the
      #506 adapter. No handler reads a `founder_id` from the request.
- [ ] Reject any body with a `founder_id` key at any depth (`400`).
- [ ] Cross-tenant ids answer `404 not_found`, same as nonexistent ones.
- [ ] Reject `sean_signoff: true` and `decided_by: "claude+sean"` from a
      session token (`403`).
- [ ] `POST /session/result` stores the reply and revokes the token.
- [ ] Port `founder-os/test/isolation.test.mjs` cases against the real routes
      with two seeded founders.
- [ ] `GET /safari/corpus` returns only the token's founder's Safari work,
      capped at about 4 MB with `truncated` set when cut.
- [ ] `GET /content/skill` serves the token session's own skill and nothing else;
      `GET /content/stage` serves every track, Advanced included.
- [ ] Call the Worker's `POST /founder-os/sessions` with
      `FOUNDER_OS_TRIGGER_TOKEN` from the server side only, never from the
      browser.
