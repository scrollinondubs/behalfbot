// HTTP surface. Pure: index.ts hands in DO stubs, the tests hand in cores.
//
//   GET   /healthz                      unauthenticated
//   POST  /installs                     site bearer   Interface 1 + host?; answers invite_url too
//   GET   /installs?status=open         site bearer   open|all|<status>, default open
//   PATCH /installs/:id                 site bearer   {scheduled_at}; 409 slot_taken if another open install holds it
//   GET   /installs/:id/journal         admin bearer
//   POST  /installs/:id/homework        admin bearer  {item, state}  until the key form exists
//   POST  /installs/:id/server          admin bearer  {server_ip, host_key_fp}  until Hetzner create exists
//   POST  /installs/:id/finish          admin bearer  {status: done|failed}  until the runbook agent exists
//   PUT   /installs/:id/hetzner-token   admin bearer  {token}  until the key form exists
//   POST  /installs/:id/hetzner-server  admin bearer  creates the box in the customer's project
//   POST  /installs/:id/probe           admin bearer  {check: true|uname|installer_key_present}
//   POST  /installs/:id/close           admin bearer  close now (what GC does at day 14)
//   POST  /installs/:id/agent-repo      admin bearer  the agent's own private repo (provision-agent-repo.sh)
//   POST  /installs/:id/keyform         admin bearer  {user, items} plaintext key form link (keyform.ts)
//   GET/POST /k/:id/:token              the token     plaintext key form
//
// Sealed key form (sealed.ts, behalfbot#362). The box token is made on the
// box by key-intake.py; the Worker holds only its SHA-256.
//   PUT   /installs/:id/box-key         admin bearer  {public_key, token_sha256} from key-intake.py init
//   POST  /installs/:id/sealed-form     admin bearer  {items} -> {url, expires_at, box_key_fp}
//   GET/POST /s/:id/:token              the token     the page; POST {sealed: {item: ciphertext}}, single use
//   GET   /installs/:id/sealed          box token     ciphertext blobs waiting for the box
//   POST  /installs/:id/sealed/ack      box token     {ids} deletes those blobs
//
// Operator follow-ups (followups.ts). Operator-only, so admin bearer only:
// the site bearer belongs to the customer-facing site.
//   GET   /installs/:id/followups       admin bearer
//   POST  /installs/:id/followups       admin bearer  {kind, note, due_at?}
//   PATCH /installs/:id/followups/:fid  admin bearer  {state?, note?, due_at?}
//   GET   /followups?due_before=&state= admin bearer  every install's, from the registry copy
//
// Browser autopilot (autopilot.ts):
//   POST   /installs/:id/autopilot/code  admin bearer  {runbook?} -> pairing code XXX-XXX
//   GET    /installs/:id/autopilot       admin bearer  sessions for that install
//   POST   /autopilot/sessions           admin bearer  {customer, runbook?} -> code for an autopilot-only customer
//   GET    /autopilot/sessions?customer= admin bearer  that customer's sessions and journal
//   POST   /autopilot/pair               the code is the credential; failures are capped
//   GET    /autopilot/ws?token=          extension socket (upgrade)
//   POST   /autopilot/:session/cmd       admin bearer  RelayCommand + wait_ms -> reply or 202 pending
//   GET    /autopilot/:session/cmd/:cid  admin bearer  ?wait_ms= poll a pending reply
//   POST   /autopilot/:session/secret    admin bearer  {item} -> the raw value once, text/plain
//   DELETE /autopilot/:session           admin bearer  end the session now
//
// The FounderOS driver bearer (AUTOPILOT_DRIVER_SECRET) is a second, narrower
// key for the executor's FounderOS container. It works on six routes only:
//   POST   /autopilot/sessions           customer fos-*, runbook in DRIVER_RUNBOOKS, extra_hosts?
//   GET    /autopilot/sessions?customer= customer fos-*
//   POST   /autopilot/:session/cmd       \
//   GET    /autopilot/:session/cmd/:cid   | only a session a fos-* customer
//   POST   /autopilot/:session/secret     | owns on a driver runbook
//   DELETE /autopilot/:session           /
// Every other route answers it 401, as it would a made-up token.

