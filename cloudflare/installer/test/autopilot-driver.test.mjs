// The FounderOS driver bearer (AUTOPILOT_DRIVER_SECRET): what it reaches on
// the relay and, mostly, what it does not.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { ENV, makeWorld, createInstall, sqlite, Clock } from './helpers.mjs'
import { AutopilotCore, DRIVER_RUNBOOKS, MAX_EXTRA_HOSTS, parseExtraHosts } from '../src/autopilot.ts'
import { runbook } from '../src/runbooks.ts'

const admin = { token: ENV.INSTALLER_ADMIN_SECRET }
const driver = { token: ENV.AUTOPILOT_DRIVER_SECRET }
const FOS = 'fos-3f2a9c1e-venture'
const SESSION_404 = 'aps_01JZZZZZZZZZZZZZZZZZZZZZZZ'
const CMD_404 = 'apc_01JZZZZZZZZZZZZZZZZZZZZZZZ'

// Built at run time so no key-shaped string sits in the repo.
function fakeKey() {
  return [...randomBytes(32)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

async function ws(w, token) {
  return w.autopilot.connect(new Request(`https://installer.test/autopilot/ws?token=${token}`, { headers: { upgrade: 'websocket' } }))
}

// Issues a code as `who`, pairs it and opens the extension socket.
async function paired(w, who, body) {
  const res = await w.request('POST', '/autopilot/sessions', { ...who, body })
  assert.equal(res.status, 201, JSON.stringify(body))
  const made = await res.json()
  const p = await (await w.request('POST', '/autopilot/pair', { body: { code: made.code } })).json()
  const conn = await ws(w, p.token)
  return { made, pair: p, session: p.session, ws: conn.ws }
}

async function installSession(w) {
  const { body } = await createInstall(w)
  const res = await w.request('POST', `/installs/${body.install_id}/autopilot/code`, { ...admin, body: { runbook: 'google-places' } })
  const p = await (await w.request('POST', '/autopilot/pair', { body: { code: (await res.json()).code } })).json()
  const conn = await ws(w, p.token)
  return { install_id: body.install_id, session: p.session, ws: conn.ws }
}

test('driver runbooks: the two FounderOS runbooks exist with exactly the contract hosts', () => {
  assert.deepEqual([...DRIVER_RUNBOOKS], ['fos-setup-tracking', 'fos-read-substack-stats'])
  assert.deepEqual(runbook('fos-setup-tracking').allow, ['amplitude.com', 'tagmanager.google.com', 'accounts.google.com', 'substack.com'])
  assert.deepEqual(runbook('fos-read-substack-stats').allow, ['substack.com'])
  for (const id of DRIVER_RUNBOOKS) {
    const rb = runbook(id)
    assert.ok(!rb.dev_only)
    const start = new URL(rb.start_url)
    assert.equal(start.protocol, 'https:')
    assert.ok(rb.allow.some((a) => start.hostname === a || start.hostname.endsWith('.' + a)), `${id} starts on its allow list`)
  }
})

test('driver bearer: 401 on every route that is not one of its six', async () => {
  const w = makeWorld()
  const { body } = await createInstall(w)
  const id = body.install_id
  const routes = [
    ['POST', '/installs', { source: 'admin' }],
    ['GET', '/installs?status=all'],
    ['PATCH', `/installs/${id}`, { scheduled_at: 1 }],
    ['GET', `/installs/${id}/journal`],
    ['POST', `/installs/${id}/homework`, { item: 'x', state: 'green' }],
    ['POST', `/installs/${id}/server`, { server_ip: '203.0.113.10', host_key_fp: 'x' }],
    ['POST', `/installs/${id}/finish`, { status: 'done' }],
    ['PUT', `/installs/${id}/hetzner-token`, { token: 'x' }],
    ['POST', `/installs/${id}/hetzner-server`],
    ['POST', `/installs/${id}/probe`, { check: 'true' }],
    ['POST', `/installs/${id}/close`],
    ['POST', `/installs/${id}/autopilot/code`, { runbook: 'fos-setup-tracking' }],
    ['GET', `/installs/${id}/autopilot`],
    ['POST', `/installs/${id}/agent-repo`],
    ['GET', `/installs/${id}/followups`],
    ['POST', `/installs/${id}/followups`, { kind: 'review', note: 'x' }],
    ['PATCH', `/installs/${id}/followups/1`, { state: 'done' }],
    ['GET', '/followups?state=open'],
    // Routes that do not exist answer the same way.
    ['PUT', '/autopilot/sessions', {}],
    ['DELETE', '/autopilot/sessions'],
    ['GET', `/autopilot/${SESSION_404}`],
    ['PUT', `/autopilot/${SESSION_404}/cmd`, {}],
    ['GET', `/autopilot/${SESSION_404}/secret`],
    ['GET', `/autopilot/${SESSION_404}/cmd/not-a-command-id`],
    ['POST', '/autopilot/nope', {}],
    ['GET', '/autopilot/'],
  ]
  for (const [method, path, reqBody] of routes) {
    const r = await w.request(method, path, { ...driver, body: reqBody })
    assert.equal(r.status, 401, `${method} ${path} answered ${r.status}`)
    assert.deepEqual(await r.json(), { error: 'unauthorized' })
  }
  // Nothing above changed the install or left a code behind.
  assert.equal(w.autopilot.core['rows']('SELECT * FROM ap_code').length, 0)
  const journal = await (await w.request('GET', `/installs/${id}/journal`, admin)).json()
  assert.equal(journal.install.status, 'homework')
})

test('driver bearer: an unset or empty secret matches nothing, and near-misses are refused', async () => {
  for (const secret of [undefined, '']) {
    const env = { ...ENV, AUTOPILOT_DRIVER_SECRET: secret }
    const w = makeWorld({ env })
    for (const token of [ENV.AUTOPILOT_DRIVER_SECRET, 'undefined', 'null', '']) {
      const r = await w.request('POST', '/autopilot/sessions', { token, body: { customer: FOS, runbook: 'fos-setup-tracking' } })
      assert.equal(r.status, 401, `secret ${JSON.stringify(secret)}, token ${JSON.stringify(token)}`)
    }
    const bare = await w.fetch(new Request('https://installer.test/autopilot/sessions?customer=' + FOS, { headers: { authorization: 'Bearer ' } }))
    assert.equal(bare.status, 401)
  }
  const w = makeWorld()
  const real = ENV.AUTOPILOT_DRIVER_SECRET
  for (const token of [real.slice(0, -1), real + 'x', real.toUpperCase(), ` ${real}`, ENV.INSTALLER_SITE_SECRET]) {
    const r = await w.request('GET', `/autopilot/sessions?customer=${FOS}`, { token })
    assert.equal(r.status, 401, JSON.stringify(token))
  }
  // The scheme is part of the match.
  const basic = await w.fetch(new Request(`https://installer.test/autopilot/sessions?customer=${FOS}`, { headers: { authorization: real } }))
  assert.equal(basic.status, 401)
})

test('driver bearer: when both secrets hold one value, the admin bearer is not narrowed', async () => {
  const w = makeWorld({ env: { ...ENV, AUTOPILOT_DRIVER_SECRET: ENV.INSTALLER_ADMIN_SECRET } })
  const r = await w.request('POST', '/autopilot/sessions', { ...admin, body: { customer: 'Chelsea' } })
  assert.equal(r.status, 201)
})

test('driver bearer: opens a session only for a fos-* customer', async () => {
  const w = makeWorld()
  const bad = [
    'Chelsea', 'fos-', 'FOS-abc', 'Fos-abc', ' fos-abc', 'fos-abc ', 'fos_abc', 'fos-abc_def', 'fos-abc.def', 'fos-abc/def',
    'xfos-abc', 'fos-' + 'a'.repeat(61), 'fos-abc\n', 'fos-abc def', 'fos', '', 7, null, ['fos-abc'], { name: 'fos-abc' },
  ]
  for (const customer of bad) {
    const r = await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer, runbook: 'fos-setup-tracking' } })
    assert.equal(r.status, 403, JSON.stringify(customer))
    if (typeof customer !== 'string') continue
    const q = await w.request('GET', `/autopilot/sessions?customer=${encodeURIComponent(customer)}`, driver)
    assert.equal(q.status, 403, JSON.stringify(customer))
  }
  const missing = await w.request('POST', '/autopilot/sessions', { ...driver, body: { runbook: 'fos-setup-tracking' } })
  assert.equal(missing.status, 403)
  assert.equal(w.autopilot.core['rows']('SELECT * FROM ap_customer').length, 0)
  assert.equal(w.autopilot.core['rows']('SELECT * FROM ap_code').length, 0)

  const longest = 'fos-' + 'a'.repeat(60)
  for (const customer of [FOS, longest]) {
    const ok = await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer, runbook: 'fos-read-substack-stats' } })
    assert.equal(ok.status, 201)
    const made = await ok.json()
    assert.equal(made.customer, customer)
    assert.deepEqual(made.allow, ['substack.com'])
  }
})

