// Retreat installs: host-specific homework, admin installs that start at the
// slot without homework, operators in every channel, a single-use invite,
// customer overwrite retries, slot conflicts, and the column migration.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, BOT_ID, CUSTOMER_ID, ENV, STRIPE, Clock, DAY_MS, createInstall, fakeBox, fakeDiscord, kv, makeWorld, sqlite } from './helpers.mjs'
import { ADMIN_START_MESSAGE, InstallCore } from '../src/install.ts'
import { RegistryCore } from '../src/registry.ts'
import { PERM, parseOperatorIds } from '../src/discord.ts'

const site = { token: ENV.INSTALLER_SITE_SECRET }
const admin = { token: ENV.INSTALLER_ADMIN_SECRET }
const esc = ENV.DISCORD_ESCALATION_CHANNEL_ID
const MIN_MS = 60_000
const OP1 = '600000000000000001'
const OP2 = '600000000000000002'

const items = (core) => core.journalView().body.homework.map((h) => h.item)
const notes = (core) => core.journalView().body.journal.map((j) => j.body)

// ---- 1. host ---------------------------------------------------------------

test('host: missing or hosted means hetzner, with the base list plus the Hetzner account', async () => {
  for (const host of [undefined, 'hosted', 'hetzner']) {
    const w = makeWorld()
    const { res, core } = await createInstall(w, { ...ADMIN, host })
    assert.equal(res.status, 201)
    assert.equal(core.row().host, 'hetzner')
    assert.deepEqual(items(core), ['claude_plan', 'chrome_autopilot', 'agent_github', 'hetzner_account'])
  }
})

test('host: mac gets the base list plus the Mac items, and the welcome shows the new labels', async () => {
  const w = makeWorld()
  const { body, core } = await createInstall(w, { ...ADMIN, host: 'mac' })
  assert.equal(core.row().host, 'mac')
  assert.deepEqual(items(core), ['claude_plan', 'chrome_autopilot', 'agent_github', 'mac_online', 'mac_tailscale'])
  const welcome = w.discord.posts(body.channel_id)[0]
  assert.match(welcome, /○ Google Chrome installed, with the Behalf\.bot Autopilot extension/)
  assert.match(welcome, /○ Mac mini switched on and awake/)
  assert.match(welcome, /○ Tailscale installed and signed in on the Mac/)
  for (const gone of [/Discord bot created/, /Hetzner/, /OpenAI/, /Agent Gmail/]) assert.doesNotMatch(welcome, gone)
  const row = (await (await w.request('GET', '/installs', site)).json()).installs[0]
  assert.equal(row.host, 'mac')
})

test('host: anything else is a 400 with no Discord call', async () => {
  const w = makeWorld()
  for (const host of ['aws', 1, 'Mac']) {
    assert.equal((await w.request('POST', '/installs', { body: { ...ADMIN, host }, ...site })).status, 400, String(host))
  }
  assert.equal(w.discord.calls.length, 0)
})

test('host: stripe installs take it too, and the stripe start rule still gates on homework', async () => {
  const w = makeWorld()
  const { core } = await createInstall(w, { ...STRIPE, host: 'mac' })
  assert.deepEqual(items(core), ['claude_plan', 'chrome_autopilot', 'agent_github', 'mac_online', 'mac_tailscale'])
  const slot = w.clock.s + 3600
  await core.patchSchedule(slot)
  w.clock.ms = slot * 1000
  await core.onAlarm()
  assert.equal(core.row().status, 'scheduled', 'stripe still waits for homework')
  assert.ok(w.discord.posts(core.row().channel_id).some((p) => /still need doing/.test(p)))
})