import { bearerMatches } from './auth.ts'
import { INSTALL_ID_RE } from './ids.ts'
import { parseCreate, parsePatch, type CreatePayload } from './payload.ts'
import { PROBES, type Probe } from './install.ts'
import { KEY_ITEMS, parseKeyFormCreate } from './keyform.ts'
import { parseBoxKey, parseSealedFormCreate, parseSealedSubmit, sealedCsp, SEALED_ITEMS } from './sealed.ts'
import { INSTALL_STATUSES, type FollowupState, type InstallListing, type InstallStatus } from './schema.ts'
import type { InstallerSecrets, Reply } from './types.ts'
import { FOLLOWUP_ID_RE, parseFollowupCreate, parseFollowupPatch, parseFollowupQuery, type FollowupCreate, type FollowupPatch } from './followups.ts'
import type { FollowupListing } from './registry.ts'
import { DRIVER_RUNBOOKS, FOS_CUSTOMER_RE, SESSION_RE, type Out } from './autopilot.ts'

export interface InstallApi {
  init(p: CreatePayload, installId: string, origin: string): Promise<Reply>
  patchSchedule(scheduledAt: number): Promise<Reply>
  setHomework(item: string, state: 'pending' | 'green'): Promise<Reply>
  pinServer(serverIp: string, hostKeyFp: string): Promise<Reply>
  finishByAdmin(status: 'done' | 'failed'): Promise<Reply>
  setHetznerToken(token: string): Promise<Reply>
  createServer(): Promise<Reply>
  probe(check: Probe): Promise<Reply>
  closeByAdmin(): Promise<Reply>
  journalView(): Promise<Reply> | Reply
  listFollowups(): Promise<Reply> | Reply
  createFollowup(f: FollowupCreate): Promise<Reply>
  patchFollowup(id: number, p: FollowupPatch): Promise<Reply>
  provisionAgentRepo(): Promise<Reply>
  keyFormCreate(user: string, items: string[]): Promise<Reply>
  keyFormPage(token: string): Promise<Reply>
  keyFormSubmit(token: string, values: Record<string, string>): Promise<Reply>
  boxKeyPut(k: { spki_b64: string; fp: string; token_sha256: string }): Promise<Reply>
  sealedFormCreate(items: string[]): Promise<Reply>
  sealedFormPage(token: string, nonce: string): Promise<Reply>
  sealedFormSubmit(token: string, sealed: Record<string, string>): Promise<Reply>
  sealedFetch(presented: string): Promise<Reply>
  sealedAck(presented: string, ids: string[]): Promise<Reply>
}

export interface AutopilotApi {
  createCode(installId: string, runbookId: string): Promise<Out>
  createCustomerCode(customer: unknown, runbookId: string, extraHosts?: unknown): Promise<Out>
  driverOwnsSession(sessionId: string): Promise<boolean> | boolean
  customerView(customer: string): Promise<Out> | Out
  pair(code: unknown): Promise<Out>
  listSessions(installId: string): Promise<Out> | Out
  forward(sessionId: string, cmd: Record<string, unknown>, waitMs?: number): Promise<Out>
  poll(sessionId: string, id: string, waitMs?: number): Promise<Out>
  takeSecret(sessionId: string, item: string): Promise<{ value: string } | null>
  end(sessionId: string, why: string): Promise<Out>
}

export interface RouterDeps {
  env: Pick<InstallerSecrets, 'INSTALLER_SITE_SECRET' | 'INSTALLER_ADMIN_SECRET' | 'AUTOPILOT_DRIVER_SECRET'>
  reserve(p: CreatePayload): Promise<{ install_id: string; created: boolean }>
  list(filter: string): Promise<InstallListing[]>
  claimSlot(installId: string, scheduledAt: number): Promise<{ ok: true; previous: number | null } | { ok: false }>
  releaseSlot(installId: string, scheduledAt: number, previous: number | null): Promise<void>
  followups(state: FollowupState | 'all', dueBefore: number | null): Promise<FollowupListing[]>
  exists(installId: string): Promise<boolean>
  install(installId: string): InstallApi
  autopilot(): AutopilotApi
  autopilotSocket(req: Request): Promise<Response>
}

const MAX_BODY = 16 * 1024

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text()
  if (text.length > MAX_BODY) throw new Error('body too large')
  return JSON.parse(text)
}

