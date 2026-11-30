# Behalf.bot executor on Cloudflare Containers

Scaffold for behalfbot#41 (executor off the Mac mini) and the shared
foundation for behalfbot#66 (VCL support agent).

**This is live.** It shipped 2026-07-16 and has been the production
execution path since. The line that used to
sit here said "nothing here is deployed", which stayed on the page for six
weeks after the cutover and is part of why a month-old build ran unnoticed
(see the post-mortem linked below). Redeploying to track vibecodelisboa
`main` is pre-approved (Sean, 2026-10-09: "just keep executor up to date,
just deploy it, similar to how Vercel deploys the website") and runs
automatically, hourly, from the Jax install's host LaunchAgent
`com.jax.executor-auto-deploy` (new-jaxity `scripts/executor-auto-deploy.sh`).
Other changes to this Worker or the account still need Sean's approval.

Ask what is running rather than reading this file for it:

```bash
curl -s https://behalfbot-executor.sean-8a1.workers.dev/healthz
# {"ok":true,"appCommit":"<vibecodelisboa sha>","builtAt":"<utc>"}
```

That answer comes from the Worker's own vars and never wakes the container,
so it only proves what the Worker upload carried. `wrangler deploy` uploads
the Worker before it pushes the container image, so a failed push leaves
`/healthz` reporting the new commit over the old image (2026-10-22). To ask
the container which image it actually booted, use the deep check. It needs
the trigger bearer because it starts the singleton if asleep and resets its
45m idle timer:

```bash
curl -s -H "Authorization: Bearer $EXECUTOR_TRIGGER_TOKEN" \
  'https://behalfbot-executor.sean-8a1.workers.dev/healthz?deep=1'
# {"ok":true,"appCommit":"<worker var>","builtAt":"<worker var>",
#  "worker":{...},"container":{"appCommit":"<image sha>","builtAt":"<utc>","inFlight":false},
#  "containerError":null,"inSync":true}
```

`inSync` is true only when the container's baked `build-info.json` matches the
Worker's `APP_COMMIT`. A container that cannot be reached answers 503 with
`container: null` and the reason in `containerError`.

Post-mortem on the stale build: `docs/postmortems/2026-08-19-executor-stale-since-july.md`
in `scrollinondubs/new-jaxity`.

Go/no-go analysis: [docs/cloudflare-containers-eval.md](../../docs/cloudflare-containers-eval.md).
Verdict: GO-WITH-CAVEAT (no enforced duration cap; host restarts covered by
the existing orphan sweep).

## What runs where

```
Mac mini heartbeat (launchd, unchanged schedule)
  -> POST https://behalfbot-executor.<subdomain>.workers.dev/trigger   (Bearer EXECUTOR_TRIGGER_TOKEN)
    -> Worker stub (src/index.ts) asks Turso if the tick has work (src/queue-gate.ts):
       no 'processing' row and none in the mode's pick status -> 200 {"skipped":"queue_empty"},
       container stays asleep. Otherwise, or if the check errors or takes >3s, forwards
       to the singleton container
      -> container shim (container/server.mjs) answers 202, spawns one tick
        -> tsx scripts/behalfbot-heartbeat.ts   (unmodified vibecodelisboa executor)
          -> clone member repo / claude -p --bare / parse / PR / notify
```

The executor code itself is NOT vendored here - `build.sh` stages a
stripped shallow clone of scrollinondubs/vibecodelisboa into
`build-context/` (gitignored) at image-build time. The processor, its
security defenses, and the queue semantics stay canonical in that repo.

## Trust boundary (behalfbot#66) - packaging, not prompts

The image structurally contains:

- node 22 + git + the `claude` CLI
- the executor slice of vibecodelisboa (fresh shallow clone, `.git`
  removed because that repo's history contains leaked prod secrets
  pending rotation, `.env*` scrubbed)
- the HTTP shim

It structurally does NOT contain: chassis skills, dating context or
skills, `~/jax-private` anything, SiYuan content or credentials,
Discord-bridge identity, Vaultwarden access, Postgres access, or any OAuth
token of Sean's. The container's secret set (below) cannot reach any of
those systems.

Preserved executor defenses (all live in vibecodelisboa code, verified
2026-07-16 in `src/lib/contribution-ledger/behalfbot-prompts.ts` and
`behalfbot-safety.ts`):

- `claude -p --bare` (no hooks, no CLAUDE.md auto-discovery, no keychain)
- `--allowedTools Read,Glob,Grep,WebFetch,WebSearch` and
  `--disallowedTools Bash,Edit,Write,MultiEdit,Task,SkillRun,KillBash,BashOutput,NotebookEdit,mcp__*`
- workdir scrub of `.claude/`, `.mcp.json`, hook files before every run
- `git -c core.hooksPath=/dev/null` on all git ops
- cwd + `--add-dir` pinned to the per-job scratch clone
- dedicated `BEHALFBOT_ANTHROPIC_API_KEY` swapped into the child env
  (fail-closed if missing) - billing NEVER touches Sean's Max subscription
- spend caps (monthly USD cap fail-closed at 90%, per-row token budget)
- 25-min CLI timeout, 30-min row wallclock sweep; the shim adds a 35-min
  hard kill and the Container class sleeps only after 45 idle minutes

Additional isolation the Mac mini never had: non-root runtime user,
ephemeral filesystem per instance lifetime, and (optional follow-up)
`enableInternet = false` + an `allowedHosts` egress allowlist.

## Secret migration

Container/Worker secrets, set once via `wrangler secret put <NAME>` (values
sourced from Vaultwarden / the existing Mac mini env, entered
interactively, never committed):

| Secret | Purpose | Source of truth today |
|---|---|---|
| `EXECUTOR_TRIGGER_TOKEN` | authenticates the Mac mini poke | mint fresh (32+ random bytes), store in Vaultwarden |
| `DATABASE_URL` | Turso (vibecodelisboa prod) | Mac mini env / Vaultwarden |
| `DATABASE_AUTH_TOKEN` | Turso auth | Mac mini env / Vaultwarden |
| `ENCRYPTION_SECRET` | repo-credential decryption | Mac mini env (`NEXTAUTH_SECRET` fallback exists in code; set the real one) |
| `GITHUB_PAT` | jacketyjax PAT - member-repo clone, push, PR | `/Users/jax/.behalfbot/.env.baked` |
| `BEHALFBOT_ANTHROPIC_API_KEY` | dedicated Anthropic key, $60/mo Console cap | Anthropic Console / Vaultwarden |
| `RESEND_API_KEY` | member notify emails after job completion (#73) | Vaultwarden `resend-api-key-vcl` |
| `FOUNDER_OS_TRIGGER_TOKEN` | authenticates VCL's server when it starts FounderOS sessions (#215) | mint fresh, store in Vaultwarden |

That is the complete set. Anything not in this table (Vaultwarden master,
Postgres DSN, SiYuan token, Discord token, OAuth refresh tokens) must
never be `wrangler secret put` on this Worker - that is the #66 boundary.

### Cloudflare auth for wrangler (deploy-time only)

The deploy token is account-owned, named `behalfbot-fable-cf-containers`,
scoped to sean@grid7.com's account `8a119b24123c444dddea567ffde1a405`
only (Workers Scripts:Edit, Workers Containers:Edit, Cloudchamber:Edit,
Workers R2 Storage:Edit, Account Settings:Read). Wrangler reads it from
the `CLOUDFLARE_API_TOKEN` env var; it is never hardcoded anywhere.

**History:** the Jax install environment used to carry an ambient
`CLOUDFLARE_API_TOKEN` belonging to the AllBets account, which shadowed
this one. It was removed from the Vaultwarden hydration manifest on
2026-08-19 (post-mortem `docs/postmortems/2026-08-19-executor-stale-since-july.md`
in new-jaxity) and `.env` / `.env.baked` carry no `CLOUDFLARE_*` key as of
2026-08-30. Every deploy shell still exports it from Vaultwarden - that is
now the only source, not an override:

```bash
export BW_SESSION="$(bash /Users/jax/.behalfbot/scripts/bw-unlock.sh)"
export CLOUDFLARE_API_TOKEN="$(bw get item 937aaaf0-48e6-40de-8ba0-b4290ad5328d --session "$BW_SESSION" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['login']['password'])")"
wrangler whoami   # MUST show Sean@grid7.com's Account / 8a119b24123c444dddea567ffde1a405
```

`account_id` is also pinned in `wrangler.jsonc`, so a wrong token
fails closed instead of deploying to the wrong account.

## Deploy + cutover plan (GATED - nothing below runs without Sean's OK)

1. **Build**: `GITHUB_PAT=... ./build.sh` (stages build-context), then
   `npm install` here.
2. **Secrets**: `wrangler secret put` the six names above.
3. **Deploy**: `./deploy.sh` (builds the image via local Docker, pushes to
   the Cloudflare-managed registry, deploys Worker + container). Use the
   script, not a bare `wrangler deploy`: it reads `appCommit`/`builtAt` out
   of `build-context/build-info.json` and passes them to the Worker as
   vars, so `GET /healthz` reports which app commit is live (issue #173)
   without waking a container. A bare `wrangler deploy` still works and
   still ships correct code, but /healthz then answers
   `appCommit: null` and the executor-drift heartbeat reports a deploy
   owed. Plain /healthz cannot see a failed image push (the Worker vars
   land first); confirm with `/healthz?deep=1`, which asks the container.
4. **Smoke test**: seed a test ask on a throwaway repo, `curl -X POST
   .../trigger -H "Authorization: Bearer ..."`, watch `GET /status` until
   the tick completes, confirm the PR opens and the queue row lands in
   `completed`. Mac mini executor stays enabled throughout.
5. **Cutover** (separate Sean approval): repoint the two launchd plists'
   scripts to `curl` the Worker instead of running the local tick.
   Prescan uses `POST /trigger?mode=prescan`. Keep the plists themselves -
   the Mac mini remains the scheduler for now; only execution moves.
6. **Bake period**: one week of both paths observable (Worker path live,
   Mac mini path disabled but re-enablable with one `launchctl` command).
7. **Decommission** (behalfbot#41 step 5): remove the local executor code
   path and archive logs. Logs on the CF side: `observability.enabled`
   streams to Workers Logs; longer retention (R2 sink) is a follow-up.

## FounderOS sessions (behalfbot#215)

The same Worker also runs FounderOS coach and auditor sessions for VCL
students. They run in a second Container class, `FounderOSContainer`, built
from `Dockerfile.founder-os`. It never shares a process, env or filesystem
with the Asks executor above, and nothing in the Asks path changed.

```
VCL server  -> POST /founder-os/sessions   (Bearer FOUNDER_OS_TRIGGER_TOKEN)
               { founder_id, stage, skill, message?, artifact_refs?, session_token }
  Worker    -> FounderOSContainer instance named by founder_id
    shim    -> VCL GET /me with the session token; refuses unless it is this founder
            -> prefetch the founder's context, answer 202
            -> claude -p --bare, Read/Glob/Grep only, no network tools
            -> validate the reply envelope, apply its writes, POST /session/result
```

- **No database credential.** The container env is
  `BEHALFBOT_ANTHROPIC_API_KEY` and `FOUNDER_OS_VCL_API_BASE`, and that is
  still all of it after Autopilot sessions (below). Ledger access
  goes only through VCL's tenant-scoped API, using the short-lived token VCL
  mints for one `founder_id`. Contract:
  [docs/founder-os-ledger-api.md](docs/founder-os-ledger-api.md).
- **The model never holds the token.** Claude's child env is an allowlist
  (`PATH`, `HOME`, `LANG`, `TZ`, `ANTHROPIC_API_KEY`). It returns
  `{reply, ledger_writes}`, and the shim applies the writes. A write naming a
  `founder_id`, another stage, or a method the skill type may not call
  rejects the whole envelope.
- **One founder per instance, one session per instance.** `max_instances: 5`
  caps concurrent founders. Sessions are capped at 10 minutes.
- **No content in the image.** The image carries no skills, cards or gates.
  Each session fetches its skill (`GET /content/skill`, the one VCL minted
  the token for) and its stage's cards and gate (`GET /content/stage`) from
  VCL over the session token. VCL is the only copy, so a card edit there
  reaches the next session with no release. No skill is `404
  skill_not_found`; no cards fails the session with `content_unavailable`
  (there is nothing to fall back to).
- **Skill types.** `content.mjs` maps the skill's frontmatter `type` to the
  executor's write allowlist (`envelope.mjs`): `stage-skill`,
  `coach-skill` (alias `coach`), `auditor-skill` (alias `auditor`), and
  `basic-skill`, which also needs `role: coach` (writes like a coach) or
  `role: review` (no writes; VCL reads the verdict block in the reply).
- **Session materials.** Advanced skills get VCL's `core/stage-N/` files as
  `cards/` and `gates/stage-N-<slug>.md` as `gate-<file>`. Basic skills get `basic/stage-N/` and
  `basic/gates/stage-N-*.md` at the same paths, so the skill's
  `$FOUNDER_OS_DIR/basic/...` reads resolve against the workdir.
- **Images.** A referenced artifact whose `meta` has a `blob_url` and an
  image `content_type` (PNG, JPEG, WebP) is downloaded by the shim, not the
  model, into `attachments/` in the workdir, and the prompt carries the
  path. Only `https://<store>.public.blob.vercel-storage.com`, no
  redirects, no request headers, 4 MB cap, served type and magic bytes must
  match (`attachments.mjs`). A failed fetch never fails the session: the
  prompt says `attached_image_error` and the skill asks for a resend.
- **Tests:** `npm test` (node:test, no network). `founder-os/test/isolation.test.mjs`
  runs founders A and B against `founder-os/test/mock-vcl.mjs`, which
  implements the contract and serves synthetic placeholder skills and cards
  (`founder-os/test/fixtures/content.mjs`).

Deploy additions (gated like everything else here):
`wrangler secret put FOUNDER_OS_TRIGGER_TOKEN` (mint fresh, store in
Vaultwarden, give the same value to VCL's server env). Do not put any other
secret into the FounderOS container.

### Autopilot sessions: `setup-tracking` and `read-substack-stats`

Two skills drive the founder's own browser through the relay in
`cloudflare/installer` and the Behalf.bot Autopilot extension, to set up
Amplitude and Google Tag Manager for a venture and to read Substack post
stats. They come in on the same route with a different body:

```
VCL server  -> POST /founder-os/sessions   (Bearer FOUNDER_OS_TRIGGER_TOKEN)
               { founder_id, skill, session_token, project_id, site_host, blog_host?, blog_kind?, message? }
  Worker    -> adds the relay bearer and URL as headers, for these two skills only
    shim    -> VCL GET /me, GET /content/skill; answer 202
            -> relay: end leftover sessions, POST /autopilot/sessions
               { customer: "fos-<project_id>", runbook, extra_hosts: [site_host, blog_host] }
            -> VCL POST /tracking-setup/status { status: "pairing", pair_code }
            -> wait up to 15 min for the extension (a fresh code before each 10-min one lapses)
            -> claude -p --bare, no built-in tools, one MCP server: the tools below
            -> relay DELETE the session; VCL status done or failed; POST /session/result
```

`founder-os/autopilot.mjs` is the whole of it; `founder-os/autopilot-tools.mjs`
is the stdio MCP server claude starts, which only forwards to a loopback
bridge in the shim.

- **Request shape.** `project_id` is 1 to 60 of `a-z 0-9 -` (it becomes the
  relay customer `fos-<project_id>`, which the relay takes only in that
  shape). `site_host` is required for `setup-tracking`; `blog_host` is
  optional; both are bare hostnames. `stage`, `artifact_refs` and `focus` are
  ignored. The skill is whatever `GET /content/skill` serves under the same
  name; it needs no frontmatter `type`.
- **Where the relay bearer lives.** `AUTOPILOT_DRIVER_SECRET` is a Worker
  secret. It is **not** in the FounderOS container env (and nowhere near the
  Asks container): a coach session in that container can Read files, and
  `/proc/1/environ` is a file. The Worker sends it as the `authorization`
  header on the one internal `/session` request for these two skills
  (`src/founder-os-env.ts`), and the shim holds it in memory for that
  session. `/status`, logs, claude's args and claude's env never carry it.
- **What the model gets.** Tools `snapshot`, `click`, `type`, `navigate`,
  `scroll`, `wait`, `human_step` (+ `human_step_wait`), `save_secret`,
  `report_progress`, `report_result`, `report_reach_email`,
  `report_post_history`, with the semantics
  of new-jaxity `scripts/autopilot-mcp.mjs`. No Read, Glob, Grep or any other
  built-in (`--tools ""`), no relay bearer, no ledger token. `read-substack-stats`
  gets no `save_secret` and no `report_result`.
- **Keys.** `save_secret(ref, item)` takes `amplitude_api_key` or
  `amplitude_secret_key`. Shim code tells the extension to read the field,
  takes the value from the relay once, and posts it to VCL
  `POST /tracking-setup/secret`. The model sees `{"saved": true, "item"}`.
  The shim then cuts that value (and its base64 and URL-encoded forms) out of
  every later tool result, command label, ledger body and log line, and cuts
  anything key-shaped (32+ hex characters, Google key shapes) from tool
  results before a key is saved, since Amplitude prints both keys on the
  page.
- **Typing the API key into GTM.** `type` takes `saved_item:
  "amplitude_api_key"` in place of `text`: shim code types the value it holds
  into the founder's own browser and the model still never sees it. The item
  name on a save is the model's own claim, so three things must hold before
  anything is typed: VCL answered a secret post with `connected: true`
  (Amplitude accepted the two saved values as API key and secret key, so the
  one filed as the API key is the API key), the tab is on
  `tagmanager.google.com`, and `submit` is off. Otherwise the tool refuses
  and tells the model to have the founder paste the key in a `human_step`.
  The secret key can never be typed.
- **Status.** Shim code posts `pairing`, `human_step`, `running`, `done` and
  `failed`; the model only adds progress lines (`report_progress`). A session
  is `done` only if the model recorded what the skill is for (`report_result`
  for `setup-tracking`; `report_post_history` or `report_reach_email` for
  `read-substack-stats`);
  finishing without it is `failed: incomplete`.
- **Every exit cleans up.** Pair timeout (`failed: pair_timeout`), claude
  crashing or running past 45 minutes, a relay error and SIGTERM
  (`failed: aborted`) each end the relay session, post the status and post
  `/session/result`.
- **Limits.** 15 minutes to pair, 45 minutes of work, 5 USD of model spend
  per session (`--max-budget-usd`). `sleepAfter` stays 20 minutes; the
  container's `onActivityExpired` leaves it running while the shim reports a
  session in flight, for at most 75 minutes from the session's start. That
  hook only runs on Cloudflare, so no test here covers it: after a deploy,
  check that an instance still stops about 20 minutes after a coach session
  ends and after an Autopilot session ends (`wrangler containers list`, or
  the instance count in the dashboard).
- **VCL must mint a longer token for these two skills.** The 15-minute
  session token outlives a coach session but not a setup: these sessions call
  the ledger for up to an hour after the 202. 75 minutes or more.
- **Tests:** `founder-os/test/autopilot.test.mjs` runs the shim against the
  installer's real router and relay core (driver bearer), the mock VCL, and
  the real stdio tool server, with a scripted model and a fake extension
  socket. `test/founder-os-env.test.mjs` proves neither container env carries
  the bearer.

Deploy additions for Autopilot sessions (after `behalfbot-installer` has the
same secret and is deployed, see its README):

```bash
npx wrangler secret put AUTOPILOT_DRIVER_SECRET   # same value as on behalfbot-installer
GITHUB_PAT=... ./build.sh && CLOUDFLARE_API_TOKEN=... ./deploy.sh
```

`AUTOPILOT_RELAY_URL` is a plain var in `wrangler.jsonc`. Until the secret is
set, an Autopilot skill answers `503 autopilot_not_configured` and coach
sessions are unaffected.

## Follow-ups (out of scope for this PR)

- `enableInternet = false` + `allowedHosts` egress allowlist
  (github.com, api.github.com, api.anthropic.com, Turso host)
- Worker cron trigger to replace the Mac mini poke entirely
- behalfbot#66 support-agent container: second Container class in this
  same Worker, its own image with the support/managed-install docs slice
  and NO repo-write credentials
- R2 log retention sink
