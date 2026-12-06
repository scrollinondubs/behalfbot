import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ENV, PIN, STRIPE, makeWorld, createInstall } from './helpers.mjs'
import { agentRepoCommand, agentRepoName } from '../src/install.ts'

const admin = { token: ENV.INSTALLER_ADMIN_SECRET }

// The box answers with whatever provision-agent-repo.sh would print. GitHub is
// behind that script, so this is where the GitHub API is mocked.
function scriptedBox(result) {
  const requests = []
  const send = async (installId, req) => {
    const body = await req.json()
    requests.push(body)
    const out = typeof result === 'function' ? result(body) : result
    return Response.json({ code: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out) + '\n', stderr: '', host_key_fp: body.host_key_fp })
  }
  return { send, requests }
}

async function pinned(box, env) {
  const w = makeWorld({ box, ...(env ? { env } : {}) })
  const { body, core } = await createInstall(w)
  await core.pinServer(PIN.serverIp, PIN.hostKeyFp)
  return { w, id: body.install_id, core }
}

const journal = async (w, id) => (await (await w.request('GET', `/installs/${id}/journal`, admin)).json())
const agentRepoNotes = (j) => j.journal.filter((r) => r.step_name === 'agent_repo' && r.kind === 'note').map((r) => r.body)

const OK = {
  status: 'ok',
  repo: 'agentbot/behalfbot-test',
  url: 'https://github.com/agentbot/behalfbot-test',
  created: true,
  operator: 'jacketyjax',
  collaborator: 'invited',
  git_init: true,
  commit: 'created',
  branch: 'main',
  pushed: true,
}

test('agent-repo: admin bearer only', async () => {
  const box = scriptedBox(OK)
  const { w, id } = await pinned(box)
  for (const token of [undefined, ENV.INSTALLER_SITE_SECRET, ENV.AUTOPILOT_DRIVER_SECRET, 'nope']) {
    const r = await w.request('POST', `/installs/${id}/agent-repo`, { token })
    assert.equal(r.status, 401, String(token))
  }
  assert.equal(box.requests.length, 0)
  assert.equal((await w.request('GET', `/installs/${id}/agent-repo`, admin)).status, 404)
})

test('agent-repo: success journals the repo, turns agent_github green and tells the customer only that', async () => {
  const box = scriptedBox(OK)
  const { w, id, core } = await pinned(box)
  const r = await w.request('POST', `/installs/${id}/agent-repo`, admin)
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.status, 'ok')
  assert.equal(body.repo, 'agentbot/behalfbot-test')

  assert.equal(box.requests.length, 1)
  const sent = box.requests[0]
  assert.equal(sent.stdin_b64, null, 'nothing secret goes to the box for this step')
  assert.match(sent.cmd, /^docker exec -e OPERATOR_GITHUB_LOGIN=jacketyjax -e AGENT_REPO_NAME=behalfbot-test behalfbot sh -c '/)

  const notes = agentRepoNotes(await journal(w, id))
  assert.equal(notes.length, 1)
  assert.match(notes[0], /agent repo agentbot\/behalfbot-test ready \(private, created now\); operator jacketyjax: invited; commit created after git init, pushed main/)

  const hw = (await journal(w, id)).homework.find((h) => h.item === 'agent_github')
  assert.equal(hw.state, 'green')
  const channel = core.row().channel_id
  const posts = w.discord.posts(channel)
  assert.equal(posts.at(-1), '✓ Create a GitHub account for your agent and add its token')
  assert.ok(!posts.some((p) => p.includes('agentbot/behalfbot-test')), 'the repo details stay in the journal')

  // Running it again does not post again.
  const again = await w.request('POST', `/installs/${id}/agent-repo`, admin)
  assert.equal(again.status, 200)
  assert.equal(w.discord.posts(channel).length, posts.length)
})

test('agent-repo: no token on the box is a skip with a clear journal entry, not a failure', async () => {
  const box = scriptedBox({ status: 'skipped', reason: 'GITHUB_PAT not set on this box: add the agent GitHub token to the vault, re-hydrate, then run this again' })
  const { w, id, core } = await pinned(box)
  const before = w.discord.posts(core.row().channel_id).length
  const r = await w.request('POST', `/installs/${id}/agent-repo`, admin)
  assert.equal(r.status, 200)
  assert.equal((await r.json()).status, 'skipped')
  const j = await journal(w, id)
  assert.deepEqual(agentRepoNotes(j), ['agent repo skipped: GITHUB_PAT not set on this box: add the agent GitHub token to the vault, re-hydrate, then run this again'])
  assert.equal(j.homework.find((h) => h.item === 'agent_github').state, 'pending')
  assert.equal(j.install.status, 'homework', 'a skip changes nothing else')
  assert.equal(w.discord.posts(core.row().channel_id).length, before)
})

