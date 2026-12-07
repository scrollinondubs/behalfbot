import type { SqlLike } from './types.ts'

// Interface 2 (CONTRACT.md), verbatim. Timestamps are unix seconds.
// Per-install state that has no column here (the install's SSH private key,
// the Hetzner token, run clock, GC anchor, request origin) lives in the DO's
// key-value storage instead, so these tables stay exactly as agreed.
// Columns added after the contract are in ADDED_INSTALL_COLUMNS, applied with
// ALTER TABLE so a DO created before them keeps its rows.
//
// install_followup is operator-only: the operator's own obligations for this
// install. Nothing in it is ever shown to the customer or posted to their
// channel.

export const INSTALL_DDL = [
  `CREATE TABLE IF NOT EXISTS install (
    install_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    purchase_id INTEGER,
    customer_name TEXT, customer_email TEXT,
    discord_user_id TEXT, channel_id TEXT,
    status TEXT NOT NULL,
    scheduled_at INTEGER,
    server_ip TEXT, host_key_fp TEXT,
    spend_usd_cents INTEGER NOT NULL DEFAULT 0,
    last_customer_msg_at INTEGER,
    close_warned_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS homework (
    install_id TEXT, item TEXT,
    state TEXT NOT NULL,
    updated_at INTEGER,
    PRIMARY KEY (install_id, item)
  )`,
  `CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    install_id TEXT NOT NULL,
    step INTEGER NOT NULL,
    step_name TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    exit_code INTEGER,
    cost_usd_cents INTEGER,
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS install_followup (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    install_id TEXT NOT NULL,
    due_at INTEGER,
    kind TEXT NOT NULL,
    note TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
]

export const ADDED_INSTALL_COLUMNS: Record<string, string[]> = {
  install: ['host TEXT', 'invite_url TEXT'],
}

// Lives in the singleton InstallRegistry DO, not in any InstallDO. It exists
// so POST /installs can be idempotent across installs and GET /installs can
// list them. The listing columns are a copy each InstallDO pushes after it
// changes; the InstallDO's own install row stays the source of truth.
export const REGISTRY_DDL = [
  `CREATE TABLE IF NOT EXISTS install_index (
    install_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    purchase_id INTEGER,
    discord_user_id TEXT,
    open INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    customer_name TEXT,
    channel_id TEXT,
    status TEXT,
    scheduled_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS install_index_purchase ON install_index (purchase_id)`,
  `CREATE INDEX IF NOT EXISTS install_index_admin_user ON install_index (discord_user_id, source, open)`,
  // Copy of every install's followups for GET /followups, pushed by the
  // InstallDO as a whole set after each change, like install_index. The id is
  // only unique inside one InstallDO, hence the pair key.
  `CREATE TABLE IF NOT EXISTS followup_index (
    install_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    due_at INTEGER,
    kind TEXT NOT NULL,
    note TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (install_id, id)
  )`,
  `CREATE INDEX IF NOT EXISTS followup_index_due ON followup_index (state, due_at)`,
]

export const ADDED_REGISTRY_COLUMNS: Record<string, string[]> = {
  install_index: ['host TEXT', 'invite_url TEXT'],
}

// Adds any listed column a table does not have yet. Same pattern as the
// autopilot relay's ADDED_COLUMNS.
export function addColumns(sql: SqlLike, added: Record<string, string[]>): void {
  for (const [table, cols] of Object.entries(added)) {
    const have = new Set((sql.exec(`PRAGMA table_info(${table})`).toArray() as { name: string }[]).map((c) => c.name))
    for (const col of cols) if (!have.has(col.split(' ')[0])) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`)
  }
}

export const INSTALL_HOSTS = ['hetzner', 'mac'] as const
export type InstallHost = (typeof INSTALL_HOSTS)[number]

export type InstallStatus = 'homework' | 'scheduled' | 'running' | 'needs_human' | 'done' | 'failed' | 'closed'

export interface InstallRow {
  install_id: string
  source: 'stripe' | 'admin'
  purchase_id: number | null
  customer_name: string | null
  customer_email: string | null
  discord_user_id: string | null
  channel_id: string | null
  status: InstallStatus
  scheduled_at: number | null
  server_ip: string | null
  host_key_fp: string | null
  spend_usd_cents: number
  last_customer_msg_at: number | null
  close_warned_at: number | null
  created_at: number
  updated_at: number
  // null on installs created before the column existed (all Hetzner).
  host: InstallHost | null
  invite_url: string | null
}

// GET /installs row (CONTRACT.md Interface 1 addendum).
export type InstallListing = Pick<
  InstallRow,
  'install_id' | 'source' | 'purchase_id' | 'customer_name' | 'discord_user_id' | 'channel_id' | 'status' | 'scheduled_at' | 'host' | 'invite_url'
>

export const INSTALL_STATUSES: InstallStatus[] = ['homework', 'scheduled', 'running', 'needs_human', 'done', 'failed', 'closed']

export type JournalKind = 'cmd' | 'result' | 'note' | 'escalation' | 'customer_wait'

// What a new install is seeded with: the base list plus its host's items.
// Installs created before this split keep whatever rows they were given.
export const HOMEWORK_BASE = ['claude_plan', 'chrome_autopilot', 'agent_github'] as const

export const HOMEWORK_BY_HOST: Record<InstallHost, readonly string[]> = {
  hetzner: ['hetzner_account'],
  mac: ['mac_online', 'mac_tailscale'],
}

export function homeworkFor(host: InstallHost): string[] {
  return [...HOMEWORK_BASE, ...HOMEWORK_BY_HOST[host]]
}

export const HOMEWORK_LABELS: Record<string, string> = {
  claude_plan: 'Claude plan active',
  chrome_autopilot: 'Google Chrome installed, with the Behalf.bot Autopilot extension',
  agent_github: 'Create a GitHub account for your agent and add its token',
  hetzner_account: 'Hetzner Cloud account created and identity verified',
  mac_online: 'Mac mini switched on and awake',
  mac_tailscale: 'Tailscale installed and signed in on the Mac',
  // No longer seeded; kept so older installs' rows still render.
  discord_bot: 'Discord bot created',
  hetzner_token: 'Hetzner project token',
  openai_key: 'OpenAI API key',
  agent_gmail: 'Agent Gmail account',
}

// Shown in the homework list like the rest, but never gates the start or the
// slot: an install runs without it, and the agent repo step catches up later.
export const ADVISORY_HOMEWORK: ReadonlySet<string> = new Set(['agent_github'])

export function gatingHomework<T extends { item: string }>(rows: T[]): T[] {
  return rows.filter((h) => !ADVISORY_HOMEWORK.has(h.item))
}

export const FOLLOWUP_KINDS = ['review', 'followup', 'ask', 'reminder'] as const
export type FollowupKind = (typeof FOLLOWUP_KINDS)[number]
export const FOLLOWUP_STATES = ['open', 'done', 'dropped'] as const
export type FollowupState = (typeof FOLLOWUP_STATES)[number]

export interface FollowupRow {
  id: number
  install_id: string
  due_at: number | null
  kind: FollowupKind
  note: string
  state: FollowupState
  created_at: number
  updated_at: number
}
