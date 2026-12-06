import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ENV, STRIPE, makeWorld, createInstall } from './helpers.mjs'

const admin = { token: ENV.INSTALLER_ADMIN_SECRET }

async function two(w) {
  const a = await createInstall(w)
  const b = await createInstall(w, { ...STRIPE, purchase_id: 43, customer_name: 'Second Person' })
  return [a.body.install_id, b.body.install_id]
}

async function add(w, id, body) {
  const r = await w.request('POST', `/installs/${id}/followups`, { ...admin, body })
  assert.equal(r.status, 201, JSON.stringify(await r.clone().json()))
  return (await r.json()).followup
}

const customerPosts = (w) => w.discord.calls.filter((c) => c.host === 'discord.com' && c.method === 'POST' && /\/messages$/.test(c.path)).length

test('followups: every route refuses no bearer, the site bearer and a wrong bearer', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  await add(w, id, { kind: 'review', note: 'check the first PR' })
  const routes = [
    ['GET', `/installs/${id}/followups`],
    ['POST', `/installs/${id}/followups`, { kind: 'review', note: 'x' }],
    ['PATCH', `/installs/${id}/followups/1`, { state: 'done' }],
    ['GET', '/followups?state=open'],
  ]
  for (const token of [undefined, ENV.INSTALLER_SITE_SECRET, 'not-the-secret', '']) {
    for (const [method, path, body] of routes) {
      const r = await w.request(method, path, { token, body })
      assert.equal(r.status, 401, `${method} ${path} with ${JSON.stringify(token)} answered ${r.status}`)
      assert.deepEqual(await r.json(), { error: 'unauthorized' })
    }
  }
  const list = await (await w.request('GET', `/installs/${id}/followups`, admin)).json()
  assert.equal(list.followups.length, 1)
  assert.equal(list.followups[0].state, 'open')
})

test('followups: an unset admin secret refuses even the old value', async () => {
  const w = makeWorld({ env: { ...ENV, INSTALLER_ADMIN_SECRET: '' } })
  const r = await w.request('GET', '/followups', { token: '' })
  assert.equal(r.status, 401)
})

test('followups: create, list and patch on one install', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  const f = await add(w, id, { kind: 'ask', note: '  Ask about the Gmail app password  ', due_at: w.clock.s + 3600 })
  assert.equal(f.id, 1)
  assert.equal(f.install_id, id)
  assert.equal(f.kind, 'ask')
  assert.equal(f.note, 'Ask about the Gmail app password')
  assert.equal(f.state, 'open')
  assert.equal(f.due_at, w.clock.s + 3600)
  const undated = await add(w, id, { kind: 'reminder', note: 'no date' })
  assert.equal(undated.due_at, null)

  w.clock.advance(60_000)
  let r = await w.request('PATCH', `/installs/${id}/followups/1`, { ...admin, body: { state: 'done', note: 'asked, waiting' } })
  assert.equal(r.status, 200)
  let body = await r.json()
  assert.equal(body.followup.state, 'done')
  assert.equal(body.followup.note, 'asked, waiting')
  assert.equal(body.followup.updated_at, w.clock.s)
  assert.equal(body.followup.created_at, w.clock.s - 60)

  r = await w.request('PATCH', `/installs/${id}/followups/1`, { ...admin, body: { due_at: null } })
  body = await r.json()
  assert.equal(body.followup.due_at, null)
  assert.equal(body.followup.state, 'done', 'fields not sent stay as they were')

  const list = await (await w.request('GET', `/installs/${id}/followups`, admin)).json()
  assert.deepEqual(list.followups.map((x) => [x.id, x.state]), [[1, 'done'], [2, 'open']])
})

test('followups: validation', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  const badCreates = [
    { kind: 'chore', note: 'x' },
    { kind: 'review' },
    { kind: 'review', note: '   ' },
    { kind: 'review', note: 'x'.repeat(2001) },
    { kind: 'review', note: 'x', due_at: '2026-12-10' },
    { kind: 'review', note: 'x', due_at: -1 },
    { kind: 'review', note: 'x', due_at: 1.5 },
    [],
    null,
  ]
  for (const body of badCreates) {
    const r = await w.request('POST', `/installs/${id}/followups`, { ...admin, body })
    assert.equal(r.status, 400, JSON.stringify(body))
  }
  const raw = await w.fetch(new Request(`https://installer.test/installs/${id}/followups`, { method: 'POST', headers: { authorization: `Bearer ${ENV.INSTALLER_ADMIN_SECRET}` }, body: '{nope' }))
  assert.equal(raw.status, 400)

  await add(w, id, { kind: 'review', note: 'ok' })
  const badPatches = [{}, { state: 'closed' }, { note: '' }, { due_at: 'soon' }, { kind: 'ask' }, { install_id: 'x' }]
  for (const body of badPatches) {
    const r = await w.request('PATCH', `/installs/${id}/followups/1`, { ...admin, body })
    assert.equal(r.status, 400, JSON.stringify(body))
  }
  const list = await (await w.request('GET', `/installs/${id}/followups`, admin)).json()
  assert.equal(list.followups.length, 1)
  assert.equal(list.followups[0].note, 'ok')
})