export async function handle(req: Request, deps: RouterDeps): Promise<Response> {
  const url = new URL(req.url)
  if (req.method === 'GET' && url.pathname === '/healthz') return json({ ok: true })

  const auth = req.headers.get('authorization')
  const site = () => bearerMatches(auth, deps.env.INSTALLER_SITE_SECRET)
  const admin = () => bearerMatches(auth, deps.env.INSTALLER_ADMIN_SECRET)

  if (url.pathname === '/installs') {
    if (req.method !== 'POST' && req.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
    if (!(await site())) return json({ error: 'unauthorized' }, 401)
    if (req.method === 'GET') {
      const filter = url.searchParams.get('status') ?? 'open'
      if (filter !== 'open' && filter !== 'all' && !INSTALL_STATUSES.includes(filter as InstallStatus)) {
        return json({ error: `status must be open, all or one of ${INSTALL_STATUSES.join(', ')}` }, 400)
      }
      return json({ installs: await deps.list(filter) })
    }
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    const parsed = parseCreate(raw)
    if (!parsed.ok) return json({ error: parsed.error }, 400)
    const { install_id, created } = await deps.reserve(parsed.value)
    const reply = await deps.install(install_id).init(parsed.value, install_id, url.origin)
    if (reply.status >= 300) return json(reply.body, reply.status)
    return json({ install_id: reply.body.install_id, channel_id: reply.body.channel_id, invite_url: reply.body.invite_url ?? null }, created ? 201 : 200)
  }

  if (url.pathname.startsWith('/autopilot/') || /^\/installs\/[^/]+\/autopilot(\/code)?$/.test(url.pathname)) {
    return autopilotRoute(req, url, deps, admin, () => bearerMatches(auth, deps.env.AUTOPILOT_DRIVER_SECRET))
  }

  // The customer's key form. No bearer: the unguessable token in the path is
  // the credential, checked inside the install DO.
  const kf = /^\/k\/([^/]+)\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname)
  if (kf) {
    const [, kid, ktoken] = kf
    const page = (r: Reply) =>
      new Response(String((r.body as { html?: string }).html ?? ''), {
        status: r.status,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' },
      })
    if (!INSTALL_ID_RE.test(kid) || !(await deps.exists(kid))) return page({ status: 404, body: { html: 'Not found.' } })
    if (req.method === 'GET') return page(await deps.install(kid).keyFormPage(ktoken))
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    const text = await req.text()
    if (text.length > MAX_BODY) return json({ error: 'body too large' }, 413)
    const values: Record<string, string> = {}
    for (const [k, v] of new URLSearchParams(text)) if (k in KEY_ITEMS) values[k] = v
    return page(await deps.install(kid).keyFormSubmit(ktoken, values))
  }

  // The sealed key form. Like /k/, the token in the path is the credential.
  // A separate path, so a sealed token can never reach the plaintext submit.
  const sf = /^\/s\/([^/]+)\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname)
  if (sf) {
    const [, sid, stoken] = sf
    if (!INSTALL_ID_RE.test(sid) || !(await deps.exists(sid))) return json({ error: 'not_found' }, 404)
    if (req.method === 'GET') {
      const nonce = crypto.randomUUID().replace(/-/g, '')
      const r = await deps.install(sid).sealedFormPage(stoken, nonce)
      return new Response(String((r.body as { html?: string }).html ?? ''), {
        status: r.status,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
          'content-security-policy': sealedCsp(nonce),
        },
      })
    }
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    const p = parseSealedSubmit(raw, SEALED_ITEMS)
    if (!p.ok) return json({ error: p.error }, 400)
    const r = await deps.install(sid).sealedFormSubmit(stoken, p.sealed)
    return json(r.body, r.status)
  }

  // The box's own routes: its token is checked inside the install DO, which
  // holds the hash. Neither the site nor the admin bearer works here.
  const bx = /^\/installs\/([^/]+)\/sealed(\/ack)?$/.exec(url.pathname)
  if (bx) {
    const [, bid, ack] = bx
    if (!((!ack && req.method === 'GET') || (ack && req.method === 'POST'))) return json({ error: 'not_found' }, 404)
    const presented = /^Bearer (.+)$/.exec(auth ?? '')?.[1] ?? ''
    if (!presented || !INSTALL_ID_RE.test(bid) || !(await deps.exists(bid))) return json({ error: 'unauthorized' }, 401)
    if (!ack) {
      const r = await deps.install(bid).sealedFetch(presented)
      return json(r.body, r.status)
    }
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    const ids = (raw as { ids?: unknown } | null)?.ids
    if (!Array.isArray(ids) || ids.length > 32 || !ids.every((i) => typeof i === 'string' && /^sb_[A-Za-z0-9_-]{1,32}$/.test(i))) {
      return json({ error: 'want {ids: [...]}' }, 400)
    }
    const r = await deps.install(bid).sealedAck(presented, ids as string[])
    return json(r.body, r.status)
  }

  if (url.pathname === '/followups') {
    if (req.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
    if (!(await admin())) return json({ error: 'unauthorized' }, 401)
    const q = parseFollowupQuery(url.searchParams)
    if (!q.ok) return json({ error: q.error }, 400)
    return json({ followups: await deps.followups(q.value.state, q.value.dueBefore) })
  }

  const f = /^\/installs\/([^/]+)\/followups(?:\/([^/]+))?$/.exec(url.pathname)
  if (f) return followupRoute(req, f[1], f[2], deps, admin)

  const m = /^\/installs\/([^/]+)(\/journal|\/homework|\/server|\/finish|\/hetzner-token|\/hetzner-server|\/probe|\/close|\/agent-repo|\/keyform|\/box-key|\/sealed-form)?$/.exec(url.pathname)
  if (!m) return json({ error: 'not_found' }, 404)
  const [, id, sub] = m

  const route = `${req.method} ${sub ?? ''}`
  const needsSite = route === 'PATCH '
  const needsAdmin = route === 'GET /journal' || route === 'POST /homework' || route === 'POST /server' || route === 'POST /finish' ||
    route === 'PUT /hetzner-token' || route === 'POST /hetzner-server' || route === 'POST /probe' || route === 'POST /close' ||
    route === 'POST /agent-repo' || route === 'POST /keyform' || route === 'PUT /box-key' || route === 'POST /sealed-form'
  if (!needsSite && !needsAdmin) return json({ error: 'not_found' }, 404)
  if (!(await (needsSite ? site() : admin()))) return json({ error: 'unauthorized' }, 401)
  if (!INSTALL_ID_RE.test(id) || !(await deps.exists(id))) return json({ error: 'not_found' }, 404)
  const inst = deps.install(id)

  if (route === 'GET /journal') {
    const r = await inst.journalView()
    return json(r.body, r.status)
  }

  if (route === 'POST /hetzner-server') {
    const r = await inst.createServer()
    return json(r.body, r.status)
  }
  if (route === 'POST /close') {
    const r = await inst.closeByAdmin()
    return json(r.body, r.status)
  }
  if (route === 'POST /agent-repo') {
    const r = await inst.provisionAgentRepo()
    return json(r.body, r.status)
  }

  let raw: unknown
  try {
    raw = await readJson(req)
  } catch {
    return json({ error: 'invalid JSON body' }, 400)
  }
  const body = (raw ?? {}) as Record<string, unknown>

  let r: Reply
  if (route === 'PATCH ') {
    const p = parsePatch(raw)
    if (!p.ok) return json({ error: p.error }, 400)
    const claim = await deps.claimSlot(id, p.scheduled_at)
    if (!claim.ok) return json({ error: 'slot_taken' }, 409)
    try {
      r = await inst.patchSchedule(p.scheduled_at)
    } catch (e) {
      await deps.releaseSlot(id, p.scheduled_at, claim.previous)
      throw e
    }
    if (r.status >= 300) await deps.releaseSlot(id, p.scheduled_at, claim.previous)
  } else if (route === 'POST /homework') {
    if (typeof body.item !== 'string' || (body.state !== 'pending' && body.state !== 'green')) {
      return json({ error: 'want {item, state: pending|green}' }, 400)
    }
    r = await inst.setHomework(body.item, body.state)
  } else if (route === 'POST /keyform') {
    const p = parseKeyFormCreate(body)
    if (!p.ok) return json({ error: p.error }, 400)
    r = await inst.keyFormCreate(p.user, p.items)
  } else if (route === 'PUT /box-key') {
    const p = await parseBoxKey(body)
    if (!p.ok) return json({ error: p.error }, 400)
    r = await inst.boxKeyPut(p)
  } else if (route === 'POST /sealed-form') {
    const p = parseSealedFormCreate(body)
    if (!p.ok) return json({ error: p.error }, 400)
    r = await inst.sealedFormCreate(p.items)
  } else if (route === 'PUT /hetzner-token') {
    if (typeof body.token !== 'string') return json({ error: 'want {token}' }, 400)
    r = await inst.setHetznerToken(body.token.trim())
  } else if (route === 'POST /probe') {
    if (!PROBES.includes(body.check as Probe)) return json({ error: `check must be one of ${PROBES.join(', ')}` }, 400)
    r = await inst.probe(body.check as Probe)
  } else if (route === 'POST /finish') {
    if (body.status !== 'done' && body.status !== 'failed') return json({ error: 'want {status: done|failed}' }, 400)
    r = await inst.finishByAdmin(body.status)
  } else {
    if (typeof body.server_ip !== 'string' || typeof body.host_key_fp !== 'string') {
      return json({ error: 'want {server_ip, host_key_fp}' }, 400)
    }
    r = await inst.pinServer(body.server_ip, body.host_key_fp)
  }
  return json(r.body, r.status)
}