test('driver bearer: only the two driver runbooks, and never a default one', async () => {
  const w = makeWorld()
  const others = [
    'google-places', 'stripe-gold-for-silver', 'aws-backup-hardening', 'hetzner-rescale', 'vaultwarden-org-for-agent',
    'anthropic-admin-key', 'github-signup-for-agent', 'podia-capture', 'local-test', 'nope', 'FOS-SETUP-TRACKING', '', 3, null, ['fos-setup-tracking'],
  ]
  for (const rb of others) {
    const r = await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer: FOS, runbook: rb } })
    assert.equal(r.status, 403, JSON.stringify(rb))
  }
  // The admin default (google-places) is not on offer.
  assert.equal((await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer: FOS } })).status, 403)
  assert.equal(w.autopilot.core['rows']('SELECT * FROM ap_code').length, 0)
  for (const rb of DRIVER_RUNBOOKS) {
    assert.equal((await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer: FOS, runbook: rb } })).status, 201)
  }
})

test('driver bearer: drives its own session end to end, and a saved secret still leaves only through takeSecret', async () => {
  const w = makeWorld()
  const s = await paired(w, driver, { customer: FOS, runbook: 'fos-setup-tracking' })
  const key = fakeKey()
  s.ws.answer = (c) => (c.op === 'save_secret' ? { ok: true, secret: true, value: key } : { ok: true, result: [{ ref: 1, role: 'text', name: `key ${key}`, depth: 0 }] })

  const view = await (await w.request('GET', `/autopilot/sessions?customer=${FOS}`, driver)).json()
  assert.equal(view.sessions.length, 1)
  assert.equal(view.sessions[0].session_id, s.session)
  assert.equal(view.sessions[0].connected, true)

  const saved = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...driver, body: { op: 'save_secret', ref: 9, secretTarget: 'amplitude_secret_key', label: '' } })
  assert.equal(saved.status, 200)
  const savedBody = await saved.text()
  assert.ok(!savedBody.includes(key))
  // A snapshot taken while the value is held comes back with it cut out.
  const snap = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...driver, body: { op: 'cdp', method: 'Accessibility.getFullAXTree', label: 'Read the page' } })
  const snapText = await snap.text()
  assert.ok(!snapText.includes(key))
  assert.match(snapText, /REDACTED/)
  const journal = (await (await w.request('GET', `/autopilot/sessions?customer=${FOS}`, driver)).json()).journal.map((j) => j.line).join('\n')
  assert.ok(!journal.includes(key))
  assert.match(journal, /secret captured for vault item "amplitude_secret_key"/)

  const take = await w.request('POST', `/autopilot/${s.session}/secret`, { ...driver, body: { item: 'amplitude_secret_key' } })
  assert.equal(take.status, 200)
  assert.equal(await take.text(), key)
  assert.equal((await w.request('POST', `/autopilot/${s.session}/secret`, { ...driver, body: { item: 'amplitude_secret_key' } })).status, 404)

  // A slow answer is polled by command id.
  s.ws.answer = null
  const pending = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...driver, body: { op: 'human_step', label: 'Sign in', wait_ms: 0 } })
  assert.equal(pending.status, 202)
  const cid = (await pending.json()).id
  await w.autopilot.core.onMessage(s.ws, JSON.stringify({ type: 'reply', id: cid, ok: true, result: 'done' }))
  const polled = await w.request('GET', `/autopilot/${s.session}/cmd/${cid}?wait_ms=0`, driver)
  assert.equal(polled.status, 200)

  const ended = await w.request('DELETE', `/autopilot/${s.session}`, driver)
  assert.equal(ended.status, 200)
  assert.equal(s.ws.closed.code, 1000)
})