test('hetzner token on a new install saves the token but adds no hetzner_token row; a legacy row still ticks', async () => {
  const w = makeWorld()
  const { body, core } = await createInstall(w, ADMIN)
  const token = 'h'.repeat(64)
  assert.equal((await w.request('PUT', `/installs/${body.install_id}/hetzner-token`, { body: { token }, ...admin })).status, 200)
  assert.ok(!items(core).includes('hetzner_token'))

  const w2 = makeWorld()
  const legacy = await createInstall(w2, ADMIN)
  await legacy.core.setHomework('hetzner_token', 'pending')
  await w2.request('PUT', `/installs/${legacy.body.install_id}/hetzner-token`, { body: { token }, ...admin })
  assert.equal(legacy.core.journalView().body.homework.find((h) => h.item === 'hetzner_token').state, 'green')
})

// ---- 2. admin installs start at the slot ------------------------------------

test('admin: at the slot the install runs without homework, posts once and does not escalate', async () => {
  const w = makeWorld()
  const slot = w.clock.s + DAY_MS / 1000
  const { body, core } = await createInstall(w, { ...ADMIN, scheduled_at: slot })
  const id = body.install_id
  assert.equal(core.row().status, 'scheduled')
  assert.equal(w.alarms.get(id), slot * 1000)

  w.clock.ms = slot * 1000 - 1000
  await core.onAlarm()
  assert.equal(core.row().status, 'scheduled', 'not before the slot')

  w.clock.ms = slot * 1000
  await core.onAlarm()
  assert.equal(core.row().status, 'running')
  assert.equal(await w.stores.get(id).get('run_started_at'), slot)
  const posts = () => w.discord.posts(body.channel_id).filter((p) => p === ADMIN_START_MESSAGE)
  assert.equal(posts().length, 1)
  assert.ok(!w.discord.posts(body.channel_id).some((p) => /still need doing|Starting your install|stuck/.test(p)))
  assert.equal(w.discord.posts(esc).length, 0, 'no escalation')
  assert.ok(notes(core).some((n) => /admin install running \(homework not gating/.test(n)))

  // Later ticks (and the 2h homework deadline) change nothing and post nothing.
  w.clock.ms = slot * 1000 + 2 * 3600 * 1000
  await core.onAlarm()
  assert.equal(core.row().status, 'running')
  assert.equal(posts().length, 1)
  assert.equal(w.discord.posts(esc).length, 0)
  assert.equal(w.alarms.get(id), (slot + 4 * 3600) * 1000, 'next alarm is the wall-clock cap')
})

test('admin: booked by PATCH after create, same start at the slot', async () => {
  const w = makeWorld()
  const { body, core } = await createInstall(w, ADMIN)
  const slot = w.clock.s + 3600
  assert.equal((await w.request('PATCH', `/installs/${body.install_id}`, { body: { scheduled_at: slot }, ...site })).status, 200)
  w.clock.ms = w.alarms.get(body.install_id)
  await core.onAlarm()
  assert.equal(core.row().status, 'running')
})

// ---- 3. operators ----------------------------------------------------------

test('operators: OPERATOR_DISCORD_IDS parses to snowflakes only, deduped', () => {
  assert.deepEqual(parseOperatorIds(` ${OP1}, ${OP2},${OP1}, nope, 123,`), [OP1, OP2])
  assert.deepEqual(parseOperatorIds(undefined), [])
  assert.deepEqual(parseOperatorIds(''), [])
})

test('operators: every listed operator gets a member overwrite on the new channel', async () => {
  const w = makeWorld({ env: { ...ENV, OPERATOR_DISCORD_IDS: `${OP1},${OP2},${BOT_ID},${CUSTOMER_ID}` } })
  await createInstall(w, ADMIN)
  const ow = JSON.parse(w.discord.channelCreates()[0].body).permission_overwrites
  for (const id of [OP1, OP2, CUSTOMER_ID]) {
    const o = ow.find((x) => x.id === id)
    assert.equal(o.type, 1, id)
    assert.ok(BigInt(o.allow) & PERM.VIEW_CHANNEL, id)
    assert.ok(!(BigInt(o.allow) & PERM.MANAGE_CHANNELS), `${id} gets member rights only`)
  }
  assert.equal(ow.filter((o) => o.id === CUSTOMER_ID).length, 1, 'customer listed as operator is not doubled')
  assert.equal(ow.filter((o) => o.id === BOT_ID).length, 1, 'bot listed as operator is not doubled')
  assert.equal(ow.length, 5)
})

test('operators: unset means no extra overwrites', async () => {
  const w = makeWorld()
  await createInstall(w, ADMIN)
  assert.equal(JSON.parse(w.discord.channelCreates()[0].body).permission_overwrites.length, 3)
})

// ---- 4. invite -------------------------------------------------------------

test('invite: single-use, 7 days, unique; returned by POST, repeated on a repeat POST, listed by GET', async () => {
  const w = makeWorld()
  const slot = w.clock.s + 86400
  const first = await createInstall(w, { ...ADMIN, scheduled_at: slot, host: 'mac' })
  assert.equal(first.res.status, 201)
  assert.equal(first.body.invite_url, 'https://discord.gg/inv1')
  const inv = w.discord.invites()
  assert.equal(inv.length, 1)
  assert.ok(inv[0].path.endsWith(`/channels/${first.body.channel_id}/invites`))
  assert.deepEqual(JSON.parse(inv[0].body), { max_age: 7 * 86400, max_uses: 1, unique: true })

  const again = await createInstall(w, { ...ADMIN, scheduled_at: slot, host: 'mac' })
  assert.equal(again.res.status, 200)
  assert.equal(again.body.invite_url, first.body.invite_url)
  assert.equal(w.discord.invites().length, 1)

  const row = (await (await w.request('GET', '/installs', site)).json()).installs[0]
  assert.equal(row.invite_url, first.body.invite_url)
  assert.equal(row.host, 'mac')
  assert.equal(row.scheduled_at, slot)
})

test('invite: a failed create is journaled once, the install still answers 201, and alarm ticks retry it', async () => {
  const discord = fakeDiscord()
  discord.state.failInvite = 3
  const w = makeWorld({ discord })
  const { res, body, core } = await createInstall(w, ADMIN)
  assert.equal(res.status, 201)
  assert.equal(body.invite_url, null)
  assert.ok(body.channel_id)
  // No slot, so the only reason for an alarm is the retry.
  assert.equal(w.alarms.get(body.install_id), w.clock.ms + 15 * MIN_MS)

  for (let i = 0; i < 2; i++) {
    w.clock.ms = w.alarms.get(body.install_id)
    await core.onAlarm()
  }
  assert.equal(core.row().invite_url, null)
  assert.equal(notes(core).filter((n) => /invite create failed/.test(n)).length, 1, 'failure journaled once')

  w.clock.ms = w.alarms.get(body.install_id)
  await core.onAlarm()
  assert.equal(core.row().invite_url, 'https://discord.gg/inv1')
  assert.equal(notes(core).filter((n) => /created a single-use invite/.test(n)).length, 1)
  assert.equal(w.alarms.get(body.install_id), null, 'nothing left to retry')
  const row = (await (await w.request('GET', '/installs', site)).json()).installs[0]
  assert.equal(row.invite_url, 'https://discord.gg/inv1')
})

test('invite retries do not disturb the stripe start rule cadence', async () => {
  const discord = fakeDiscord()
  discord.state.failInvite = 1000
  const w = makeWorld({ discord })
  const { body, core } = await createInstall(w)
  const slot = w.clock.s + (7 * MIN_MS) / 1000
  await core.patchSchedule(slot)
  assert.equal(w.alarms.get(body.install_id), slot * 1000, 'the slot comes before the next retry tick')
  w.clock.ms = slot * 1000
  await core.onAlarm()
  for (const at of [slot * 1000 + 5 * MIN_MS, slot * 1000 + 10 * MIN_MS]) {
    w.clock.ms = at
    await core.onAlarm()
  }
  assert.equal(await w.stores.get(body.install_id).get('start_checks'), 1, 'off-cadence ticks are not start checks')
  assert.equal(w.alarms.get(body.install_id), slot * 1000 + 15 * MIN_MS)
})

// ---- 5. customer overwrite retry -------------------------------------------

function withMemberSearch(discord, answer) {
  const inner = discord.fetch
  discord.fetch = async (req) => {
    if (new URL(req.url).pathname.includes('/members/search')) return Response.json(answer.value)
    return inner(req)
  }
  return discord
}

test('customer: a bot-only channel adds the customer on a later tick once their username resolves', async () => {
  const answer = { value: [] }
  const discord = withMemberSearch(fakeDiscord(), answer)
  const w = makeWorld({ discord })
  const { res, body, core } = await createInstall(w, { ...STRIPE, discord_user_id: null })
  assert.equal(res.status, 201)
  assert.equal(JSON.parse(w.discord.channelCreates()[0].body).permission_overwrites.length, 2)
  assert.equal(w.alarms.get(body.install_id), w.clock.ms + 15 * MIN_MS, 'retry armed with no slot')

  w.clock.ms = w.alarms.get(body.install_id)
  await core.onAlarm()
  assert.equal(w.discord.permissionPuts().length, 0, 'nobody to add yet')

  answer.value = [{ user: { id: CUSTOMER_ID, username: 'testcustomer' } }]
  w.clock.ms = w.alarms.get(body.install_id)
  await core.onAlarm()
  const puts = w.discord.permissionPuts()
  assert.equal(puts.length, 1)
  assert.ok(puts[0].path.endsWith(`/channels/${body.channel_id}/permissions/${CUSTOMER_ID}`))
  assert.equal(core.row().discord_user_id, CUSTOMER_ID)
  assert.equal(notes(core).filter((n) => /customer .* added to channel/.test(n)).length, 1)
  assert.equal(w.alarms.get(body.install_id), null)

  w.clock.advance(DAY_MS)
  await core.onAlarm()
  assert.equal(w.discord.permissionPuts().length, 1, 'not retried after success')
})

test('customer: a refused overwrite falls back to a bot-only channel, adds operators one by one, then retries the customer', async () => {
  const discord = fakeDiscord()
  discord.state.refuseMemberOverwrites = true
  discord.state.failPermission = 1 // the first operator
  // The customer's first try fails too (not in the guild yet).
  const inner = discord.fetch
  let customerFails = 1
  discord.fetch = async (req) => {
    if (req.method === 'PUT' && req.url.endsWith(`/permissions/${CUSTOMER_ID}`) && customerFails > 0) {
      customerFails--
      discord.calls.push({ host: 'discord.com', method: 'PUT', path: new URL(req.url).pathname, body: null, headers: {} })
      return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 })
    }
    return inner(req)
  }
  const w2 = makeWorld({ discord, env: { ...ENV, OPERATOR_DISCORD_IDS: `${OP1},${OP2}` } })
  const { res, body, core } = await createInstall(w2, ADMIN)
  assert.equal(res.status, 201)
  const creates = discord.channelCreates()
  assert.equal(creates.length, 2)
  assert.equal(JSON.parse(creates[1].body).permission_overwrites.length, 2, 'second create is bot-only')
  assert.deepEqual(
    discord.permissionPuts().map((c) => c.path.split('/').pop()),
    [OP1, OP2, CUSTOMER_ID],
  )
  assert.ok(notes(core).some((n) => n.includes(`could not add operator ${OP1}`)))
  assert.equal(notes(core).filter((n) => /could not add customer/.test(n)).length, 1)

  w2.clock.ms = w2.alarms.get(body.install_id)
  await core.onAlarm()
  assert.equal(discord.permissionPuts().filter((c) => c.path.endsWith(CUSTOMER_ID)).length, 2)
  assert.equal(notes(core).filter((n) => /added to channel/.test(n)).length, 1)
  assert.equal(notes(core).filter((n) => /could not add customer/.test(n)).length, 1, 'failure journaled once')
})