// Same order as the install routes: unknown route 404, then 401, then an
// unknown install or followup 404.
async function followupRoute(req: Request, id: string, fid: string | undefined, deps: RouterDeps, admin: () => Promise<boolean>): Promise<Response> {
  const known = (!fid && (req.method === 'GET' || req.method === 'POST')) || (fid !== undefined && req.method === 'PATCH')
  if (!known) return json({ error: 'not_found' }, 404)
  if (!(await admin())) return json({ error: 'unauthorized' }, 401)
  if (!INSTALL_ID_RE.test(id) || !(await deps.exists(id))) return json({ error: 'not_found' }, 404)
  if (fid !== undefined && !FOLLOWUP_ID_RE.test(fid)) return json({ error: 'no such followup' }, 404)
  const inst = deps.install(id)
  if (req.method === 'GET') {
    const r = await inst.listFollowups()
    return json(r.body, r.status)
  }
  let raw: unknown
  try {
    raw = await readJson(req)
  } catch {
    return json({ error: 'invalid JSON body' }, 400)
  }
  if (req.method === 'POST') {
    const p = parseFollowupCreate(raw)
    if (!p.ok) return json({ error: p.error }, 400)
    const r = await inst.createFollowup(p.value)
    return json(r.body, r.status)
  }
  const p = parseFollowupPatch(raw)
  if (!p.ok) return json({ error: p.error }, 400)
  const r = await inst.patchFollowup(Number(fid), p.value)
  return json(r.body, r.status)
}