test('agent-repo: a refusal from the script is a 502 with the stage journaled', async () => {
  const box = scriptedBox({ status: 'error', stage: 'repo', error: 'agentbot/behalfbot-test already exists and is not private; refusing to push the install into it' })
  const { w, id } = await pinned(box)
  const r = await w.request('POST', `/installs/${id}/agent-repo`, admin)
  assert.equal(r.status, 502)
  const body = await r.json()
  assert.equal(body.stage, 'repo')
  assert.deepEqual(agentRepoNotes(await journal(w, id)), [
    'agent repo failed at repo: agentbot/behalfbot-test already exists and is not private; refusing to push the install into it',
  ])
})

test('agent-repo: output that is not a result is a 502, and a token shape in it is redacted', async () => {
  const box = scriptedBox('something went wrong ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n')
  const { w, id } = await pinned(box)
  const r = await w.request('POST', `/installs/${id}/agent-repo`, admin)
  assert.equal(r.status, 502)
  assert.equal((await r.json()).stage, 'output')
  const j = JSON.stringify(await journal(w, id))
  assert.ok(!j.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'))
})

test('agent-repo: refused before the box when there is no server or the install is closed', async () => {
  const box = scriptedBox(OK)
  const w = makeWorld({ box })
  const { body } = await createInstall(w)
  const r = await w.request('POST', `/installs/${body.install_id}/agent-repo`, admin)
  assert.equal(r.status, 409)
  const p = await pinned(box)
  await p.w.request('POST', `/installs/${p.id}/close`, admin)
  const before = box.requests.length
  const closed = await p.w.request('POST', `/installs/${p.id}/agent-repo`, admin)
  assert.equal(closed.status, 409)
  assert.equal(box.requests.length, before)
})

test('agent-repo: the operator login comes from OPERATOR_GITHUB_LOGIN and is checked before use', async () => {
  const box = scriptedBox(OK)
  const { w, id } = await pinned(box, { ...ENV, OPERATOR_GITHUB_LOGIN: 'other-operator' })
  await w.request('POST', `/installs/${id}/agent-repo`, admin)
  assert.match(box.requests[0].cmd, /-e OPERATOR_GITHUB_LOGIN=other-operator /)

  const bad = scriptedBox(OK)
  const b = await pinned(bad, { ...ENV, OPERATOR_GITHUB_LOGIN: "x';reboot;'" })
  const r = await b.w.request('POST', `/installs/${b.id}/agent-repo`, admin)
  assert.equal(r.status, 500)
  assert.equal(bad.requests.length, 0)
  assert.match(agentRepoNotes(await journal(b.w, b.id))[0], /not attempted: refusing: OPERATOR_GITHUB_LOGIN/)
})

test('agentRepoName: first name, else the install id', () => {
  assert.equal(agentRepoName({ install_id: 'inst_01ABC', customer_name: 'Test Customer' }), 'behalfbot-test')
  assert.equal(agentRepoName({ install_id: 'inst_01ABC', customer_name: 'Zoë Ō' }), 'behalfbot-zoe')
  assert.equal(agentRepoName({ install_id: 'inst_01JX7Q', customer_name: null }), 'behalfbot-01jx7q')
  assert.equal(agentRepoName({ install_id: 'inst_01JX7Q', customer_name: '   ' }), 'behalfbot-01jx7q')
  assert.equal(agentRepoName({ install_id: 'inst_01JX7Q', customer_name: '😀' }), 'behalfbot-01jx7q')
  assert.throws(() => agentRepoCommand('ok', 'behalfbot-x y'))
  assert.throws(() => agentRepoCommand('-rf', 'behalfbot-x'))
})

test('agentRepoCommand: parses in sh as one docker exec with two env values and the fallback result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-repo-cmd-'))
  try {
    // A fake docker: records its args, then runs what follows the container
    // name, the way docker exec would inside the container.
    writeFileSync(
      join(dir, 'docker'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nshift\nwhile [ "$1" = -e ]; do shift 2; done\nshift\nexec "$@"\n`,
    )
    chmodSync(join(dir, 'docker'), 0o755)
    const cmd = agentRepoCommand('jacketyjax', 'behalfbot-test')
    const res = spawnSync('sh', ['-c', cmd], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')
    assert.deepEqual(args.slice(0, 7), ['exec', '-e', 'OPERATOR_GITHUB_LOGIN=jacketyjax', '-e', 'AGENT_REPO_NAME=behalfbot-test', 'behalfbot', 'sh'])
    // No chassis script on this machine, so the fallback line answers.
    assert.deepEqual(JSON.parse(res.stdout.trim()), {
      status: 'error',
      stage: 'script',
      error: 'provision-agent-repo.sh is not in the chassis container: update the chassis first',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('homework: agent_github is on every new install and gates the start like the rest', async () => {
  const w = makeWorld()
  const { body, core } = await createInstall(w, { ...STRIPE, purchase_id: 77 })
  const j = await journal(w, body.install_id)
  assert.ok(j.homework.some((h) => h.item === 'agent_github' && h.state === 'pending'))
  const welcome = w.discord.posts(core.row().channel_id)[0]
  assert.match(welcome, /○ Create a GitHub account for your agent and add its token/)
})