test('customer: a 5xx on channel create is still a 502, not a bot-only fallback', async () => {
  const discord = fakeDiscord()
  discord.state.failCreate = 1
  const w = makeWorld({ discord })
  const r = await createInstall(w, ADMIN)
  assert.equal(r.res.status, 502)
  assert.equal(w.discord.channelCreates().length, 1)
})

// ---- 6. slot conflicts -----------------------------------------------------

test('slots: a slot held by another open install is a 409 slot_taken; free again once that install closes', async () => {
  const w = makeWorld()
  const a = await createInstall(w)
  const b = await createInstall(w, { ...STRIPE, purchase_id: 43 })
  const slot = w.clock.s + 86400
  const patch = (id, at) => w.request('PATCH', `/installs/${id}`, { body: { scheduled_at: at }, ...site })

  assert.equal((await patch(a.body.install_id, slot)).status, 200)
  const taken = await patch(b.body.install_id, slot)
  assert.equal(taken.status, 409)
  assert.deepEqual(await taken.json(), { error: 'slot_taken' })
  assert.equal(b.core.row().scheduled_at, null)
  assert.equal((await patch(a.body.install_id, slot)).status, 200, 'rebooking your own slot is fine')
  assert.equal((await patch(b.body.install_id, slot + 3600)).status, 200, 'another slot is fine')

  await a.core.close('test')
  assert.equal((await patch(b.body.install_id, slot)).status, 200)
})

