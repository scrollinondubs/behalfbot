import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ENV, PIN, makeWorld, createInstall } from './helpers.mjs'
import { writeEnvCommand, KEY_ITEMS, parseKeyFormCreate } from '../src/keyform.ts'

const admin = { token: ENV.INSTALLER_ADMIN_SECRET }
// Made up, shaped like a Discord bot token. Not a credential.
const DISCORD = 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GabcDE.' + 'x'.repeat(38)
const HZ = 'hz' + 'Q7'.repeat(31)

async function withForm(w, items = ['discord_bot_token', 'hetzner_token']) {
  const c = await createInstall(w)
  const id = c.body.install_id
  assert.equal((await w.request('POST', `/installs/${id}/server`, { body: { server_ip: PIN.serverIp, host_key_fp: PIN.hostKeyFp }, ...admin })).status, 200)
  const res = await w.request('POST', `/installs/${id}/keyform`, { body: { user: 'mochii', items }, ...admin })
  assert.equal(res.status, 200)
  const { url } = await res.json()
  return { id, path: new URL(url, 'https://installer.test').pathname }
}

const form = (w, path, fields) =>
  w.fetch(new Request(`https://installer.test${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }))

test('key form: admin mints a link; only listed items, validated user', async () => {
  const w = makeWorld()
  const c = await createInstall(w)
  const p = `/installs/${c.body.install_id}/keyform`
  assert.equal((await w.request('POST', p, { body: { user: 'mochii', items: ['discord_bot_token'] }, token: ENV.INSTALLER_SITE_SECRET })).status, 401)
  assert.equal((await w.request('POST', p, { body: { user: 'Root;rm', items: ['discord_bot_token'] }, ...admin })).status, 400)
  assert.equal((await w.request('POST', p, { body: { user: 'mochii', items: ['ssh_private_key'] }, ...admin })).status, 400)
  assert.equal(parseKeyFormCreate({ user: 'mochii', items: ['github_pat', 'github_pat'] }).items.length, 1)
})

test('key form: page renders, wrong token is a 404, value goes to the box over stdin only', async () => {
  const w = makeWorld()
  const { id, path } = await withForm(w)
  const page = await w.fetch(new Request(`https://installer.test${path}`))
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Discord token/)
  assert.equal((await w.fetch(new Request(`https://installer.test/k/${id}/${'A'.repeat(32)}`))).status, 404)

  const res = await form(w, path, { discord_bot_token: DISCORD, hetzner_token: HZ })
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(!html.includes(DISCORD))
  assert.match(html, /Saved/)
  const sent = w.box.requests.at(-1).body
  assert.ok(!sent.cmd.includes(DISCORD), 'the token never rides in the command')
  assert.equal(Buffer.from(sent.stdin_b64, 'base64').toString('utf8'), DISCORD)
  assert.match(sent.cmd, /\/home\/mochii\/\.claude\/channels\/discord\/\.env/)
  assert.equal(await w.stores.get(id).get('hetzner_token'), HZ)
  const journal = JSON.stringify(await (await w.request('GET', `/installs/${id}/journal`, admin)).json())
  assert.ok(!journal.includes(DISCORD) && !journal.includes(HZ), 'no value in the journal')
})

test('key form: a malformed value is refused with a note and nothing is sent', async () => {
  const w = makeWorld()
  const { path } = await withForm(w, ['discord_bot_token'])
  const before = w.box.requests.length
  const html = await (await form(w, path, { discord_bot_token: 'not a token' })).text()
  assert.match(html, /doesn&#39;t look like/)
  assert.equal(w.box.requests.length, before)
})

test('key form: link expires', async () => {
  const w = makeWorld()
  const { path } = await withForm(w, ['discord_bot_token'])
  w.clock.advance(25 * 3600 * 1000)
  assert.equal((await w.fetch(new Request(`https://installer.test${path}`))).status, 404)
})

test('writeEnvCommand: fixed pieces only', () => {
  const cmd = writeEnvCommand('mochii', KEY_ITEMS.github_pat)
  assert.match(cmd, /^set -e; umask 077; f='\/home\/mochii\/\.behalfbot\/\.env'/)
  assert.match(cmd, /v=\$\(cat\)/)
})

test('writeEnvCommand: chowns every directory it may create, not just the last', () => {
  const cmd = writeEnvCommand('mochii', KEY_ITEMS.discord_bot_token)
  const chown = cmd.split('; ').find((p) => p.startsWith('chown '))
  assert.equal(
    chown,
    `chown mochii:mochii "$f" '/home/mochii/.claude' '/home/mochii/.claude/channels' '/home/mochii/.claude/channels/discord'`,
  )
})