const CMD_ID_RE = /^apc_[0-9A-HJKMNP-TV-Z]{26}$/

function waitParam(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

// The ops the FounderOS shim's tools use. A screenshot can show more of the
// founder's screen than a tool needs, and no FounderOS tool takes one.
const DRIVER_DENIED_OPS = new Set(['screenshot'])
const FORBIDDEN = { error: 'forbidden' }

async function autopilotRoute(
  req: Request,
  url: URL,
  deps: RouterDeps,
  admin: () => Promise<boolean>,
  driver: () => Promise<boolean>,
): Promise<Response> {
  const ap = deps.autopilot()
  const p = url.pathname

  if (p === '/autopilot/pair') {
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    const r = await ap.pair((raw as Record<string, unknown> | null)?.code)
    return json(r.body, r.status)
  }
  if (p === '/autopilot/ws') {
    if (req.method !== 'GET' || req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'expected websocket' }, 426)
    return deps.autopilotSocket(req)
  }

  // Admin is checked first, so a deploy that set both secrets to one value
  // never narrows the admin bearer.
  const isAdmin = await admin()
  const isDriver = !isAdmin && (await driver())
  if (!isAdmin && !isDriver) return json({ error: 'unauthorized' }, 401)

  const inst = /^\/installs\/([^/]+)\/autopilot(\/code)?$/.exec(p)
  if (inst) {
    if (!isAdmin) return json({ error: 'unauthorized' }, 401)
    const [, id, code] = inst
    if (!INSTALL_ID_RE.test(id) || !(await deps.exists(id))) return json({ error: 'not_found' }, 404)
    if (code && req.method === 'POST') {
      let raw: unknown = {}
      try {
        const t = await req.text()
        if (t) raw = JSON.parse(t)
      } catch {
        return json({ error: 'invalid JSON body' }, 400)
      }
      const rb = (raw as Record<string, unknown>)?.runbook ?? 'google-places'
      if (typeof rb !== 'string') return json({ error: 'runbook must be a string' }, 400)
      const r = await ap.createCode(id, rb)
      return json(r.body, r.status)
    }
    if (!code && req.method === 'GET') {
      const r = await ap.listSessions(id)
      return json(r.body, r.status)
    }
    return json({ error: 'not_found' }, 404)
  }

  // Autopilot-only customers: no InstallDO, no registry row, no Discord.
  if (p === '/autopilot/sessions') {
    if (req.method === 'GET') {
      const customer = url.searchParams.get('customer') ?? ''
      if (isDriver && !FOS_CUSTOMER_RE.test(customer)) return json(FORBIDDEN, 403)
      const r = await ap.customerView(customer)
      return json(r.body, r.status)
    }
    if (req.method !== 'POST') return json({ error: isDriver ? 'unauthorized' : 'method_not_allowed' }, isDriver ? 401 : 405)
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    const b = (raw ?? {}) as Record<string, unknown>
    if (isDriver) {
      // No default runbook and no name clean-up for the driver: the customer
      // must already be in its final form and the runbook named outright.
      if (typeof b.customer !== 'string' || !FOS_CUSTOMER_RE.test(b.customer)) return json(FORBIDDEN, 403)
      if (typeof b.runbook !== 'string' || !DRIVER_RUNBOOKS.includes(b.runbook)) return json(FORBIDDEN, 403)
    }
    const rb = b.runbook ?? 'google-places'
    if (typeof rb !== 'string') return json({ error: 'runbook must be a string' }, 400)
    const r = await ap.createCustomerCode(b.customer, rb, b.extra_hosts)
    return json(r.body, r.status)
  }

  // "Every other route" includes ones that do not exist: the driver bearer
  // learns nothing about the route table either.
  const noRoute = () => (isDriver ? json({ error: 'unauthorized' }, 401) : json({ error: 'not_found' }, 404))
  const m = /^\/autopilot\/([^/]+)(\/cmd(?:\/([^/]+))?|\/secret)?$/.exec(p)
  if (!m || !SESSION_RE.test(m[1])) return noRoute()
  const [, session, sub, cid] = m
  const known =
    (!sub && req.method === 'DELETE') ||
    (sub === '/cmd' && req.method === 'POST') ||
    (!!sub?.startsWith('/cmd/') && req.method === 'GET' && !!cid && CMD_ID_RE.test(cid)) ||
    (sub === '/secret' && req.method === 'POST')
  if (!known) return noRoute()
  // Same answer as a session that does not exist, so the driver bearer cannot
  // tell which other sessions are live.
  if (isDriver && !(await ap.driverOwnsSession(session))) return json({ error: 'no such session' }, 404)

  if (!sub && req.method === 'DELETE') {
    const r = await ap.end(session, 'ended by the driver')
    return json(r.body, r.status)
  }
  if (sub === '/cmd' && req.method === 'POST') {
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json({ error: 'want a RelayCommand object' }, 400)
    const { wait_ms, ...cmd } = raw as Record<string, unknown>
    if (isDriver && DRIVER_DENIED_OPS.has(cmd.op as string)) return json(FORBIDDEN, 403)
    const r = await ap.forward(session, cmd, waitParam(wait_ms))
    return json(r.body, r.status)
  }
  if (sub?.startsWith('/cmd/') && req.method === 'GET') {
    const r = await ap.poll(session, cid as string, waitParam(url.searchParams.get('wait_ms')))
    return json(r.body, r.status)
  }
  if (sub === '/secret' && req.method === 'POST') {
    let raw: unknown
    try {
      raw = await readJson(req)
    } catch {
      return json({ error: 'invalid JSON body' }, 400)
    }
    const item = (raw as Record<string, unknown> | null)?.item
    if (typeof item !== 'string' || !item) return json({ error: 'want {item}' }, 400)
    const s = await ap.takeSecret(session, item)
    if (!s) return json({ error: 'no secret held for that item (fetched already, expired, or never captured)' }, 404)
    // Raw body so the caller can pipe it straight into the vault writer.
    return new Response(s.value, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
  }
  return noRoute()
}