test('slots: a booking holds the whole hour, so starts less than 60 min apart conflict', async () => {
  const w = makeWorld()
  const a = await createInstall(w)
  const b = await createInstall(w, { ...STRIPE, purchase_id: 44 })
  const slot = w.clock.s + 86400
  const patch = (id, at) => w.request('PATCH', `/installs/${id}`, { body: { scheduled_at: at }, ...site })

  assert.equal((await patch(a.body.install_id, slot)).status, 200)
  assert.equal((await patch(b.body.install_id, slot + 1800)).status, 409, '30 min after overlaps')
  assert.equal((await patch(b.body.install_id, slot - 1800)).status, 409, '30 min before overlaps')
  assert.equal((await patch(b.body.install_id, slot + 3600)).status, 200, 'the next full hour is free')
  assert.equal((await patch(a.body.install_id, slot + 1800)).status, 409, 'moving into a neighbour is refused too')
})

test('slots: an install created with scheduled_at holds that slot', async () => {
  const w = makeWorld()
  const slot = w.clock.s + 86400
  await createInstall(w, { ...ADMIN, scheduled_at: slot })
  const b = await createInstall(w)
  assert.equal((await w.request('PATCH', `/installs/${b.body.install_id}`, { body: { scheduled_at: slot }, ...site })).status, 409)
})

