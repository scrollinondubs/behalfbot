// One install's state machine. InstallDO (index.ts) is a thin shell around
// this so the node tests can drive it with node:sqlite, a Map and a fake
// fetch. Everything that writes to the journal or to Discord goes through
// appendJournal / say, which redact first.

import { DiscordClient, DiscordError, channelName, parseOperatorIds } from './discord.ts'
import { Redactor } from './redact.ts'
import {
  allGreen,
  capBreach,
  gcBase,
  gcDecision,
  startDecision,
  HOUR,
  RECHECK_EVERY,
  WALL_CLOCK_CAP,
  type HomeworkState,
} from './rules.ts'
import {
  gatingHomework,
  ADVISORY_HOMEWORK,
  ADDED_INSTALL_COLUMNS,
  addColumns,
  homeworkFor,
  HOMEWORK_LABELS,
  INSTALL_DDL,
  type FollowupRow,
  type InstallListing,
  type InstallRow,
  type InstallStatus,
  type JournalKind,
} from './schema.ts'
import { cloudInitWithHostKey, HetznerClient, IMAGE, serverName } from './hetzner.ts'
import { fingerprintOf, generateEd25519, generateInstallKey, keyComment } from './sshkey.ts'
import { assertPinned, SshTransport, type RunOpts, type RunResult } from './transport.ts'
import type { CreatePayload } from './payload.ts'
import { KEY_ITEMS, KEYFORM_TTL_S, renderKeyForm, writeEnvCommand, type KeyFormState } from './keyform.ts'
import { renderSealedForm, sha256Hex, SEALED_TTL_S, type BoxKey, type SealedBlob, type SealedFormState } from './sealed.ts'
import type { FollowupCreate, FollowupPatch } from './followups.ts'
import type { FetchLike, InstallerSecrets, InstallerVars, KvLike, Reply, SqlLike } from './types.ts'

// Hetzner images log in as root. TODO(runbook): switch to a sudo user once
// the runbook creates one, and key removal follows whichever user we use.
const SSH_USER = 'root'

const K = {
  privateKey: 'ssh_private_key',
  publicKey: 'ssh_public_key',
  // Hard requirement 3: held here only until the vault on the box is up,
  // then written there and deleted. TODO(key-form): the key form sets it.
  hetznerToken: 'hetzner_token',
  origin: 'origin',
  discordUsername: 'discord_username',
  variant: 'variant',
  runStartedAt: 'run_started_at',
  gcEligibleSince: 'gc_eligible_since',
  gcRetryAfter: 'gc_retry_after',
  startNextCheck: 'start_next_check',
  startMissPosted: 'start_miss_posted',
  startChecks: 'start_checks',
  hetznerServerId: 'hetzner_server_id',
  // Set while the customer has no member overwrite on the channel (bot-only
  // create, or the overwrite was refused). Each alarm tick retries.
  customerAccessPending: 'customer_access_pending',
  // Set on channels created by this code, so installs that predate the
  // invite are not handed one (or a retry loop) after a deploy.
  inviteWanted: 'invite_wanted',
  inviteFailLogged: 'invite_fail_logged',
  customerAccessFailLogged: 'customer_access_fail_logged',
  keyForm: 'key_form',
  // Sealed key form (sealed.ts): the box's public key and fetch token hash,
  // the open form, and the ciphertext blobs waiting for the box.
  boxKey: 'box_key',
  sealedForm: 'sealed_form',
  sealedBlobs: 'sealed_blobs',
} as const

// Posted once at the slot of an admin install, which a person runs live.
export const ADMIN_START_MESSAGE = "It's install time. Jax will be with you here in a moment."

// Fixed probes for the admin probe route. Arbitrary commands only ever come
// from the runbook agent, never over HTTP.
export const PROBES = ['true', 'uname', 'installer_key_present', 'operator_key'] as const

// The operator's (Jax's) own key for hand-run installs, until the runbook
// agent does the chassis install through the Worker. Public, fixed in code:
// the route takes no key from the caller. Removed by the same close step only
// if added to removeKeyCommand; until then the operator removes it at handoff.
export const OPERATOR_SSH_PUBKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKgikqxuzGMhuP6bOXVOOeK9i5dzbHMXRJyno0CILLV9 jax-installs'
export type Probe = (typeof PROBES)[number]

// Hetzner Cloud tokens are 64 alphanumerics; anything else is a paste error.
const HETZNER_TOKEN_RE = /^[A-Za-z0-9]{64}$/

const ITEM_RE = /^[a-z][a-z0-9_]{1,39}$/

// The chassis container on a managed install (docker-compose.yml
// container_name). The agent repo step runs inside it, as the install user.
export const CHASSIS_CONTAINER = 'behalfbot'
export const DEFAULT_OPERATOR_GITHUB_LOGIN = 'jacketyjax'
const GH_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const REPO_NAME_RE = /^behalfbot-[a-z0-9][a-z0-9-]{0,48}$/

// behalfbot-<first name> when the customer has one, else the install id.
export function agentRepoName(r: Pick<InstallRow, 'install_id' | 'customer_name'>): string {
  const first = (r.customer_name ?? '').trim().split(/\s+/)[0] ?? ''
  const slug = first.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30)
  const name = `behalfbot-${slug || r.install_id.replace(/^inst_/, '').toLowerCase()}`
  return name.slice(0, 59).replace(/-+$/, '')
}

// A fixed command: both values are checked against strict patterns before
// they reach it, and the token never does. The script finds GITHUB_PAT in the
// container's own env or the install's .env files.
export function agentRepoCommand(operatorLogin: string, repoName: string): string {
  if (!GH_LOGIN_RE.test(operatorLogin)) throw new Error('refusing: OPERATOR_GITHUB_LOGIN is not a GitHub login')
  if (!REPO_NAME_RE.test(repoName)) throw new Error('refusing: bad agent repo name')
  const find =
    'for d in /app/customer/state/chassis-root /app/chassis; do if [ -x "$d/scripts/provision-agent-repo.sh" ]; then exec "$d/scripts/provision-agent-repo.sh"; fi; done; ' +
    'echo "{\\"status\\":\\"error\\",\\"stage\\":\\"script\\",\\"error\\":\\"provision-agent-repo.sh is not in the chassis container: update the chassis first\\"}"'
  return `docker exec -e OPERATOR_GITHUB_LOGIN=${operatorLogin} -e AGENT_REPO_NAME=${repoName} ${CHASSIS_CONTAINER} sh -c '${find}'`
}

export interface InstallDeps {
  sql: SqlLike
  kv: KvLike
  env: InstallerSecrets & InstallerVars
  fetch: FetchLike
  now: () => number
  setAlarm: (atMs: number | null) => Promise<void>
  // Forwards a request to this install's SSH container instance.
  sendToBox: (installId: string, req: Request) => Promise<Response>
  // Pushes this install's listing row to the registry (GET /installs).
  sync: (listing: InstallListing) => Promise<void>
  // Pushes this install's whole followup set to the registry (GET /followups).
  syncFollowups: (installId: string, rows: FollowupRow[]) => Promise<void>
}