test('followups: unknown routes, installs and followup ids are 404', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  await add(w, id, { kind: 'review', note: 'ok' })
  const cases = [
    ['DELETE', `/installs/${id}/followups/1`],
    ['PUT', `/installs/${id}/followups/1`, { state: 'done' }],
    ['PATCH', `/installs/${id}/followups`, { state: 'done' }],
    ['GET', `/installs/${id}/followups/1`],
    ['PATCH', `/installs/${id}/followups/99`, { state: 'done' }],
    ['PATCH', `/installs/${id}/followups/abc`, { state: 'done' }],
    ['PATCH', `/installs/${id}/followups/0`, { state: 'done' }],
    ['GET', '/installs/inst_00000000000000000000000000/followups'],
    ['GET', '/installs/not-an-id/followups'],
  ]
  for (const [method, path, body] of cases) {
    const r = await w.request(method, path, { ...admin, body })
    assert.equal(r.status, 404, `${method} ${path}`)
  }
  // An unknown route answers 404 before auth, as the install routes do.
  assert.equal((await w.request('DELETE', `/installs/${id}/followups/1`)).status, 404)
  assert.equal((await w.request('POST', '/followups', { ...admin, body: {} })).status, 405)
})

test('GET /followups: every install, filtered by state and due_before; undated counts as due', async () => {
  const w = makeWorld()
  const [a, b] = await two(w)
  const now = w.clock.s
  await add(w, a, { kind: 'review', note: 'a overdue', due_at: now - 100 })
  await add(w, a, { kind: 'followup', note: 'a later', due_at: now + 86400 })
  await add(w, b, { kind: 'ask', note: 'b undated' })
  await add(w, b, { kind: 'reminder', note: 'b done', due_at: now - 50 })
  await w.request('PATCH', `/installs/${b}/followups/2`, { ...admin, body: { state: 'done' } })

  const due = await (await w.request('GET', `/followups?due_before=${now}&state=open`, admin)).json()
  assert.deepEqual(due.followups.map((f) => f.note), ['b undated', 'a overdue'])
  const first = due.followups.find((f) => f.note === 'a overdue')
  assert.equal(first.install_id, a)
  assert.equal(first.customer_name, 'Test Customer')
  assert.equal(first.id, 1, 'ids are per install')
  assert.equal(due.followups.find((f) => f.note === 'b undated').customer_name, 'Second Person')

  const open = await (await w.request('GET', '/followups', admin)).json()
  assert.deepEqual(open.followups.map((f) => f.note).sort(), ['a later', 'a overdue', 'b undated'])
  const done = await (await w.request('GET', '/followups?state=done', admin)).json()
  assert.deepEqual(done.followups.map((f) => f.note), ['b done'])
  const all = await (await w.request('GET', '/followups?state=all', admin)).json()
  assert.equal(all.followups.length, 4)

  for (const q of ['state=closed', 'due_before=tomorrow', 'due_before=-5', 'due_before=1.5']) {
    assert.equal((await w.request('GET', `/followups?${q}`, admin)).status, 400, q)
  }
})

test('followups never reach the customer: no Discord post, and the note is not journaled', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  const before = customerPosts(w)
  await add(w, id, { kind: 'review', note: 'SECRET-OPERATOR-NOTE review their first PR' })
  await w.request('PATCH', `/installs/${id}/followups/1`, { ...admin, body: { state: 'dropped', note: 'SECRET-OPERATOR-NOTE dropped' } })
  await w.request('GET', `/installs/${id}/followups`, admin)
  await w.request('GET', '/followups?state=all', admin)
  assert.equal(customerPosts(w), before)
  const journal = await (await w.request('GET', `/installs/${id}/journal`, admin)).json()
  assert.ok(!JSON.stringify(journal).includes('SECRET-OPERATOR-NOTE'))
})

test('followups: a failed registry push is journaled and repaired by the next change', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  w.failFollowupSync.on = true
  const r = await w.request('POST', `/installs/${id}/followups`, { ...admin, body: { kind: 'review', note: 'first' } })
  assert.equal(r.status, 201)
  assert.equal((await r.json()).indexed, false)
  assert.equal((await (await w.request('GET', '/followups', admin)).json()).followups.length, 0)
  const journal = await (await w.request('GET', `/installs/${id}/journal`, admin)).json()
  assert.ok(journal.journal.some((j) => j.step_name === 'followups' && /index push failed/.test(j.body)))

  w.failFollowupSync.on = false
  const again = await w.request('POST', `/installs/${id}/followups`, { ...admin, body: { kind: 'ask', note: 'second' } })
  assert.equal((await again.json()).indexed, true)
  const list = (await (await w.request('GET', '/followups', admin)).json()).followups
  assert.deepEqual(list.map((f) => f.note).sort(), ['first', 'second'])
})

test('followups outlive the install: still listed and editable after close', async () => {
  const w = makeWorld()
  const [id] = await two(w)
  await add(w, id, { kind: 'followup', note: 'check in a week after handover' })
  await w.request('POST', `/installs/${id}/close`, admin)
  const list = await (await w.request('GET', `/installs/${id}/followups`, admin)).json()
  assert.equal(list.followups.length, 1)
  const cross = (await (await w.request('GET', '/followups', admin)).json()).followups
  assert.equal(cross[0].install_status, 'closed')
  const r = await w.request('PATCH', `/installs/${id}/followups/1`, { ...admin, body: { state: 'done' } })
  assert.equal(r.status, 200)
})
