// Operator follow-ups (install_followup). Request parsing only; storage is in
// install.ts and the cross-install copy in registry.ts. These rows are the
// operator's own obligations: nothing here is ever posted to the customer.

import { FOLLOWUP_KINDS, FOLLOWUP_STATES, type FollowupKind, type FollowupState } from './schema.ts'

export const NOTE_MAX = 2000
export const FOLLOWUP_ID_RE = /^[1-9][0-9]{0,14}$/

export interface FollowupCreate {
  kind: FollowupKind
  note: string
  due_at: number | null
}

export interface FollowupPatch {
  state?: FollowupState
  note?: string
  due_at?: number | null
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

function isUnix(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e11
}

function parseNote(v: unknown): Parsed<string> {
  if (typeof v !== 'string') return { ok: false, error: 'note must be a string' }
  const note = v.trim()
  if (!note) return { ok: false, error: 'note must not be empty' }
  if (note.length > NOTE_MAX) return { ok: false, error: `note is longer than ${NOTE_MAX} characters` }
  return { ok: true, value: note }
}

function obj(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

export function parseFollowupCreate(raw: unknown): Parsed<FollowupCreate> {
  const b = obj(raw)
  if (!b) return { ok: false, error: 'want {kind, note, due_at?}' }
  if (!FOLLOWUP_KINDS.includes(b.kind as FollowupKind)) return { ok: false, error: `kind must be one of ${FOLLOWUP_KINDS.join(', ')}` }
  const note = parseNote(b.note)
  if (!note.ok) return note
  const due = b.due_at ?? null
  if (due !== null && !isUnix(due)) return { ok: false, error: 'due_at must be unix seconds or null' }
  return { ok: true, value: { kind: b.kind as FollowupKind, note: note.value, due_at: due } }
}

export function parseFollowupPatch(raw: unknown): Parsed<FollowupPatch> {
  const b = obj(raw)
  if (!b) return { ok: false, error: 'want {state?, note?, due_at?}' }
  const extra = Object.keys(b).filter((k) => k !== 'state' && k !== 'note' && k !== 'due_at')
  if (extra.length) return { ok: false, error: `unknown field ${extra[0]}: only state, note and due_at can change` }
  const out: FollowupPatch = {}
  if ('state' in b) {
    if (!FOLLOWUP_STATES.includes(b.state as FollowupState)) return { ok: false, error: `state must be one of ${FOLLOWUP_STATES.join(', ')}` }
    out.state = b.state as FollowupState
  }
  if ('note' in b) {
    const note = parseNote(b.note)
    if (!note.ok) return note
    out.note = note.value
  }
  if ('due_at' in b) {
    if (b.due_at !== null && !isUnix(b.due_at)) return { ok: false, error: 'due_at must be unix seconds or null' }
    out.due_at = b.due_at as number | null
  }
  if (Object.keys(out).length === 0) return { ok: false, error: 'nothing to change: send state, note or due_at' }
  return { ok: true, value: out }
}

// GET /followups query. state defaults to open; due_before is optional.
export function parseFollowupQuery(params: URLSearchParams): Parsed<{ state: FollowupState | 'all'; dueBefore: number | null }> {
  const state = params.get('state') ?? 'open'
  if (state !== 'all' && !FOLLOWUP_STATES.includes(state as FollowupState)) {
    return { ok: false, error: `state must be all or one of ${FOLLOWUP_STATES.join(', ')}` }
  }
  const db = params.get('due_before')
  let dueBefore: number | null = null
  if (db !== null) {
    const n = /^[0-9]{1,11}$/.test(db) ? Number(db) : NaN
    if (!isUnix(n)) return { ok: false, error: 'due_before must be unix seconds' }
    dueBefore = n
  }
  return { ok: true, value: { state: state as FollowupState | 'all', dueBefore } }
}