test('driver bearer: no reach into a session it does not own', async () => {
  const w = makeWorld()
  const inst = await installSession(w)
  const chelsea = await paired(w, admin, { customer: 'Chelsea', runbook: 'google-places' })
  // A fos-* customer whose session an admin paired on another runbook.
  const offRunbook = await paired(w, admin, { customer: FOS, runbook: 'google-places' })
  const key = fakeKey()
  for (const s of [inst, chelsea, offRunbook]) {
    s.ws.answer = (c) => (c.op === 'save_secret' ? { ok: true, secret: true, value: key } : { ok: true, result: null })
    const held = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...admin, body: { op: 'save_secret', ref: 9, secretTarget: 'Places key', label: '' } })
    assert.equal(held.status, 200)
    s.ws.answer = null
    const waiting = await (await w.request('POST', `/autopilot/${s.session}/cmd`, { ...admin, body: { op: 'human_step', label: 'Sign in', wait_ms: 0 } })).json()
    const before = s.ws.commands().length

    const tries = [
      ['POST', `/autopilot/${s.session}/cmd`, { op: 'cdp', method: 'Accessibility.getFullAXTree', label: 'Read the page' }],
      ['POST', `/autopilot/${s.session}/cmd`, { op: 'cdp', method: 'Page.navigate', params: { url: 'https://evil.example/' }, label: 'x' }],
      ['GET', `/autopilot/${s.session}/cmd/${waiting.id}?wait_ms=0`],
      ['POST', `/autopilot/${s.session}/secret`, { item: 'Places key' }],
      ['DELETE', `/autopilot/${s.session}`],
    ]
    for (const [method, path, body] of tries) {
      const r = await w.request(method, path, { ...driver, body })
      assert.equal(r.status, 404, `${method} ${path}`)
      assert.deepEqual(await r.json(), { error: 'no such session' })
    }
    // Same answer as a session id nobody holds.
    const ghost = await w.request('POST', `/autopilot/${SESSION_404}/cmd`, { ...driver, body: { op: 'note', label: 'x' } })
    assert.equal(ghost.status, 404)
    assert.deepEqual(await ghost.json(), { error: 'no such session' })
    assert.equal((await w.request('GET', `/autopilot/${SESSION_404}/cmd/${CMD_404}`, driver)).status, 404)

    // Untouched: nothing reached the browser, the session lives, the secret
    // is still there for the admin bearer.
    assert.equal(s.ws.commands().length, before)
    assert.equal(s.ws.closed, null)
    const take = await w.request('POST', `/autopilot/${s.session}/secret`, { ...admin, body: { item: 'Places key' } })
    assert.equal(await take.text(), key)
  }
  // The driver cannot list an install's or a named customer's sessions either.
  assert.equal((await w.request('GET', '/autopilot/sessions?customer=Chelsea', driver)).status, 403)
  assert.equal((await w.request('GET', `/installs/${inst.install_id}/autopilot`, driver)).status, 401)
})