interface JournalOpts {
  step?: number
  stepName?: string
  attempt?: number
  exitCode?: number | null
  costCents?: number | null
}

interface EscalateOpts {
  step?: number
  stepName?: string
  attempts?: number
  customerNeeded?: boolean
}

export class InstallCore {
  private readonly d: InstallDeps
  private discordClient: DiscordClient | null = null
  private inflightInit: Promise<Reply> | null = null
  // Values that went to the box over stdin while this DO instance has been
  // alive. Redacted from anything written afterwards, not just that run.
  private readonly sessionSecrets: string[] = []
  private syncChain: Promise<void> = Promise.resolve()

  constructor(d: InstallDeps) {
    this.d = d
    for (const ddl of INSTALL_DDL) d.sql.exec(ddl)
    addColumns(d.sql, ADDED_INSTALL_COLUMNS)
  }

  private nowS(): number {
    return Math.floor(this.d.now() / 1000)
  }

  private discord(): DiscordClient {
    if (!this.discordClient) {
      this.discordClient = new DiscordClient({
        token: this.d.env.DISCORD_INSTALLER_BOT_TOKEN,
        guildId: this.d.env.DISCORD_GUILD_ID,
        fetch: this.d.fetch,
      })
    }
    return this.discordClient
  }

  row(): InstallRow | null {
    return (this.d.sql.exec('SELECT * FROM install LIMIT 1').toArray()[0] as InstallRow | undefined) ?? null
  }

  private requireRow(): InstallRow {
    const r = this.row()
    if (!r) throw new Error('install not initialised')
    return r
  }

  private update(fields: Partial<InstallRow>): void {
    const keys = Object.keys(fields)
    const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ')
    const vals = keys.map((k) => (fields as Record<string, unknown>)[k] ?? null)
    this.d.sql.exec(`UPDATE install SET ${sets}`, ...vals, this.nowS())
    this.queueSync()
  }

  private queueSync(): void {
    const r = this.row()
    if (!r) return
    const listing: InstallListing = {
      install_id: r.install_id,
      source: r.source,
      purchase_id: r.purchase_id,
      customer_name: r.customer_name,
      discord_user_id: r.discord_user_id,
      channel_id: r.channel_id,
      status: r.status,
      scheduled_at: r.scheduled_at,
      host: r.host,
      invite_url: r.invite_url,
    }
    // A failed push leaves the listing stale until the next change; the
    // install row itself is unaffected.
    this.syncChain = this.syncChain.then(() => this.d.sync(listing)).catch(() => {})
  }

  // Every public entry point awaits this before returning so the registry
  // copy is current when the request or alarm ends.
  async flush(): Promise<void> {
    await this.syncChain
  }

  private homework(): { item: string; state: HomeworkState }[] {
    return this.d.sql.exec('SELECT item, state FROM homework ORDER BY rowid').toArray() as { item: string; state: HomeworkState }[]
  }

  // ---- redaction choke points ------------------------------------------

  private async redactor(): Promise<Redactor> {
    const r = new Redactor()
    r.add(await this.d.kv.get<string>(K.privateKey))
    r.add(await this.d.kv.get<string>(K.hetznerToken))
    for (const s of this.sessionSecrets) r.add(s)
    return r
  }

  async appendJournal(kind: JournalKind, body: string, o: JournalOpts = {}): Promise<void> {
    const red = await this.redactor()
    const installId = this.row()?.install_id ?? 'unknown'
    this.d.sql.exec(
      'INSERT INTO journal (install_id, step, step_name, attempt, kind, body, exit_code, cost_usd_cents, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      installId,
      o.step ?? 0,
      red.redact(o.stepName ?? 'lifecycle'),
      o.attempt ?? 0,
      kind,
      red.redact(body),
      o.exitCode ?? null,
      o.costCents ?? null,
      this.nowS(),
    )
  }

  private async say(channelId: string | null, text: string, mention: string[] = []): Promise<boolean> {
    if (!channelId) return false
    const red = await this.redactor()
    try {
      await this.discord().postMessage(channelId, red.redact(text), mention)
      return true
    } catch (e) {
      await this.appendJournal('note', `discord post to ${channelId} failed: ${errText(e)}`)
      return false
    }
  }

  // ---- POST /installs ----------------------------------------------------

  async init(p: CreatePayload, installId: string, origin: string): Promise<Reply> {
    // Two POSTs for the same purchase can reach this DO at once; the second
    // waits for the first rather than creating a second channel.
    if (this.inflightInit) return this.inflightInit
    this.inflightInit = this.doInit(p, installId, origin).finally(async () => {
      this.inflightInit = null
      await this.flush()
    })
    return this.inflightInit
  }