test('slots: two simultaneous bookings of one slot, one wins', async () => {
  const w = makeWorld()
  const a = await createInstall(w)
  const b = await createInstall(w, { ...STRIPE, purchase_id: 43 })
  const slot = w.clock.s + 86400
  const res = await Promise.all(
    [a, b].map((x) => w.request('PATCH', `/installs/${x.body.install_id}`, { body: { scheduled_at: slot }, ...site })),
  )
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409])
})

test('slots: a PATCH the install refuses gives the claimed slot back', async () => {
  const w = makeWorld()
  const a = await createInstall(w)
  const b = await createInstall(w, { ...STRIPE, purchase_id: 43 })
  const old = w.clock.s + 3600
  await a.core.patchSchedule(old)
  a.core.update({ status: 'running' })
  await a.core.flush()
  const slot = w.clock.s + 86400
  assert.equal((await w.request('PATCH', `/installs/${a.body.install_id}`, { body: { scheduled_at: slot }, ...site })).status, 409)
  assert.equal(w.registry.list('all').find((r) => r.install_id === a.body.install_id).scheduled_at, old)
  assert.equal((await w.request('PATCH', `/installs/${b.body.install_id}`, { body: { scheduled_at: slot }, ...site })).status, 200)
})

// ---- migration -------------------------------------------------------------