test('driver bearer: ownership follows the customer name key, so an admin-made "FOS-x" on a driver runbook is still its customer', async () => {
  const w = makeWorld()
  const s = await paired(w, admin, { customer: '  FOS-Venture-9 ', runbook: 'fos-read-substack-stats' })
  s.ws.answer = () => ({ ok: true, result: null })
  const r = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...driver, body: { op: 'note', label: 'x' } })
  assert.equal(r.status, 200)
  assert.equal((await w.request('GET', '/autopilot/sessions?customer=fos-venture-9', driver)).status, 200)
})

test('driver bearer: no screenshots; the admin bearer still takes them', async () => {
  const w = makeWorld()
  const s = await paired(w, driver, { customer: FOS, runbook: 'fos-setup-tracking' })
  s.ws.answer = () => ({ ok: true, result: { mime: 'image/jpeg', data: '/9j/AAAA', width: 10, height: 10, masked: 0 } })
  const refused = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...driver, body: { op: 'screenshot', label: '' } })
  assert.equal(refused.status, 403)
  assert.equal(s.ws.commands().length, 0)
  const ok = await w.request('POST', `/autopilot/${s.session}/cmd`, { ...admin, body: { op: 'screenshot', label: '' } })
  assert.equal(ok.status, 200)
})

test('extra_hosts: merged into that session\'s allowlist everywhere the extension and the driver read it', async () => {
  const w = makeWorld()
  const body = { customer: FOS, runbook: 'fos-setup-tracking', extra_hosts: ['acme-rockets.com', 'blog.acme-rockets.com', 'substack.com', 'acme-rockets.com'] }
  const s = await paired(w, driver, body)
  const want = ['amplitude.com', 'tagmanager.google.com', 'accounts.google.com', 'substack.com', 'acme-rockets.com', 'blog.acme-rockets.com']
  assert.deepEqual(s.made.allow, want)
  assert.deepEqual(s.pair.allow, want)
  const view = await (await w.request('GET', `/autopilot/sessions?customer=${FOS}`, driver)).json()
  assert.deepEqual(view.sessions[0].allow, want)
  assert.equal(view.sessions[0].extra_hosts, undefined)
  assert.match(JSON.stringify(view.journal), /sites: amplitude\.com, tagmanager\.google\.com, accounts\.google\.com, substack\.com, acme-rockets\.com, blog\.acme-rockets\.com/)

  // Per session, not per customer or per runbook: the next code starts clean.
  const next = await paired(w, driver, { customer: FOS, runbook: 'fos-setup-tracking' })
  assert.deepEqual(next.pair.allow, ['amplitude.com', 'tagmanager.google.com', 'accounts.google.com', 'substack.com'])
  assert.deepEqual(runbook('fos-setup-tracking').allow, ['amplitude.com', 'tagmanager.google.com', 'accounts.google.com', 'substack.com'])
})

