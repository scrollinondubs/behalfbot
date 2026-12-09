// Cross-install index behind POST /installs idempotency. One singleton DO
// ("registry"). reserve() does its check and insert with no await in between,
// so two concurrent POSTs for the same purchase cannot both get a new id.

import { newInstallId } from './ids.ts'
import { ADDED_REGISTRY_COLUMNS, REGISTRY_DDL, addColumns } from './schema.ts'
import type { SqlLike } from './types.ts'
import type { CreatePayload } from './payload.ts'
import type { FollowupRow, FollowupState, InstallListing } from './schema.ts'

// A hand-run install takes about an hour, so a booking holds the whole hour:
// two installs conflict when their starts are less than this far apart.
export const INSTALL_SLOT_SECONDS = 60 * 60

export interface FollowupListing extends FollowupRow {
  customer_name: string | null
  install_status: string | null
}

export class RegistryCore {
  private readonly sql: SqlLike
  private readonly now: () => number

  constructor(o: { sql: SqlLike; now: () => number }) {
    this.sql = o.sql
    this.now = o.now
    for (const ddl of REGISTRY_DDL) this.sql.exec(ddl)
    addColumns(this.sql, ADDED_REGISTRY_COLUMNS)
  }

  // Idempotent on purchase_id (any source), and on discord_user_id for admin
  // installs while one is still open.
  reserve(p: Pick<CreatePayload, 'source' | 'purchase_id' | 'discord_user_id' | 'customer_name' | 'scheduled_at' | 'host'>): { install_id: string; created: boolean } {
    if (p.purchase_id !== null) {
      const hit = this.sql
        .exec('SELECT install_id FROM install_index WHERE purchase_id = ? ORDER BY created_at LIMIT 1', p.purchase_id)
        .toArray()[0] as { install_id: string } | undefined
      if (hit) return { install_id: hit.install_id, created: false }
    }
    if (p.source === 'admin' && p.discord_user_id) {
      const hit = this.sql
        .exec(
          "SELECT install_id FROM install_index WHERE discord_user_id = ? AND source = 'admin' AND open = 1 ORDER BY created_at LIMIT 1",
          p.discord_user_id,
        )
        .toArray()[0] as { install_id: string } | undefined
      if (hit) return { install_id: hit.install_id, created: false }
    }
    const nowMs = this.now()
    const install_id = newInstallId(nowMs)
    this.sql.exec(
      `INSERT INTO install_index (install_id, source, purchase_id, discord_user_id, open, created_at, customer_name, status, scheduled_at, host)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      install_id,
      p.source,
      p.purchase_id,
      p.discord_user_id,
      Math.floor(nowMs / 1000),
      p.customer_name,
      p.scheduled_at === null ? 'homework' : 'scheduled',
      p.scheduled_at,
      p.host,
    )
    return { install_id, created: true }
  }

  exists(installId: string): boolean {
    return this.sql.exec('SELECT 1 AS x FROM install_index WHERE install_id = ?', installId).toArray().length > 0
  }

  // Called by an InstallDO after its row changes. A closed install frees its
  // admin idempotency key.
  sync(s: InstallListing): void {
    this.sql.exec(
      'UPDATE install_index SET customer_name = ?, discord_user_id = ?, channel_id = ?, status = ?, scheduled_at = ?, host = ?, invite_url = ?, open = ? WHERE install_id = ?',
      s.customer_name,
      s.discord_user_id,
      s.channel_id,
      s.status,
      s.scheduled_at,
      s.host,
      s.invite_url,
      s.status === 'closed' ? 0 : 1,
      s.install_id,
    )
  }

  // filter: 'open' (anything not closed), 'all', or one exact status.
  list(filter: string): InstallListing[] {
    const cols = 'install_id, source, purchase_id, customer_name, discord_user_id, channel_id, status, scheduled_at, host, invite_url'
    if (filter === 'all') return this.sql.exec(`SELECT ${cols} FROM install_index ORDER BY created_at`).toArray() as InstallListing[]
    if (filter === 'open') return this.sql.exec(`SELECT ${cols} FROM install_index WHERE open = 1 ORDER BY created_at`).toArray() as InstallListing[]
    return this.sql.exec(`SELECT ${cols} FROM install_index WHERE status = ? ORDER BY created_at`, filter).toArray() as InstallListing[]
  }

  // PATCH /installs/:id. Check and write with no await in between, like
  // reserve(), so two bookings of one slot cannot both win. A slot is held by
  // any other install that is not closed, done or failed. The caller puts
  // `previous` back with releaseSlot if the install then refuses the change.
  claimSlot(installId: string, scheduledAt: number): { ok: true; previous: number | null } | { ok: false } {
    const held = this.sql
      .exec(
        "SELECT 1 AS x FROM install_index WHERE scheduled_at > ? AND scheduled_at < ? AND install_id != ? AND open = 1 AND status NOT IN ('done', 'failed') LIMIT 1",
        scheduledAt - INSTALL_SLOT_SECONDS,
        scheduledAt + INSTALL_SLOT_SECONDS,
        installId,
      )
      .toArray()
    if (held.length) return { ok: false }
    const prev = this.sql.exec('SELECT scheduled_at FROM install_index WHERE install_id = ?', installId).toArray()[0] as
      | { scheduled_at: number | null }
      | undefined
    this.sql.exec('UPDATE install_index SET scheduled_at = ? WHERE install_id = ?', scheduledAt, installId)
    return { ok: true, previous: prev?.scheduled_at ?? null }
  }

  releaseSlot(installId: string, scheduledAt: number, previous: number | null): void {
    this.sql.exec('UPDATE install_index SET scheduled_at = ? WHERE install_id = ? AND scheduled_at = ?', previous, installId, scheduledAt)
  }

  // Called by an InstallDO after any followup change, with that install's
  // whole set. Replacing the set (not applying a delta) means a push that
  // failed is repaired by the next one.
  syncFollowups(installId: string, rows: FollowupRow[]): void {
    this.sql.exec('DELETE FROM followup_index WHERE install_id = ?', installId)
    for (const f of rows) {
      this.sql.exec(
        'INSERT INTO followup_index (install_id, id, due_at, kind, note, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        installId,
        f.id,
        f.due_at,
        f.kind,
        f.note,
        f.state,
        f.created_at,
        f.updated_at,
      )
    }
  }

  // GET /followups. A followup with no due_at counts as due now, so an
  // undated obligation still shows up in the daily due_before check.
  listFollowups(state: FollowupState | 'all', dueBefore: number | null): FollowupListing[] {
    const where: string[] = []
    const args: unknown[] = []
    if (state !== 'all') {
      where.push('f.state = ?')
      args.push(state)
    }
    if (dueBefore !== null) {
      where.push('(f.due_at IS NULL OR f.due_at < ?)')
      args.push(dueBefore)
    }
    const q = `SELECT f.id, f.install_id, f.due_at, f.kind, f.note, f.state, f.created_at, f.updated_at,
        i.customer_name AS customer_name, i.status AS install_status
      FROM followup_index f LEFT JOIN install_index i ON i.install_id = f.install_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(f.due_at, 0), f.created_at, f.install_id, f.id`
    return this.sql.exec(q, ...args).toArray() as FollowupListing[]
  }
}
