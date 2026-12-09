# behalfbot-installer

Cloudflare Worker that runs managed Behalf.bot installs (behalfbot#265). The
operator's side of a hand-run install is in `docs/managed-install-runbook.md`. A paid
or admin-started install gets a private Discord channel, a homework list, a
start at the confirmed slot, and a 14-day garbage collector that closes the
channel and removes our SSH key from the customer's box.

**Deployed 2026-11-15** at `https://behalfbot-installer.sean-8a1.workers.dev`
(Sean-approved, from PR 271), with all six secrets set. Redeploys and secret
changes still need Sean's explicit approval.

First live end-to-end run, 2026-11-15: an admin install opened a private
channel, created a cx23 in a test Hetzner project, and key-auth SSH with the
cloud-init pinned host key worked on the first probe (`true`, `uname -a`). Close
removed our key; a rescue-mode boot confirmed `authorized_keys` no longer held
it. The server was then deleted by hand through the Hetzner API.

The two bearers are in Vaultwarden as `behalfbot-installer-site-secret` and
`behalfbot-installer-admin-secret`.

The spec is `CONTRACT.md` in the managed-installs plan (new-jaxity
`drafts/behalfbot/executor-managed-installs/`). SSH from a Cloudflare container
was proven in `SPIKE.md` next to it.

## What runs where

```
Behalfbot-site (Vercel)
  -> POST/PATCH/GET /installs          Bearer INSTALLER_SITE_SECRET
    -> Worker (src/index.ts, src/router.ts)
      -> InstallRegistry DO "registry"  idempotency + install list
      -> InstallDO per install_id       install / homework / journal tables + alarm
        -> Discord REST                 channel, posts, customer-message polling
        -> SshBox container per install ssh-keyscan + ssh to the pinned box
```

| File | Role |
|---|---|
| `src/index.ts` | Thin shell: DO classes, container class, Worker entry. The only file that imports Cloudflare runtime modules. |
| `src/router.ts` | Routes and auth. |
| `src/install.ts` | One install's state machine: create, slot, start rule, caps, GC, close, the `exec` seam. |
| `src/registry.ts` | Cross-install index for idempotency, `GET /installs` and `GET /followups`. |
| `src/followups.ts` | Request parsing for operator followups. |
| `src/rules.ts` | Pure timing and cap rules (start rule, GC, $40 / 4h caps). |
| `src/transport.ts` | `BoxTransport` (CONTRACT.md Interface 3) and the SSH implementation's Worker side. |
| `src/redact.ts` | Redaction applied to every journal row and Discord post. |
| `src/sshkey.ts` | Per-install ed25519 key, serialised for OpenSSH. |
| `src/discord.ts` | Discord REST helpers. |
| `container/ssh.mjs` | Host key pinning and the ssh call, inside the container. |

## Routes

| Route | Auth | What |
|---|---|---|
| `GET /healthz` | none | `{"ok":true}` |
| `POST /installs` | site | Create an install (Interface 1), plus optional `host`: `hetzner` or `mac` (`hosted` or missing means `hetzner`). `201` new, `200` repeat. Answers `{install_id, channel_id, invite_url}`; `invite_url` is null until the invite exists. |
| `GET /installs?status=open` | site | List installs. `status` is `open` (default), `all`, or one status. Each entry carries `host`, `invite_url` and `scheduled_at` with the rest (`host` is null on installs created before it existed). |
| `PATCH /installs/:id` | site | `{"scheduled_at": <unix>}` sets the slot. `409 {"error":"slot_taken"}` if another install that is not closed, done or failed already holds that exact slot. |
| `GET /installs/:id/journal` | admin | Install row, homework and the full journal. Linked from escalations. |
| `POST /installs/:id/homework` | admin | `{"item", "state": "pending" or "green"}`. Stand-in until the key form exists. |
| `PUT /installs/:id/hetzner-token` | admin | `{"token"}` saves the customer's Hetzner project token in this install's DO storage and turns that homework item green. Stand-in until the key form exists. |
| `POST /installs/:id/hetzner-server` | admin | Creates the customer's server in their project (see below) and pins it. |
| `POST /installs/:id/keyform` | admin | `{"user", "items"}` mints the customer's key form link, valid 24h. `user` is the Linux user the bot runs as; `items` come from `KEY_ITEMS` in `src/keyform.ts` (`hetzner_token`, `discord_bot_token`, `github_pat`, `openai_api_key`). Answers `{url, expires_at}`. |
| `GET`/`POST /k/:id/:token` | the token | The key form itself. Each pasted value is validated, then written to `/home/<user>/<file>` on the pinned box over SSH stdin (Hetzner's goes into the DO). Values never appear in a command, the journal, chat or the reply. |
| `PUT /installs/:id/box-key` | admin | `{"public_key", "token_sha256"}`, both from `key-intake.py init` on the box (base64 SPKI of an RSA-4096 key, SHA-256 hex of the box's fetch token). The Worker computes and answers the `fp`. Replacing a key voids any open sealed form and stored blobs. |
| `POST /installs/:id/sealed-form` | admin | `{"items"}` mints the sealed key form link, valid 24h, single use. Any `KEY_ITEMS` item except `hetzner_token`. Needs a box key. Answers `{url, expires_at, box_key_fp}`. |
| `GET`/`POST /s/:id/:token` | the token | The sealed key form. The browser encrypts each value to the box key (RSA-OAEP, SHA-256); the POST takes `{"sealed": {item: base64 ciphertext}}` and refuses anything that is not exactly one 512-byte ciphertext. |
| `GET /installs/:id/sealed` | box token | The ciphertext blobs waiting for the box. The box token is checked against the stored hash; admin and site bearers do not work. |
| `POST /installs/:id/sealed/ack` | box token | `{"ids"}` deletes those blobs. |
| `POST /installs/:id/server` | admin | `{"server_ip", "host_key_fp"}` pins a box created some other way, such as one the customer built in their own Hetzner account. Answers with `public_key`, the install's key: append it to root's `authorized_keys` on the box so the key form and probes can reach it. Steps: `docs/managed-install-runbook.md`. |
| `POST /installs/:id/probe` | admin | `{"check": "true" or "uname" or "installer_key_present" or "operator_key"}` runs one fixed command on the pinned box. `operator_key` adds the operator's fixed public key (`OPERATOR_SSH_PUBKEY`) to `authorized_keys` if missing, for hand-run installs. There is no route for arbitrary commands. |
| `POST /installs/:id/close` | admin | Closes now: what GC does at day 14. |
| `POST /installs/:id/finish` | admin | `{"status": "done" or "failed"}` starts the GC clock. Stand-in until the runbook agent exists. |
| `POST /installs/:id/agent-repo` | admin | Gives the agent its own private repo (see below). Stand-in until the runbook agent calls it. |
| `GET /installs/:id/followups` | admin | This install's operator followups. |
| `POST /installs/:id/followups` | admin | `{"kind", "note", "due_at"?}` creates one. `201`. |
| `PATCH /installs/:id/followups/:fid` | admin | Any of `{"state", "note", "due_at"}`. `due_at: null` clears the date. |
| `GET /followups?due_before=<unix>&state=open` | admin | Every install's followups, for the operator's daily check (see below). |

All three bearers (site, admin, and the FounderOS driver below) use the same
constant-time compare, and an unset secret matches nothing.

## Sealed key form (behalfbot#362)

The plaintext key form above sends each value through the Worker to the box
over SSH, so our code handles the plaintext. The sealed form does not: the
customer's browser encrypts each value to the box's own public key, the
Worker stores ciphertext only, and the box pulls it over HTTPS with
`chassis/scripts/key-intake.py`, decrypts it locally and acks. Nothing
connects in to the box, so it works after the operator is locked out and on
laptops behind NAT. Order of steps: `docs/managed-install-runbook.md`
section 7. Design notes and known limits: `src/sealed.ts`.

During the rollout the plaintext form stays the default. Set the Worker var
`KEYFORM_PLAINTEXT=off` to stop it taking box keys. The Hetzner token stays on
the plaintext form either way: it is the Worker's own credential for creating
the box, never a box secret.

## Behaviour

- **Idempotency.** On `purchase_id`, and on `discord_user_id` for `source=admin` while that install is not closed. If Discord fails during create, the reply is `502` and the next POST for the same purchase retries on the same install.
- **Homework.** A new install gets `HOMEWORK_BASE` plus `HOMEWORK_BY_HOST[host]` (`src/schema.ts`). Base: `claude_plan`, `chrome_autopilot`, `agent_github`. `hetzner` adds `hetzner_account`; `mac` adds `mac_online` and `mac_tailscale`. Installs created before this keep the rows they were given (`discord_bot`, `hetzner_token`, `openai_key`, `agent_gmail`), and their labels still render. Saving a Hetzner token ticks `hetzner_token` only where that row exists.
- **Start rule, Stripe installs.** The alarm fires at `scheduled_at`. If every homework item is green, the run starts. `agent_github` is advisory (`ADVISORY_HOMEWORK` in `src/schema.ts`): it is listed like the rest but never gates the start. If not, the bot posts once in the channel, rechecks every 15 minutes, and escalates 2h after the slot. A `needs_human` install whose run never started can be rebooked with PATCH.
- **Start rule, admin installs.** A person runs these live in the channel, so homework never gates them. At `scheduled_at` the bot posts "It's install time. Jax will be with you here in a moment." once and sets the install `running`, with no homework wait and no 2h homework escalation. The 4h wall-clock cap below applies from that moment.
- **Operators.** `OPERATOR_DISCORD_IDS` (a plain var, comma-separated Discord user ids) get the same member overwrite as the customer on every new channel. Entries that are not snowflakes are dropped. Changing the var does not touch channels that already exist.
- **Invite.** Right after the channel is created the bot makes a single-use invite to it (`max_uses` 1, 7 days, `unique`), stores it as `invite_url` and returns it. If that fails it is journaled once, the install still answers `201`, and each alarm tick (every 15 minutes while anything is pending) retries it. The invite is not refreshed when it expires or is used.
- **Customer access.** If the channel was created bot-only (no Discord id yet) or Discord refused the customer's overwrite, each alarm tick looks the customer up by `discord_username` if needed and retries the overwrite until it succeeds; failure and success are each journaled once. If Discord refuses the member overwrites in the channel create itself (a 4xx other than 401, 403 or 429), the channel is created bot-only and the operators and customer are added one by one.
- **Caps.** Spend is $40 per install (`spend_usd_cents`) and the wall clock is 4h from run start. Hitting either sets `needs_human` and escalates.
- **Escalation.** Posts to `DISCORD_ESCALATION_CHANNEL_ID` with the install, step, attempts and journal link. The customer is told there is nothing for them to do, unless they are the blocker.
- **GC.** This only applies once an install is `done` or `failed`. The bot warns at day 11 and closes at day 14 after the later of the finish time and the customer's last message. Any message from the customer resets the clock. If the channel cannot be read, nothing closes and it retries in an hour.
- **Close.** Removes every `authorized_keys` line carrying our key blob over the transport, and fails if the blob is still there afterwards. Deletes the private key and any Hetzner token from DO storage, even if the removal failed, and in that case tells ops. Then deletes the channel. There is no Hetzner API call anywhere in this Worker, so a close can never touch the customer's server.
- **Secrets.** A secret only goes to the box as `run(cmd, { stdin })`. A command whose text contains a known secret is refused. Output is redacted before it is journaled or returned. All journal rows and Discord posts pass through the same redactor: exact stdin values in raw, base64 and URL-encoded form, plus common token shapes.
- **Server create.** Uses the customer's own token, in their own project: `cx33`, `nbg1`, `ubuntu-24.04`, IPv4 and IPv6. Our per-install public key goes in through a project SSH key object, which also stops Hetzner emailing a root password, and that object is deleted right after create. The host key is an ed25519 pair generated in the Worker and installed by cloud-init (`ssh_keys`), so `host_key_fp` is pinned before the box first answers: verified by construction, not trust on first use. The host private key goes only to Hetzner's user_data; it is not stored or journaled. The token stays in DO storage until close (TODO: move it to the box vault once that exists).
- **Host pinning.** `server_ip` must be a literal IP and `host_key_fp` a `SHA256:` fingerprint. The container keyscans the host and refuses unless its ed25519 key matches the pin. It then connects with that key as the only known host and `StrictHostKeyChecking=yes`. The Worker also refuses any answer that does not confirm the pinned fingerprint.

## Operator followups (`src/followups.ts`)

The operator's own obligations for an install: a PR to review, a check-in, a
question to ask, a reminder. They replace GitHub issues in the operator's own
repo (`docs/managed-install-agent-collab.md`, "Where install work lives").

- **Operator-only.** Admin bearer on every route; the site bearer (the
  customer-facing site) gets 401. Nothing is posted to the customer's channel
  and the note text is not journaled.
- **Table.** `install_followup` in each InstallDO (`src/schema.ts`): `kind` is
  `review`, `followup`, `ask` or `reminder`; `state` is `open`, `done` or
  `dropped`; `note` is at most 2000 characters; `due_at` is unix seconds or
  null. Ids count up per install, so a followup is named by install id plus id.
- **Cross-install list.** The registry keeps `followup_index`, a copy each
  InstallDO pushes after every followup change, the same way `install_index`
  copies the listing columns. Each push replaces that install's whole set, so a
  push that failed (journaled as such, and the reply says `indexed: false`) is
  repaired by the next change. `state` is `open` (default), `done`, `dropped`
  or `all`. With `due_before`, a followup with no `due_at` counts as due now and
  is always included, so an undated obligation is not lost from the daily check.
  Rows carry `customer_name` and `install_status`, and come back undated first,
  then by `due_at`.
- **Close.** Closing an install leaves its followups in place and editable.

## The agent's own repo (`POST /installs/:id/agent-repo`)

Runs `chassis/scripts/provision-agent-repo.sh` inside the install's chassis
container (`docker exec ... behalfbot`, as the install user), over the same
`exec` seam as everything else. The script reads the agent's `GITHUB_PAT` from
the box (hydrated from the vault item `Behalf.bot - GitHub PAT`); the Worker
never sees the token. It creates a private `<agent>/behalfbot-<first name or
install id>` repo under the agent's account, invites `OPERATOR_GITHUB_LOGIN`
(a plain Worker var, default `jacketyjax`) as a collaborator, `git init`s
`CUSTOMER_HOME` if needed with a `.gitignore` that keeps secrets, vault caches,
`inbox/`, logs, state and data out, refuses to commit anything secret-shaped,
and pushes the first commit. Re-running is safe.

- `200 {"status":"ok", ...}`: journaled, and the `agent_github` homework item
  turns green (the customer sees only that tick).
- `200 {"status":"skipped"}`: no token on the box yet. Journaled as a skip;
  nothing else changes.
- `502 {"status":"error","stage"}`: the script refused or failed. Journaled.
- `409`: no server pinned, or the install is closed.

## Browser autopilot (`src/autopilot.ts`)

Relay between the Behalf.bot Autopilot Chrome extension (`chrome-ext/` at the
repo root) and a driver (Jax's `autopilot` MCP today). One `AutopilotDO`
instance named `relay` holds every code and session, with hibernatable
WebSockets. Runbooks live in `runbooks/` at the repo root and fix each
session's site allowlist; `local-test` only pairs when the Worker runs with
`AUTOPILOT_DEV_RUNBOOKS=1`.

| Route | Auth | What |
|---|---|---|
| `POST /installs/:id/autopilot/code` | admin | `{"runbook"}` (default `google-places`). Returns a single-use `XXX-XXX` code, 10 minutes. |
| `GET /installs/:id/autopilot` | admin | Sessions for the install: id, connected, allowlist, tab URL. |
| `POST /autopilot/sessions` | admin, driver | `{"customer", "runbook", "extra_hosts"?}`. A code for an autopilot-only customer (see below). Returns `customer_id` (`apcu_...`) plus the same fields as the install route. |
| `GET /autopilot/sessions?customer=` | admin, driver | That customer's sessions and journal, by name (case and spacing ignored). |
| `POST /autopilot/pair` | the code | `{"code"}` returns the session token and allowlist. Over 20 failed attempts in a minute returns 429. |
| `GET /autopilot/ws?token=` | the token | The extension's socket. One per session. |
| `POST /autopilot/:session/cmd` | admin, driver | A `RelayCommand` plus `wait_ms` (max 25000). Returns the reply, or `202 {"pending"}` to poll. |
| `GET /autopilot/:session/cmd/:id?wait_ms=` | admin, driver | Polls a pending reply (a "Your turn" step). |
| `POST /autopilot/:session/secret` | admin, driver | `{"item"}` returns a captured value once, as `text/plain`, then deletes it. |
| `DELETE /autopilot/:session` | admin, driver | Ends the session now. |

"driver" is the FounderOS driver bearer, which reaches those six routes under
the limits in the next section and no other route on this Worker.

### The FounderOS driver bearer (`AUTOPILOT_DRIVER_SECRET`)

The executor's FounderOS container drives a founder's browser for two skills
(`cloudflare/executor/founder-os/autopilot.mjs`). It gets its own bearer so
that a leak there cannot reach installs, other customers or other runbooks.
The admin bearer is unchanged.

| Route | What the driver bearer may do |
|---|---|
| `POST /autopilot/sessions` | `customer` must match `^fos-[a-z0-9-]{1,60}$` as sent (no trimming, no lower-casing) and `runbook` must be `fos-setup-tracking` or `fos-read-substack-stats` (`DRIVER_RUNBOOKS`). There is no default runbook. Anything else is `403 forbidden`. |
| `GET /autopilot/sessions?customer=` | Same customer rule, else `403`. |
| `POST /autopilot/:session/cmd`, `GET .../cmd/:id`, `POST .../secret`, `DELETE /autopilot/:session` | Only a session owned by a `fos-*` customer **on a driver runbook**. Any other session (an install's, a named customer's, a `fos-*` customer's session an admin paired on another runbook) answers `404 no such session`, the same as an id nobody holds. |
| every other route, including ones that do not exist | `401 unauthorized`, as for a made-up token |

- The driver may not send the `screenshot` op (`403`). No FounderOS tool takes
  one, and a screenshot shows more of the founder's screen than a tool needs.
- If both secrets were ever set to one value, the admin check runs first, so
  the admin bearer is never narrowed.
- `test/autopilot-driver.test.mjs` holds the proofs: a table over every route
  in `router.ts`, non-fos customers, other runbooks, other owners' sessions,
  an unset secret.

### `extra_hosts`

A runbook file fixes the vendor sites. A FounderOS session also needs the
founder's own site and blog, which differ per venture, so
`POST /autopilot/sessions` takes `extra_hosts` and merges it into **that
session's** allowlist (the pair reply, the session list and the journal line
all show the merged list; the runbook and the customer's next session do not
change).

- At most 5 entries. Each is a bare lowercase hostname with two or more
  labels and an alphabetic (or punycode) top-level label: no scheme, port,
  path, wildcard, IP address, `localhost` or reserved name (`.local`,
  `.internal`, `.test` and the like). An entry matches its subdomains, like
  every allowlist entry, so a shared suffix such as `co.uk` or `com.au` is
  refused too. That last check is a short list of reused second-level labels,
  not a public suffix list.
- Only the two driver runbooks accept it, from either bearer. `extra_hosts`
  on any other runbook is `400`, so no existing runbook's allowlist can be
  widened.

- **Secrets.** A `save_secret` reply's value is held in the DO's storage for at
  most 5 minutes and leaves only through the secret route, once. The cmd reply
  says `captured`. Every other reply passes the redactor, which includes held
  values and Google API key shapes, so a snapshot of a page showing the key
  does not carry it.
- **Journal.** Every labelled command, pairing, connect, disconnect and secret
  capture is a `note` row with `step_name = autopilot` in that install's
  journal, through `InstallDO.autopilotNote`. For an autopilot-only customer
  the same lines go to the relay's `ap_journal` table (last 1000 kept) and
  read back through `GET /autopilot/sessions?customer=`.
- **Autopilot-only customers.** For someone already installed who needs a
  browser session (a Google Cloud key, say), use `POST /autopilot/sessions`,
  not `POST /installs`. It creates no InstallDO, no registry row, no Discord
  channel, homework or alarms: the relay has no Discord client, so it cannot
  post. The customer is a row in `ap_customer` keyed by name; asking again for
  the same name reuses it. Its `apcu_` id sits where an install id would in
  `ap_code` and `ap_session`, and never matches the install routes.
- **Refs.** A `backendNodeId` in cdp params, and a `save_secret` `ref`, may
  arrive as `2378`, `"2378"` or `"[2378]"`; the relay forwards the integer.
  Anything that is not a positive int32 is refused with 400, and the
  extension refuses a non-integer again.
- **Screenshots, clear and bot checks.** Ops `screenshot`, `clear` (needs a
  `ref`) and `challenge` run whole inside the extension (see
  `chrome-ext/README.md`). A screenshot's journal line is fixed ("Took a
  screenshot of the tab") whatever label the driver sends. Its reply must be
  a base64 JPEG of at most 1.2 MB; only `mime`, `width`, `height`, `masked`
  and `data` pass. The image skips the text redactor, whose 64-character token
  pattern would cut into base64; the extension paints over fields and
  credential-shaped text before the image leaves the browser.
- **Teardown.** Socket close or error deletes the session, its token hash,
  held secrets and pending commands. Pairings whose socket never opens are
  swept after 10 minutes.

## Not built yet (TODO stubs in the code)

- **Runbook agent** (build step 5): per-step `claude -p` runs with `exec` as the only tool. `startRun` currently escalates to a human, and `chargeSpend` / `finish` are ready for it.
- **Key form, vault half**: the form (`src/keyform.ts`) writes env files on the box; writing into the box's Vaultwarden instead, and ticking homework, is still to do.
- **Agent repo trigger**: nothing calls `provisionAgentRepo` on its own yet. The runbook agent should call it after vault hydration puts `GITHUB_PAT` on the box; until then an admin calls `POST /installs/:id/agent-repo`.

## Secrets

The secret set is closed. Customer secrets live in per-install DO storage, never in Worker secrets.

| Name | Use |
|---|---|
| `DISCORD_INSTALLER_BOT_TOKEN` | Installer bot. Needs Manage Channels and Manage Roles in the guild (writing permission overwrites needs Manage Roles), plus View Channel, Send Messages, Read Message History and Create Invite (for the per-install invite). |
| `DISCORD_GUILD_ID` | Guild the install channels live in. |
| `DISCORD_ESCALATION_CHANNEL_ID` | `#installer-escalations`. |
| `ANTHROPIC_API_KEY` | Installer-only key so spend is visible. Unused until the runbook agent lands. |
| `INSTALLER_SITE_SECRET` | Bearer shared with the Behalfbot-site Vercel app. |
| `INSTALLER_ADMIN_SECRET` | Bearer for the admin routes and the journal link. |

| `AUTOPILOT_DRIVER_SECRET` | Optional. Bearer for the FounderOS executor shim, limited as described under "The FounderOS driver bearer". The same value is set on `behalfbot-executor`. Unset means no driver bearer exists. |

`OPERATOR_GITHUB_LOGIN` is a plain var in `wrangler.jsonc`, not a secret: the
GitHub login invited to each agent's repo. Unset means `jacketyjax`.

`OPERATOR_DISCORD_IDS` is a plain var in `wrangler.jsonc`, not a secret:
comma-separated Discord user ids added to every new install channel. Empty
means no operators beyond the bot. Set it in `wrangler.jsonc` before a deploy.

Mint the bearers fresh (32+ random bytes each, never one value for two of
them) and store them in Vaultwarden. The driver bearer goes in as
`behalfbot-autopilot-driver-secret`.

## Develop

```bash
cd cloudflare/installer
npm install
npm run typecheck
npm test          # node --test, no network: Discord and the container are faked
```

Needs Node 23.6 or newer: the tests import `.ts` files directly (type stripping) and back the DO SQLite with `node:sqlite`, so the real schema runs. Verified on Node 26.

## Deploy (Sean's approval required)

```bash
export CLOUDFLARE_API_TOKEN=...      # "behalfbot-fable-cf-containers" in Vaultwarden
npx wrangler whoami                  # must show account 8a119b24123c444dddea567ffde1a405
for s in DISCORD_INSTALLER_BOT_TOKEN DISCORD_GUILD_ID DISCORD_ESCALATION_CHANNEL_ID \
         ANTHROPIC_API_KEY INSTALLER_SITE_SECRET INSTALLER_ADMIN_SECRET; do
  npx wrangler secret put "$s"
done
./deploy.sh                          # typecheck + tests, then wrangler deploy
curl -s https://behalfbot-installer.<subdomain>.workers.dev/healthz
```

Adding the FounderOS driver bearer (after the PR that introduced it merges;
installer first, then the executor, so the executor never holds a bearer the
relay does not know):

```bash
# Mint 32+ random bytes into Vaultwarden (behalfbot-autopilot-driver-secret) first.
npx wrangler secret put AUTOPILOT_DRIVER_SECRET     # in cloudflare/installer
./deploy.sh                                         # the new ap_code / ap_session columns are added on first request
# then cloudflare/executor: same secret name, same value, and its deploy.sh
```

Check after that deploy, with the driver bearer: `GET /installs?status=all`
answers 401, `POST /autopilot/sessions {"customer":"Chelsea","runbook":"google-places"}`
answers 403, and `POST /autopilot/sessions {"customer":"fos-deploy-check","runbook":"fos-read-substack-stats"}`
answers 201 (the unused code lapses in 10 minutes).

Columns added since the first deploy (`host` and `invite_url` on `install` and
`install_index`) are added with `ALTER TABLE` the first time each Durable
Object starts on the new code; existing rows keep their values and read
`host` as null.

End-to-end check after a deploy: create an admin install, `PUT` a test
project's Hetzner token, `POST /installs/:id/hetzner-server`, then
`POST /installs/:id/probe` with `true` and `uname`. Close with
`POST /installs/:id/close` and delete the test server through the Hetzner API
yourself: the Worker never deletes servers.