test('extra_hosts: at most 5 bare public hostnames, or the code is not issued', async () => {
  const w = makeWorld()
  const bad = [
    ['a.com', 'b.com', 'c.com', 'd.com', 'e.com', 'f.com'],
    ['*.example.com'], ['*'], ['.example.com'], ['example.com.'], ['https://example.com'], ['example.com/path'], ['example.com:8080'],
    ['user@example.com'], ['example.com?x=1'], ['example.com#x'], ['EXAMPLE.com'], ['Example.Com'], [' example.com'], ['exa mple.com'],
    ['example'], ['com'], ['localhost'], ['foo.localhost'], ['printer.local'], ['db.internal'], ['host.test'],
    ['127.0.0.1'], ['10.0.0.1'], ['192.168.1.10'], ['169.254.169.254'], ['[::1]'], ['::1'], ['0x7f.0.0.1'], ['2130706433'],
    ['a..b.com'], ['-a.com'], ['a-.com'], ['a_b.com'], ['a.b.c' + 'd'.repeat(64) + '.com'], ['x'.repeat(250) + '.com'],
    ['co.uk'], ['com.au'], ['org.uk'], ['exämple.com'], ['example.com\n'], ['example.com,evil.com'],
    [7], [null], [['example.com']], [{ host: 'example.com' }], [''],
    'example.com', { 0: 'example.com' }, 7, true,
  ]
  for (const extra_hosts of bad) {
    const r = await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer: FOS, runbook: 'fos-setup-tracking', extra_hosts } })
    assert.equal(r.status, 400, JSON.stringify(extra_hosts))
    assert.equal(parseExtraHosts(extra_hosts).ok, false)
  }
  assert.equal(w.autopilot.core['rows']('SELECT * FROM ap_code').length, 0)

  const five = ['a.com', 'b.co.uk', 'xn--bcher-kva.example.org', 'my-site.io', 'deep.sub.domain.example.dev']
  assert.equal(five.length, MAX_EXTRA_HOSTS)
  const ok = await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer: FOS, runbook: 'fos-read-substack-stats', extra_hosts: five } })
  assert.equal(ok.status, 201)
  assert.deepEqual((await ok.json()).allow, ['substack.com', ...five])
  for (const none of [[], null]) {
    const r = await w.request('POST', '/autopilot/sessions', { ...driver, body: { customer: FOS, runbook: 'fos-read-substack-stats', extra_hosts: none } })
    assert.equal(r.status, 201)
  }
})