test('migration: an InstallDO and registry from before host/invite_url keep their rows and gain the columns', async () => {
  const sql = sqlite()
  sql.exec(`CREATE TABLE install (
    install_id TEXT PRIMARY KEY, source TEXT NOT NULL, purchase_id INTEGER,
    customer_name TEXT, customer_email TEXT, discord_user_id TEXT, channel_id TEXT,
    status TEXT NOT NULL, scheduled_at INTEGER, server_ip TEXT, host_key_fp TEXT,
    spend_usd_cents INTEGER NOT NULL DEFAULT 0, last_customer_msg_at INTEGER, close_warned_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
  sql.exec(`CREATE TABLE homework (install_id TEXT, item TEXT, state TEXT NOT NULL, updated_at INTEGER, PRIMARY KEY (install_id, item))`)
  const id = 'inst_01KAAAAAAAAAAAAAAAAAAAAAAA'
  sql.exec(
    `INSERT INTO install (install_id, source, discord_user_id, channel_id, status, created_at, updated_at) VALUES (?, 'admin', ?, '400000000000000009', 'homework', 1, 1)`,
    id,
    CUSTOMER_ID,
  )
  for (const item of ['discord_bot', 'hetzner_token', 'openai_key', 'agent_gmail']) {
    sql.exec(`INSERT INTO homework (install_id, item, state, updated_at) VALUES (?, ?, 'pending', 1)`, id, item)
  }
  const deps = () => ({
    sql,
    kv: kv(),
    env: ENV,
    fetch: fakeDiscord().fetch,
    now: new Clock().now,
    setAlarm: async () => {},
    sendToBox: fakeBox().send,
    sync: async () => {},
    syncFollowups: async () => {},
  })
  const alarms = []
  const discord = fakeDiscord()
  const core = new InstallCore({ ...deps(), fetch: discord.fetch, setAlarm: async (at) => { alarms.push(at) } })
  const r = core.row()
  assert.equal(r.install_id, id)
  assert.equal(r.host, null)
  assert.equal(r.invite_url, null)
  assert.deepEqual(items(core), ['discord_bot', 'hetzner_token', 'openai_key', 'agent_gmail'], 'legacy homework untouched')
  new InstallCore(deps()) // a second construction is a no-op
  // A pre-existing install is not handed an invite or a retry loop.
  await core.onAlarm()
  assert.equal(discord.invites().length, 0)
  assert.deepEqual(alarms, [null])
  assert.equal(core.row().invite_url, null)

  const rsql = sqlite()
  rsql.exec(`CREATE TABLE install_index (install_id TEXT PRIMARY KEY, source TEXT NOT NULL, purchase_id INTEGER, discord_user_id TEXT,
    open INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, customer_name TEXT, channel_id TEXT, status TEXT, scheduled_at INTEGER)`)
  rsql.exec(`INSERT INTO install_index (install_id, source, created_at, status) VALUES (?, 'admin', 1, 'homework')`, id)
  const reg = new RegistryCore({ sql: rsql, now: new Clock().now })
  assert.deepEqual(reg.list('all'), [
    {
      install_id: id,
      source: 'admin',
      purchase_id: null,
      customer_name: null,
      discord_user_id: null,
      channel_id: null,
      status: 'homework',
      scheduled_at: null,
      host: null,
      invite_url: null,
    },
  ])
})

test('slots: a PATCH that throws gives the claimed slot back too', async () => {
  const w = makeWorld()
  const a = await createInstall(w)
  const b = await createInstall(w, { ...STRIPE, purchase_id: 43 })
  const slot = w.clock.s + 86400
  a.core.patchSchedule = async () => {
    throw new Error('do unavailable')
  }
  await assert.rejects(w.request('PATCH', `/installs/${a.body.install_id}`, { body: { scheduled_at: slot }, ...site }))
  assert.equal(w.registry.list('all').find((r) => r.install_id === a.body.install_id).scheduled_at, null)
  assert.equal((await w.request('PATCH', `/installs/${b.body.install_id}`, { body: { scheduled_at: slot }, ...site })).status, 200)
})