  private async doInit(p: CreatePayload, installId: string, origin: string): Promise<Reply> {
    let row = this.row()
    if (!row) {
      const now = this.nowS()
      this.d.sql.exec(
        `INSERT INTO install (install_id, source, purchase_id, customer_name, customer_email, discord_user_id, channel_id,
          status, scheduled_at, created_at, updated_at, host) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        installId,
        p.source,
        p.purchase_id,
        p.customer_name,
        p.customer_email,
        p.discord_user_id,
        p.scheduled_at === null ? 'homework' : 'scheduled',
        p.scheduled_at,
        now,
        now,
        p.host,
      )
      for (const item of homeworkFor(p.host)) {
        this.d.sql.exec("INSERT INTO homework (install_id, item, state, updated_at) VALUES (?, ?, 'pending', ?)", installId, item, now)
      }
      await this.d.kv.put(K.origin, origin)
      if (p.discord_username) await this.d.kv.put(K.discordUsername, p.discord_username)
      if (p.variant) await this.d.kv.put(K.variant, p.variant)
      const key = await generateInstallKey(installId)
      await this.d.kv.put(K.privateKey, key.privateKeyPem)
      await this.d.kv.put(K.publicKey, key.publicKey)
      await this.appendJournal('note', `install created from ${p.source}${p.purchase_id ? ` purchase ${p.purchase_id}` : ''} on ${p.host}; per-install ed25519 key generated`)
      row = this.requireRow()
    }
    if (row.install_id !== installId) return { status: 409, body: { error: 'install_id mismatch' } }
    if (row.channel_id) return { status: 200, body: { install_id: row.install_id, channel_id: row.channel_id, invite_url: row.invite_url } }

    // Channel creation is retried on every repeat POST until it succeeds.
    try {
      let customerId = row.discord_user_id
      const username = await this.d.kv.get<string>(K.discordUsername)
      if (!customerId && username) {
        try {
          customerId = await this.discord().findMemberByUsername(username)
          if (customerId) this.update({ discord_user_id: customerId })
        } catch (e) {
          await this.appendJournal('note', `could not look up Discord user ${username}, creating the channel bot-only: ${errText(e)}`)
        }
      }
      const name = channelName(row.customer_name ?? username ?? 'customer')
      const operators = parseOperatorIds(this.d.env.OPERATOR_DISCORD_IDS)
      let channelId: string
      let customerIn = customerId !== null
      try {
        channelId = await this.discord().createPrivateChannel(name, customerId, operators)
      } catch (e) {
        // A member overwrite for someone Discord will not take (not in the
        // guild yet, a mistyped operator id) must not block the channel:
        // create it bot-only, then add each member on its own.
        const refused = e instanceof DiscordError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403 && e.status !== 429
        if (!refused || (!customerId && operators.length === 0)) throw e
        await this.appendJournal('note', `channel create with member overwrites refused, creating it bot-only: ${errText(e)}`)
        channelId = await this.discord().createPrivateChannel(name, null)
        customerIn = false
        for (const op of operators) {
          await this.discord()
            .allowMember(channelId, op)
            .catch((err) => this.appendJournal('note', `could not add operator ${op} to channel ${channelId}: ${errText(err)}`))
        }
      }
      this.update({ channel_id: channelId })
      await this.d.kv.put(K.inviteWanted, true)
      if (!customerIn) await this.d.kv.put(K.customerAccessPending, true)
      await this.appendJournal(
        'note',
        `created private channel ${channelId}${operators.length ? ` with ${operators.length} operator(s)` : ''}${customerIn ? '' : ' (customer not on the channel yet: retried on each alarm tick)'}`,
      )
      await this.postWelcome()
    } catch (e) {
      await this.appendJournal('note', `channel create failed, will retry on the next POST: ${errText(e)}`)
      return { status: 502, body: { error: 'discord_unavailable', install_id: installId } }
    }
    await this.repairChannel()
    await this.arm()
    const r = this.requireRow()
    return { status: 201, body: { install_id: r.install_id, channel_id: r.channel_id, invite_url: r.invite_url } }
  }

  // Work on the channel that may fail and is retried on each alarm tick: the
  // single-use invite, and the customer's member overwrite. Each failure is
  // journaled once until it succeeds; each success once.
  private async repairChannel(): Promise<void> {
    const r = this.row()
    if (!r || !r.channel_id || r.status === 'closed') return
    if (!r.invite_url && (await this.d.kv.get<boolean>(K.inviteWanted))) {
      try {
        const url = await this.discord().createInvite(r.channel_id)
        this.update({ invite_url: url })
        await this.d.kv.delete(K.inviteFailLogged)
        await this.appendJournal('note', 'created a single-use invite to the channel (7 days)')
      } catch (e) {
        if (!(await this.d.kv.get<boolean>(K.inviteFailLogged))) {
          await this.d.kv.put(K.inviteFailLogged, true)
          await this.appendJournal('note', `invite create failed, retrying on each alarm tick: ${errText(e)}`)
        }
      }
    }
    if (!(await this.d.kv.get<boolean>(K.customerAccessPending))) return
    let customerId = r.discord_user_id
    const username = await this.d.kv.get<string>(K.discordUsername)
    if (!customerId && username) {
      try {
        customerId = await this.discord().findMemberByUsername(username)
        if (customerId) this.update({ discord_user_id: customerId })
      } catch {
        // Retried on the next tick.
      }
    }
    if (!customerId) return
    try {
      await this.discord().allowMember(r.channel_id, customerId)
      await this.d.kv.delete(K.customerAccessPending)
      await this.d.kv.delete(K.customerAccessFailLogged)
      await this.appendJournal('note', `customer ${customerId} added to channel ${r.channel_id}`)
    } catch (e) {
      if (!(await this.d.kv.get<boolean>(K.customerAccessFailLogged))) {
        await this.d.kv.put(K.customerAccessFailLogged, true)
        await this.appendJournal('note', `could not add customer ${customerId} to the channel yet, retrying on each alarm tick: ${errText(e)}`)
      }
    }
  }

  private async repairsPending(r: InstallRow): Promise<boolean> {
    if (!r.channel_id || r.status === 'closed') return false
    if (!r.invite_url && (await this.d.kv.get<boolean>(K.inviteWanted))) return true
    return !!(await this.d.kv.get<boolean>(K.customerAccessPending))
  }

  private homeworkLines(): string {
    return this.homework()
      .map((h) => `${h.state === 'green' ? '✓' : '○'} ${HOMEWORK_LABELS[h.item] ?? h.item}`)
      .join('\n')
  }

  private async postWelcome(): Promise<void> {
    const r = this.requireRow()
    const first = (r.customer_name ?? '').trim().split(/\s+/)[0]
    const hello = r.discord_user_id ? `Hi <@${r.discord_user_id}>.` : first ? `Hi ${first}.` : 'Hi.'
    const slot = r.scheduled_at
      ? `Your install is booked for <t:${r.scheduled_at}:F>.`
      : "Your install slot isn't confirmed yet. I'll post here when it is."
    // TODO(key-form): link the per-install homework and key page here.
    await this.say(
      r.channel_id,
      `${hello} This is your private install channel. ${slot}\n\nBefore then, please finish these:\n${this.homeworkLines()}\n\nI'll tick each one off here as it's done.`,
      r.discord_user_id ? [r.discord_user_id] : [],
    )
  }

  // ---- PATCH /installs/:id ----------------------------------------------

  async patchSchedule(scheduledAt: number): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    // needs_human counts as "before it starts" when no run ever began, e.g.
    // homework was still missing at the slot and the customer rebooks.
    const started = (await this.d.kv.get<number>(K.runStartedAt)) != null
    const reschedulable = r.status === 'homework' || r.status === 'scheduled' || (r.status === 'needs_human' && !started)
    if (!reschedulable) {
      return { status: 409, body: { error: `install is ${r.status}; the slot can only change before the run starts` } }
    }
    this.update({ scheduled_at: scheduledAt, status: 'scheduled' })
    await this.d.kv.delete(K.startNextCheck)
    await this.d.kv.delete(K.startMissPosted)
    await this.d.kv.delete(K.startChecks)
    await this.appendJournal('note', `slot set to ${new Date(scheduledAt * 1000).toISOString()}`)
    await this.say(r.channel_id, `Your install is booked for <t:${scheduledAt}:F>.`)
    await this.arm()
    await this.flush()
    return { status: 200, body: { install_id: r.install_id, channel_id: r.channel_id, scheduled_at: scheduledAt } }
  }

  // ---- admin -------------------------------------------------------------

  async setHomework(item: string, state: HomeworkState): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (!ITEM_RE.test(item) || (state !== 'pending' && state !== 'green')) return { status: 400, body: { error: 'bad item or state' } }
    this.d.sql.exec(
      'INSERT INTO homework (install_id, item, state, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (install_id, item) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at',
      r.install_id,
      item,
      state,
      this.nowS(),
    )
    await this.appendJournal('note', `homework ${item} -> ${state}`)
    if (state === 'green') {
      const done = !ADVISORY_HOMEWORK.has(item) && allGreen(gatingHomework(this.homework()).map((h) => h.state))
      await this.say(r.channel_id, `✓ ${HOMEWORK_LABELS[item] ?? item}${done ? "\n\nThat's the last one. Homework's done." : ''}`)
    }
    return { status: 200, body: { install_id: r.install_id, homework: this.homework() } }
  }

  // Stub for build step 5: the Hetzner step will call this after it creates
  // the server. Until then an admin passes the values in by hand.
  async pinServer(serverIp: string, hostKeyFp: string): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    try {
      assertPinned({ serverIp, hostKeyFp })
    } catch (e) {
      return { status: 400, body: { error: errText(e) } }
    }
    if (r.server_ip && (r.server_ip !== serverIp || r.host_key_fp !== hostKeyFp)) {
      return { status: 409, body: { error: 'a different server is already pinned for this install' } }
    }
    this.update({ server_ip: serverIp, host_key_fp: hostKeyFp })
    await this.appendJournal('note', `server pinned: ${serverIp} ${hostKeyFp}`)
    await this.flush()
    return { status: 200, body: { install_id: r.install_id, server_ip: serverIp, host_key_fp: hostKeyFp, public_key: await this.d.kv.get<string>(K.publicKey) } }
  }

  // ---- customer secrets and the server ----------------------------------

  // Stand-in for the key form (build step 4). Hard requirement 3: the token
  // lives only in this DO's storage. TODO(key-form): once the box vault is
  // up, write it there over stdin and delete it here; until then close
  // deletes it.
  async setHetznerToken(token: string): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    if (!HETZNER_TOKEN_RE.test(token)) return { status: 400, body: { error: 'that does not look like a Hetzner Cloud API token' } }
    await this.d.kv.put(K.hetznerToken, token)
    await this.appendJournal('note', 'Hetzner project token saved (value never logged)', { stepName: 'secrets' })
    // Only installs created before the homework split have this item; on newer
    // ones setHomework would add it back as a new row.
    if (this.homework().some((h) => h.item === 'hetzner_token')) await this.setHomework('hetzner_token', 'green')
    return { status: 200, body: { install_id: r.install_id, saved: true } }
  }

  // ---- key form (src/keyform.ts) ----------------------------------------

  async keyFormCreate(user: string, items: string[]): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    if (this.d.env.KEYFORM_PLAINTEXT === 'off' && items.some((i) => KEY_ITEMS[i].env !== 'hetzner')) {
      return { status: 409, body: { error: 'the plaintext key form is off for box keys (KEYFORM_PLAINTEXT=off): use POST /installs/:id/sealed-form' } }
    }
    const token = randomToken()
    const st: KeyFormState = { token, user, items, saved: [], expires_at: Math.floor(this.d.now() / 1000) + KEYFORM_TTL_S }
    await this.d.kv.put(K.keyForm, st)
    await this.appendJournal('note', `key form link minted for ${items.join(', ')} (user ${user})`, { stepName: 'secrets' })
    const origin = (await this.d.kv.get<string>(K.origin)) ?? ''
    return { status: 200, body: { install_id: r.install_id, url: `${origin}/k/${r.install_id}/${token}`, expires_at: st.expires_at } }
  }

  private async keyFormState(token: string): Promise<KeyFormState | null> {
    const st = await this.d.kv.get<KeyFormState>(K.keyForm)
    if (!st || typeof token !== 'string' || token.length !== st.token.length) return null
    let diff = 0
    for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ st.token.charCodeAt(i)
    if (diff !== 0 || Math.floor(this.d.now() / 1000) > st.expires_at) return null
    return st
  }

  async keyFormPage(token: string): Promise<Reply> {
    const r = this.row()
    const st = await this.keyFormState(token)
    if (!r || !st || r.status === 'closed') return { status: 404, body: { html: 'This link has expired or is not valid. Ask Jax in your install channel for a new one.' } }
    return { status: 200, body: { html: renderKeyForm(r.customer_name ?? "your", st) } }
  }

  async keyFormSubmit(token: string, values: Record<string, string>): Promise<Reply> {
    const r = this.row()
    const st = await this.keyFormState(token)
    if (!r || !st || r.status === 'closed') return { status: 404, body: { html: 'This link has expired or is not valid. Ask Jax in your install channel for a new one.' } }
    const notes: Record<string, string> = {}
    for (const id of st.items) {
      const v = (values[id] ?? '').trim()
      if (!v) continue
      const it = KEY_ITEMS[id]
      if (!it.re.test(v)) {
        notes[id] = "That doesn't look like the right kind of key. Check you copied all of it and try again."
        continue
      }
      try {
        if (it.env === 'hetzner') {
          const res = await this.setHetznerToken(v)
          if (res.status !== 200) throw new Error(String((res.body as { error?: string }).error ?? res.status))
        } else {
          if (!r.server_ip) throw new Error('your server is not up yet')
          const res = await this.exec(0, `keyform:${id}`, 1, writeEnvCommand(st.user, it), { stdin: new TextEncoder().encode(v) })
          if (res.code !== 0) throw new Error(`exit ${res.code}`)
        }
        if (!st.saved.includes(id)) st.saved.push(id)
        await this.appendJournal('note', `key form: ${id} saved (value never logged)`, { stepName: 'secrets' })
      } catch (e) {
        notes[id] = 'Saving this one failed on our side. Jax has been told; try again in a minute.'
        await this.appendJournal('note', `key form: ${id} failed: ${errText(e)}`, { stepName: 'secrets' })
      }
    }
    await this.d.kv.put(K.keyForm, st)
    return { status: 200, body: { html: renderKeyForm(r.customer_name ?? "your", st, notes) } }
  }

  // ---- sealed key form (src/sealed.ts) ------------------------------------

  // Admin-only. The operator copies the public half and the token hash from
  // `key-intake.py init` on the box; the token itself never leaves the box.
  // Replacing a key voids any open sealed form and every stored blob, since
  // both were made for the old key.
  async boxKeyPut(k: { spki_b64: string; fp: string; token_sha256: string }): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    const prev = await this.d.kv.get<BoxKey>(K.boxKey)
    if (prev && prev.spki_b64 === k.spki_b64 && prev.token_sha256 === k.token_sha256) {
      return { status: 200, body: { install_id: r.install_id, fp: prev.fp, replaced: false } }
    }
    const box: BoxKey = { ...k, registered_at: this.nowS() }
    await this.d.kv.put(K.boxKey, box)
    if (prev) {
      await this.d.kv.delete(K.sealedForm)
      await this.d.kv.delete(K.sealedBlobs)
    }
    await this.appendJournal('note', `box key ${prev ? `replaced (was ${prev.fp}; open sealed form and stored blobs voided)` : 'registered'}: ${k.fp}`, { stepName: 'secrets' })
    return { status: 200, body: { install_id: r.install_id, fp: k.fp, replaced: !!prev } }
  }

  async sealedFormCreate(items: string[]): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    const box = await this.d.kv.get<BoxKey>(K.boxKey)
    if (!box) return { status: 409, body: { error: 'no box key registered: run key-intake.py init on the box, then PUT /installs/:id/box-key' } }
    const st: SealedFormState = { token: randomToken(), items, expires_at: this.nowS() + SEALED_TTL_S }
    await this.d.kv.put(K.sealedForm, st)
    await this.appendJournal('note', `sealed key form link minted for ${items.join(', ')} (box key ${box.fp})`, { stepName: 'secrets' })
    const origin = (await this.d.kv.get<string>(K.origin)) ?? ''
    return { status: 200, body: { install_id: r.install_id, url: `${origin}/s/${r.install_id}/${st.token}`, expires_at: st.expires_at, box_key_fp: box.fp } }
  }

  private async sealedFormState(token: string): Promise<SealedFormState | null> {
    const st = await this.d.kv.get<SealedFormState>(K.sealedForm)
    if (!st || !sameString(token, st.token) || this.nowS() > st.expires_at) return null
    return st
  }

  async sealedFormPage(token: string, nonce: string): Promise<Reply> {
    const r = this.row()
    const st = await this.sealedFormState(token)
    const box = await this.d.kv.get<BoxKey>(K.boxKey)
    if (!r || !st || !box || r.status === 'closed') return { status: 404, body: { html: LINK_GONE } }
    return { status: 200, body: { html: renderSealedForm(r.customer_name ?? 'your', r.install_id, st, box, nonce) } }
  }

  // Single use: the first accepted submit consumes the link. Ciphertext only;
  // a newer blob for an item replaces the older one.
  async sealedFormSubmit(token: string, sealed: Record<string, string>): Promise<Reply> {
    const r = this.row()
    const st = await this.sealedFormState(token)
    if (!r || !st || r.status === 'closed') return { status: 404, body: { error: 'this link has expired, been used, or is not valid' } }
    for (const item of Object.keys(sealed)) if (!st.items.includes(item)) return { status: 400, body: { error: `item ${item} is not on this form` } }
    const now = this.nowS()
    const kept = (await this.liveBlobs()).filter((b) => !(b.item in sealed))
    const added: SealedBlob[] = Object.entries(sealed).map(([item, ct]) => ({ id: `sb_${randomToken().slice(0, 16)}`, item, ct, stored_at: now, expires_at: now + SEALED_TTL_S }))
    await this.d.kv.put(K.sealedBlobs, [...kept, ...added])
    await this.d.kv.delete(K.sealedForm)
    await this.appendJournal('note', `sealed key form: stored ciphertext for ${Object.keys(sealed).join(', ')}; link used up`, { stepName: 'secrets' })
    return { status: 200, body: { stored: Object.keys(sealed) } }
  }

  private async liveBlobs(): Promise<SealedBlob[]> {
    const all = (await this.d.kv.get<SealedBlob[]>(K.sealedBlobs)) ?? []
    const now = this.nowS()
    const live = all.filter((b) => b.expires_at >= now)
    if (live.length !== all.length) {
      await this.d.kv.put(K.sealedBlobs, live)
      await this.appendJournal('note', `sealed blobs expired unfetched: ${all.filter((b) => b.expires_at < now).map((b) => b.item).join(', ')}`, { stepName: 'secrets' })
    }
    return live
  }

  private async boxTokenOk(presented: string): Promise<boolean> {
    const box = await this.d.kv.get<BoxKey>(K.boxKey)
    if (!box || !presented) return false
    return sameString(await sha256Hex(presented), box.token_sha256)
  }

  // The box's pull. Answers 401 for a wrong token and for an install with no
  // box key alike.
  async sealedFetch(presented: string): Promise<Reply> {
    const r = this.row()
    if (!r || !(await this.boxTokenOk(presented))) return { status: 401, body: { error: 'unauthorized' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    const blobs = await this.liveBlobs()
    return { status: 200, body: { install_id: r.install_id, blobs: blobs.map((b) => ({ id: b.id, item: b.item, ct: b.ct })) } }
  }

  // Deletes on ack, not on fetch, so an intake that dies half way retries.
  async sealedAck(presented: string, ids: string[]): Promise<Reply> {
    const r = this.row()
    if (!r || !(await this.boxTokenOk(presented))) return { status: 401, body: { error: 'unauthorized' } }
    const all = (await this.d.kv.get<SealedBlob[]>(K.sealedBlobs)) ?? []
    const gone = all.filter((b) => ids.includes(b.id))
    await this.d.kv.put(K.sealedBlobs, all.filter((b) => !ids.includes(b.id)))
    if (gone.length) await this.appendJournal('note', `box acked and Worker deleted sealed blobs: ${gone.map((b) => b.item).join(', ')}`, { stepName: 'secrets' })
    return { status: 200, body: { deleted: gone.map((b) => b.id) } }
  }

  // Creates the customer's server in their own Hetzner project. Our
  // per-install public key is injected through a project SSH key object
  // (which also stops Hetzner emailing a root password); that object is
  // removed again right after create. The host key comes from cloud-init
  // with a key pair generated here, so host_key_fp is pinned before the box
  // ever answers: verified by construction, not trust on first use.
  async createServer(): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    if (r.server_ip) return { status: 409, body: { error: 'a server is already pinned for this install', server_ip: r.server_ip } }
    const token = await this.d.kv.get<string>(K.hetznerToken)
    if (!token) return { status: 409, body: { error: 'no Hetzner token saved for this install' } }
    const publicKey = await this.d.kv.get<string>(K.publicKey)
    if (!publicKey) return { status: 409, body: { error: 'no installer key on record' } }

    const hz = new HetznerClient({ token, fetch: this.d.fetch })
    const jo = { stepName: 'server' }
    const hostKey = await generateEd25519(`host-${r.install_id}`)
    const hostFp = await fingerprintOf(hostKey.publicKey)
    let keyId: number
    try {
      keyId = await hz.createSshKey(keyComment(r.install_id), publicKey)
    } catch (e) {
      await this.appendJournal('note', `server create failed registering our key: ${errText(e)}`, jo)
      return { status: 502, body: { error: 'hetzner_error', detail: errText(e) } }
    }
    let server
    try {
      server = await hz.createServer({
        name: serverName(r.install_id),
        sshKeyId: keyId,
        userData: cloudInitWithHostKey(hostKey.privateKeyPem, hostKey.publicKey),
        labels: { 'behalfbot-installer': 'true', install: r.install_id.toLowerCase().replace(/_/g, '-') },
      })
    } catch (e) {
      await this.appendJournal('note', `server create failed: ${errText(e)}`, jo)
      await hz.deleteSshKey(keyId).catch(() => {})
      return { status: 502, body: { error: 'hetzner_error', detail: errText(e) } }
    }
    this.update({ server_ip: server.ipv4, host_key_fp: hostFp })
    await this.d.kv.put(K.hetznerServerId, server.id)
    await this.appendJournal(
      'note',
      `server ${server.id} (${server.name}) created: ${server.type} ${server.location} ${IMAGE}, ${server.ipv4}. Host key ${hostFp} pinned from the host key we put in cloud-init (no trust on first use).`,
      jo,
    )
    try {
      await hz.deleteSshKey(keyId)
    } catch (e) {
      await this.appendJournal('note', `could not remove our SSH key object ${keyId} from the Hetzner project: ${errText(e)}`, jo)
    }
    await this.flush()
    return { status: 201, body: { install_id: r.install_id, server_id: server.id, server_ip: server.ipv4, host_key_fp: hostFp } }
  }

  async probe(check: Probe): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    let cmd: string
    if (check === 'true') cmd = 'true'
    else if (check === 'uname') cmd = 'uname -a'
    else if (check === 'operator_key') {
      const blob = OPERATOR_SSH_PUBKEY.split(' ')[1]
      cmd = `grep -qF '${blob}' "$HOME/.ssh/authorized_keys" || echo '${OPERATOR_SSH_PUBKEY}' >> "$HOME/.ssh/authorized_keys"; grep -cF '${blob}' "$HOME/.ssh/authorized_keys"`
    } else {
      const blob = ((await this.d.kv.get<string>(K.publicKey)) ?? '').split(' ')[1] ?? ''
      cmd = `grep -cF '${blob}' "$HOME/.ssh/authorized_keys" || true`
    }
    try {
      const res = await this.exec(0, `probe:${check}`, 1, cmd)
      return { status: 200, body: { install_id: r.install_id, check, ...res } }
    } catch (e) {
      return { status: 502, body: { install_id: r.install_id, check, error: errText(e) } }
    }
  }

  async closeByAdmin(): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is already closed' } }
    await this.close('closed by admin')
    const after = this.requireRow()
    return { status: 200, body: { install_id: after.install_id, status: after.status } }
  }

  // One line from the browser autopilot relay (autopilot.ts).
  async autopilotNote(line: string): Promise<Reply> {
    if (!this.row()) return { status: 404, body: { error: 'not_found' } }
    await this.appendJournal('note', line.slice(0, 500), { stepName: 'autopilot' })
    return { status: 200, body: { ok: true } }
  }

  journalView(): Reply {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    const journal = this.d.sql.exec('SELECT * FROM journal ORDER BY seq').toArray()
    return { status: 200, body: { install: r, homework: this.homework(), journal } }
  }

  // ---- operator follow-ups ----------------------------------------------
  // Operator-only. Nothing below calls say(): a followup never reaches the
  // customer's channel. Closing an install leaves its followups in place.

  private followups(): FollowupRow[] {
    return this.d.sql.exec('SELECT * FROM install_followup ORDER BY id').toArray() as FollowupRow[]
  }

  private followup(id: number): FollowupRow | null {
    return (this.d.sql.exec('SELECT * FROM install_followup WHERE id = ?', id).toArray()[0] as FollowupRow | undefined) ?? null
  }

  private async pushFollowups(installId: string): Promise<boolean> {
    try {
      await this.d.syncFollowups(installId, this.followups())
      return true
    } catch (e) {
      await this.appendJournal('note', `followup index push failed; GET /followups is stale for this install until its next followup change: ${errText(e)}`, {
        stepName: 'followups',
      })
      return false
    }
  }

  listFollowups(): Reply {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    return { status: 200, body: { install_id: r.install_id, followups: this.followups() } }
  }

  async createFollowup(f: FollowupCreate): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    const now = this.nowS()
    const row = this.d.sql
      .exec(
        "INSERT INTO install_followup (install_id, due_at, kind, note, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?) RETURNING *",
        r.install_id,
        f.due_at,
        f.kind,
        f.note,
        now,
        now,
      )
      .toArray()[0] as FollowupRow
    const indexed = await this.pushFollowups(r.install_id)
    return { status: 201, body: { followup: row, indexed } }
  }

  async patchFollowup(id: number, p: FollowupPatch): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (!this.followup(id)) return { status: 404, body: { error: 'no such followup' } }
    const keys = Object.keys(p) as (keyof FollowupPatch)[]
    const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ')
    this.d.sql.exec(`UPDATE install_followup SET ${sets} WHERE id = ?`, ...keys.map((k) => p[k] ?? null), this.nowS(), id)
    const indexed = await this.pushFollowups(r.install_id)
    return { status: 200, body: { followup: this.followup(id), indexed } }
  }

  // ---- the agent's own repo ----------------------------------------------

  // Creates <agent>/behalfbot-<name> (private) with the agent's own token,
  // invites the operator, and pushes CUSTOMER_HOME as its first commit
  // (chassis/scripts/provision-agent-repo.sh). The token is already on the
  // box; this side never holds it. No token there yet: skipped and journaled,
  // not failed. TODO(runbook): the runbook agent calls this once hydration
  // has put GITHUB_PAT on the box; until then POST /installs/:id/agent-repo.
  async provisionAgentRepo(): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    if (!r.server_ip) return { status: 409, body: { error: 'no server pinned for this install' } }
    const jo = { stepName: 'agent_repo' }
    const operator = this.d.env.OPERATOR_GITHUB_LOGIN?.trim() || DEFAULT_OPERATOR_GITHUB_LOGIN
    let cmd: string
    try {
      cmd = agentRepoCommand(operator, agentRepoName(r))
    } catch (e) {
      await this.appendJournal('note', `agent repo not attempted: ${errText(e)}`, jo)
      return { status: 500, body: { error: errText(e) } }
    }
    let res: RunResult
    try {
      res = await this.exec(0, 'agent_repo', 1, cmd)
    } catch (e) {
      return { status: 502, body: { install_id: r.install_id, status: 'error', stage: 'transport', error: errText(e) } }
    }
    const out = lastJsonLine(res.stdout)
    if (!out || typeof out.status !== 'string') {
      await this.appendJournal('note', `agent repo: no result from the box (exit ${res.code})`, jo)
      return { status: 502, body: { install_id: r.install_id, status: 'error', stage: 'output', error: `no JSON result (exit ${res.code})` } }
    }
    if (out.status === 'skipped') {
      await this.appendJournal('note', `agent repo skipped: ${String(out.reason ?? 'no reason given')}`, jo)
      return { status: 200, body: { install_id: r.install_id, ...out } }
    }
    if (out.status !== 'ok') {
      await this.appendJournal('note', `agent repo failed at ${String(out.stage ?? '?')}: ${String(out.error ?? 'unknown error')}`, jo)
      return { status: 502, body: { install_id: r.install_id, ...out } }
    }
    await this.appendJournal(
      'note',
      `agent repo ${String(out.repo)} ready (private${out.created ? ', created now' : ', already existed'}); operator ${String(out.operator)}: ${String(out.collaborator)}; ` +
        `commit ${String(out.commit)}${out.git_init ? ' after git init' : ''}, pushed ${String(out.branch)}`,
      jo,
    )
    // The token worked, so that homework is done whatever its row says.
    if (this.homework().find((h) => h.item === 'agent_github')?.state !== 'green') await this.setHomework('agent_github', 'green')
    return { status: 200, body: { install_id: r.install_id, ...out } }
  }

  // ---- the box seam ------------------------------------------------------

  // Every command on the box goes through here: the command is refused if it
  // carries a known secret, output is redacted before it is journaled or
  // returned, so the runbook agent only ever sees redacted text.
  async exec(step: number, stepName: string, attempt: number, cmd: string, opts: RunOpts = {}): Promise<RunResult> {
    const r = this.requireRow()
    if (opts.stdin) this.sessionSecrets.push(new TextDecoder().decode(opts.stdin))
    const red = await this.redactor()
    const jo = { step, stepName, attempt }
    if (red.contains(cmd)) {
      await this.appendJournal('note', 'refused a command that contained a secret value; secrets go over stdin', jo)
      throw new Error('refusing: command contains a secret value; pass it via stdin')
    }
    let transport: SshTransport
    try {
      transport = new SshTransport({
        pin: { serverIp: r.server_ip ?? undefined, hostKeyFp: r.host_key_fp ?? undefined },
        user: SSH_USER,
        privateKeyPem: (await this.d.kv.get<string>(K.privateKey)) ?? '',
        send: (req) => this.d.sendToBox(r.install_id, req),
      })
    } catch (e) {
      await this.appendJournal('note', errText(e), jo)
      throw e
    }
    await this.appendJournal('cmd', cmd, jo)
    let res: RunResult
    try {
      res = await transport.run(cmd, opts)
    } catch (e) {
      await this.appendJournal('note', `transport error: ${errText(e)}`, jo)
      throw e
    }
    const out = { code: res.code, stdout: red.redact(res.stdout), stderr: red.redact(res.stderr) }
    await this.appendJournal('result', out.stdout + (out.stderr ? `\n[stderr]\n${out.stderr}` : ''), { ...jo, exitCode: out.code })
    return out
  }

  // ---- caps --------------------------------------------------------------

  // TODO(runbook): the per-step claude -p runner calls this with each run's
  // cost. Hitting the cap escalates.
  async chargeSpend(cents: number, step: number, stepName: string): Promise<void> {
    const r = this.requireRow()
    const spend = r.spend_usd_cents + Math.max(0, Math.round(cents))
    this.update({ spend_usd_cents: spend })
    await this.appendJournal('note', `spend +${cents}c, total ${spend}c`, { step, stepName, costCents: cents })
    await this.enforceCaps(step, stepName)
    await this.flush()
  }

  private async enforceCaps(step = 0, stepName = 'caps'): Promise<boolean> {
    const r = this.requireRow()
    if (r.status !== 'running') return false
    const breach = capBreach({
      spendCents: r.spend_usd_cents,
      runStartedAt: (await this.d.kv.get<number>(K.runStartedAt)) ?? null,
      now: this.nowS(),
    })
    if (!breach) return false
    const what = breach === 'spend' ? `spend cap hit (${r.spend_usd_cents}c)` : `wall-clock cap hit (${WALL_CLOCK_CAP / HOUR}h)`
    await this.escalate(what, { step, stepName })
    return true
  }

  // ---- lifecycle ---------------------------------------------------------

  private async startRun(): Promise<void> {
    this.update({ status: 'running' })
    await this.d.kv.put(K.runStartedAt, this.nowS())
    await this.appendJournal('note', 'slot reached and homework green: run started')
    await this.say(this.requireRow().channel_id, 'Starting your install now.')
    // TODO(runbook, build step 5): hand off to the per-step `claude -p`
    // runbook agent. Until it exists, a human takes the run from here.
    await this.escalate('install is due but the runbook agent is not built yet; run this one by hand', { step: 0, stepName: 'start' })
  }

  // An admin install is run live by a person in the channel, so homework does
  // not gate it and there is no homework escalation. The 4h wall-clock cap
  // still applies from here.
  private async startAdminRun(r: InstallRow): Promise<void> {
    this.update({ status: 'running' })
    await this.d.kv.put(K.runStartedAt, this.nowS())
    await this.d.kv.delete(K.startNextCheck)
    const pending = gatingHomework(this.homework()).filter((h) => h.state !== 'green').map((h) => h.item)
    await this.appendJournal('note', `slot reached: admin install running${pending.length ? ` (homework not gating: ${pending.join(', ')} pending)` : ''}`, { stepName: 'start' })
    await this.say(r.channel_id, ADMIN_START_MESSAGE)
  }

  async escalate(reason: string, o: EscalateOpts = {}): Promise<void> {
    const r = this.requireRow()
    this.update({ status: 'needs_human' })
    const step = o.step ?? 0
    const stepName = o.stepName ?? 'lifecycle'
    await this.appendJournal('escalation', reason, { step, stepName, attempt: o.attempts ?? 0 })
    await this.notifyOps(
      `**${r.install_id}** (${r.customer_name ?? 'unknown customer'}) step ${step} ${stepName} - needs_human\n${reason}\nattempts: ${o.attempts ?? 'n/a'}\njournal: ${await this.journalUrl()}`,
    )
    await this.say(
      r.channel_id,
      o.customerNeeded
        ? 'The install is on hold until the homework above is done. Someone from the team will follow up here.'
        : "I'm stuck on something and need a person to look at it. Nothing for you to do. Someone from the team will pick it up here.",
    )
  }

  private async notifyOps(text: string): Promise<void> {
    await this.say(this.d.env.DISCORD_ESCALATION_CHANNEL_ID, text)
  }

  private async journalUrl(): Promise<string> {
    const origin = (await this.d.kv.get<string>(K.origin)) ?? ''
    return `${origin}/installs/${this.requireRow().install_id}/journal`
  }

  // TODO(runbook): called by the runbook agent when the last step passes or
  // it gives up. Starts the GC clock.
  async finish(status: Extract<InstallStatus, 'done' | 'failed'>): Promise<void> {
    this.update({ status })
    await this.d.kv.put(K.gcEligibleSince, this.nowS())
    await this.appendJournal('note', `install ${status}`)
    await this.arm()
    await this.flush()
  }

  // Admin stand-in for the runbook agent's finish (POST /installs/:id/finish),
  // so a hand-run install can enter GC and eventually close.
  async finishByAdmin(status: Extract<InstallStatus, 'done' | 'failed'>): Promise<Reply> {
    const r = this.row()
    if (!r) return { status: 404, body: { error: 'not_found' } }
    if (r.status === 'closed') return { status: 409, body: { error: 'install is closed' } }
    await this.finish(status)
    const after = this.requireRow()
    return { status: 200, body: { install_id: after.install_id, status: after.status } }
  }

  // ---- alarm -------------------------------------------------------------

  async onAlarm(): Promise<void> {
    const r = this.row()
    if (!r || r.status === 'closed') {
      await this.d.setAlarm(null)
      return
    }
    const now = this.nowS()
    await this.repairChannel()
    // Repair ticks can fire between the start rule's own checks; those must
    // not count as checks.
    const startDue = (await this.d.kv.get<number>(K.startNextCheck)) ?? r.scheduled_at
    const gcRetry = await this.d.kv.get<number>(K.gcRetryAfter)
    if (r.status === 'scheduled' && r.scheduled_at !== null) {
      if (startDue !== null && now >= startDue) await this.applyStartRule(this.requireRow(), now)
    } else if (r.status === 'running') await this.enforceCaps()
    else if (r.status === 'done' || r.status === 'failed') {
      if (gcRetry == null || now >= gcRetry) await this.applyGc(now)
    }
    await this.arm()
    await this.flush()
  }

  private async applyStartRule(r: InstallRow, now: number): Promise<void> {
    if (r.source === 'admin') {
      if (now >= (r.scheduled_at as number)) await this.startAdminRun(r)
      return
    }
    const hw = gatingHomework(this.homework())
    const d = startDecision({ now, scheduledAt: r.scheduled_at as number, homework: hw.map((h) => h.state) })
    if (d.action === 'wait_slot') return
    await this.d.kv.delete(K.startNextCheck)
    if (d.action === 'start') {
      await this.startRun()
      return
    }
    const checks = ((await this.d.kv.get<number>(K.startChecks)) ?? 0) + 1
    await this.d.kv.put(K.startChecks, checks)
    const missing = hw.filter((h) => h.state !== 'green').map((h) => HOMEWORK_LABELS[h.item] ?? h.item)
    if (d.action === 'escalate') {
      await this.escalate(`homework still not green 2h after the slot: ${missing.join(', ')}`, {
        step: 0,
        stepName: 'start',
        attempts: checks,
        customerNeeded: true,
      })
      return
    }
    await this.d.kv.put(K.startNextCheck, d.next)
    await this.appendJournal('customer_wait', `slot reached, waiting on homework: ${missing.join(', ')}`, { stepName: 'start', attempt: checks })
    if (!(await this.d.kv.get<boolean>(K.startMissPosted))) {
      await this.d.kv.put(K.startMissPosted, true)
      await this.say(
        r.channel_id,
        `It's install time, but these still need doing:\n${missing.map((m) => `○ ${m}`).join('\n')}\n\nI'll check again every 15 minutes.`,
      )
    }
  }

  private async gcEligibleSince(r: InstallRow): Promise<number> {
    return (await this.d.kv.get<number>(K.gcEligibleSince)) ?? r.updated_at
  }

  private async applyGc(now: number): Promise<void> {
    let r = this.requireRow()
    if (r.channel_id && r.discord_user_id) {
      try {
        const latest = await this.discord().latestMessageAt(r.channel_id, r.discord_user_id)
        if (latest !== null && latest > (r.last_customer_msg_at ?? 0)) {
          const fields: Partial<InstallRow> = { last_customer_msg_at: latest }
          // Any customer message resets the clock, including after a warning.
          if (r.close_warned_at !== null && latest > r.close_warned_at) fields.close_warned_at = null
          this.update(fields)
          r = this.requireRow()
        }
      } catch (e) {
        // Never close on a clock we could not refresh. Try again in an hour.
        await this.appendJournal('note', `gc: could not read channel, not closing: ${errText(e)}`, { stepName: 'gc' })
        await this.d.kv.put(K.gcRetryAfter, now + HOUR)
        return
      }
    }
    await this.d.kv.delete(K.gcRetryAfter)
    const d = gcDecision({ now, base: gcBase(r.last_customer_msg_at, await this.gcEligibleSince(r)), warnedAt: r.close_warned_at })
    if (d.action === 'warn') {
      this.update({ close_warned_at: now })
      await this.appendJournal('note', `gc: warned, closing at ${new Date(d.closeAt * 1000).toISOString()} unless the customer posts`, { stepName: 'gc' })
      await this.say(
        r.channel_id,
        `This channel closes <t:${d.closeAt}:R> if it stays quiet. If anything about your bot seems off, say so here and the clock resets.`,
      )
    } else if (d.action === 'close') {
      await this.close('14 days without a customer message')
    }
  }

  private async arm(): Promise<void> {
    const r = this.row()
    const now = this.nowS()
    let next: number | null = null
    if (r && r.status === 'scheduled' && r.scheduled_at !== null) {
      next = (await this.d.kv.get<number>(K.startNextCheck)) ?? r.scheduled_at
    } else if (r && r.status === 'running') {
      const started = await this.d.kv.get<number>(K.runStartedAt)
      next = started != null ? started + WALL_CLOCK_CAP : null
    } else if (r && (r.status === 'done' || r.status === 'failed')) {
      const retry = await this.d.kv.get<number>(K.gcRetryAfter)
      const d = gcDecision({ now, base: gcBase(r.last_customer_msg_at, await this.gcEligibleSince(r)), warnedAt: r.close_warned_at })
      next = Math.max(d.action === 'none' ? d.next : now, retry ?? 0)
    }
    if (r && (await this.repairsPending(r))) next = Math.min(next ?? Infinity, now + RECHECK_EVERY)
    await this.d.setAlarm(next === null ? null : Math.max(next, now) * 1000)
  }

  // Hard requirements 2 and 7. Removes our key from the box and from Worker
  // storage. It never touches the customer's server itself: there is no
  // Hetzner call anywhere in this Worker.
  async close(reason: string): Promise<void> {
    const r = this.requireRow()
    if (r.status === 'closed') return
    await this.appendJournal('note', `closing: ${reason}`, { stepName: 'close' })
    const priv = await this.d.kv.get<string>(K.privateKey)
    if (r.server_ip && r.host_key_fp && priv) {
      let failure: string | null = null
      try {
        const pub = (await this.d.kv.get<string>(K.publicKey)) ?? ''
        const res = await this.exec(0, 'close', 1, removeKeyCommand(pub))
        if (res.code !== 0) failure = `exit ${res.code}`
      } catch (e) {
        failure = errText(e)
      }
      if (failure) {
        await this.notifyOps(
          `**${r.install_id}** close: could not remove the installer key from ${r.server_ip} (${failure}). The private half is deleted anyway; remove the \`${keyComment(r.install_id)}\` line from authorized_keys by hand.`,
        )
      }
    } else {
      await this.appendJournal('note', 'no server pinned; no key to remove from a box', { stepName: 'close' })
    }
    await this.d.kv.delete(K.privateKey)
    await this.d.kv.delete(K.hetznerToken)
    await this.d.kv.delete(K.sealedForm)
    await this.d.kv.delete(K.sealedBlobs)
    await this.d.kv.delete(K.boxKey)
    await this.appendJournal('note', 'install key, any Hetzner token, and any sealed form, blobs and box key deleted from Worker storage', { stepName: 'close' })
    if (r.channel_id) {
      try {
        await this.discord().deleteChannel(r.channel_id)
      } catch (e) {
        await this.appendJournal('note', `channel delete failed: ${errText(e)}`, { stepName: 'close' })
        await this.notifyOps(`**${r.install_id}** close: could not delete channel ${r.channel_id}; delete it by hand.`)
      }
    }
    this.update({ status: 'closed' })
    await this.d.setAlarm(null)
    await this.flush()
  }
}

// Drops every authorized_keys line carrying our key blob, then fails unless
// the blob is gone, so "no matching line" can never read as success when the
// key is still there. `cat >` keeps the file's owner and mode.
export function removeKeyCommand(publicKey: string): string {
  const blob = publicKey.split(' ')[1] ?? ''
  if (!/^AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+=*$/.test(blob)) throw new Error('no installer public key on record')
  const f = '"$HOME/.ssh/authorized_keys"'
  return `test -f ${f} || exit 0; grep -vF '${blob}' ${f} > ${f}.tmp; cat ${f}.tmp > ${f} && rm -f ${f}.tmp && ! grep -qF '${blob}' ${f}`
}

function lastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i])
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    } catch {
      // not the result line
    }
  }
  return null
}

const LINK_GONE = 'This link has expired, been used, or is not valid. Ask Jax in your install channel for a new one.'

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function sameString(a: string, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