test('extra_hosts: no other runbook takes them, not even from the admin bearer', async () => {
  const w = makeWorld()
  for (const rb of ['google-places', 'stripe-gold-for-silver', 'podia-capture']) {
    const r = await w.request('POST', '/autopilot/sessions', { ...admin, body: { customer: 'Chelsea', runbook: rb, extra_hosts: ['example.com'] } })
    assert.equal(r.status, 400, rb)
  }
  const ok = await w.request('POST', '/autopilot/sessions', { ...admin, body: { customer: 'Chelsea', runbook: 'fos-setup-tracking', extra_hosts: ['example.com'] } })
  assert.equal(ok.status, 201)
})

test('extra_hosts: a relay deployed before this change gains the columns, and its old rows still pair', async () => {
  const sql = sqlite()
  sql.exec('CREATE TABLE ap_code (code TEXT PRIMARY KEY, install_id TEXT NOT NULL, runbook TEXT NOT NULL, expires_at INTEGER NOT NULL)')
  sql.exec(`CREATE TABLE ap_session (
    session_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, install_id TEXT NOT NULL,
    runbook TEXT NOT NULL, created_at INTEGER NOT NULL, connected_at INTEGER, tab_url TEXT, disconnected_at INTEGER, last_seen INTEGER)`)
  const clock = new Clock()
  sql.exec('INSERT INTO ap_code (code, install_id, runbook, expires_at) VALUES (?, ?, ?, ?)', 'ABC-DEF', 'inst_01JZZZZZZZZZZZZZZZZZZZZZZZ', 'google-places', clock.now() + 60_000)
  const core = new AutopilotCore({
    sql,
    now: clock.now,
    setAlarm: async () => {},
    getAlarm: async () => null,
    accept: () => {},
    sockets: () => [],
    attachment: () => null,
    lastPing: () => null,
    journal: async () => {},
  })
  const cols = (t) => sql.exec(`PRAGMA table_info(${t})`).toArray().map((c) => c.name)
  assert.ok(cols('ap_code').includes('extra_hosts'))
  assert.ok(cols('ap_session').includes('extra_hosts'))
  const p = await core.pair('ABC-DEF')
  assert.equal(p.status, 200)
  assert.deepEqual(p.body.allow, ['console.cloud.google.com'])
})
