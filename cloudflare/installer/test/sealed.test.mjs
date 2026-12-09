import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { ENV, makeWorld, createInstall } from './helpers.mjs'
import { KEY_ITEMS } from '../src/keyform.ts'
import { CIPHERTEXT_BYTES, SEALED_ITEMS } from '../src/sealed.ts'

const admin = { token: ENV.INSTALLER_ADMIN_SECRET }
const KEY_INTAKE = join(dirname(fileURLToPath(import.meta.url)), '../../../chassis/scripts/key-intake.py')
// Made up, shaped like the real thing. Not credentials.
const DISCORD = 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GabcDE.' + 'x'.repeat(38)
const PAT = 'github_pat_' + 'A1b2'.repeat(15)

const b64 = (u8) => Buffer.from(u8).toString('base64')

async function rsaKey(bits = 4096) {
  const kp = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: bits, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt'])
  return { kp, spki: b64(new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey))) }
}

let shared
const boxKey = async () => (shared ??= await rsaKey())

const sha256hex = (s) => createHash('sha256').update(s).digest('hex')

async function withBox(w, token = 'box-token-' + 'z'.repeat(30)) {
  const c = await createInstall(w)
  const id = c.body.install_id
  const { spki, kp } = await boxKey()
  const res = await w.request('PUT', `/installs/${id}/box-key`, { body: { public_key: spki, token_sha256: sha256hex(token) }, ...admin })
  assert.equal(res.status, 200)
  return { id, token, spki, kp, fp: (await res.json()).fp }
}

async function mintForm(w, id, items = ['discord_bot_token', 'github_pat']) {
  const res = await w.request('POST', `/installs/${id}/sealed-form`, { body: { items }, ...admin })
  assert.equal(res.status, 200)
  const body = await res.json()
  return { ...body, path: new URL(body.url, 'https://installer.test').pathname }
}

// The page's own script, pulled out of the served HTML and run in Node, so
// the test encrypts with exactly what the browser would run.
function clientFrom(html) {
  const m = /<script nonce="[0-9a-f]+">([\s\S]*?)<\/script>/.exec(html)
  assert.ok(m, 'page carries a nonce script')
  return new Function(`${m[1]}; return { bbSeal, bbFingerprint }`)()
}

const submit = (w, path, body) =>
  w.fetch(new Request(`https://installer.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
const boxGet = (w, id, token) => w.request('GET', `/installs/${id}/sealed`, { token })
const boxAck = (w, id, token, ids) => w.request('POST', `/installs/${id}/sealed/ack`, { body: { ids }, token })

test('sealed: key-intake.py item table matches KEY_ITEMS', () => {
  const py = JSON.parse(execFileSync('python3', [KEY_INTAKE, 'items'], { encoding: 'utf8' }))
  assert.deepEqual(Object.keys(py).sort(), [...SEALED_ITEMS].sort())
  for (const id of SEALED_ITEMS) {
    assert.equal(py[id].env, KEY_ITEMS[id].env, id)
    assert.equal(py[id].file, KEY_ITEMS[id].file, id)
    assert.equal(py[id].re, KEY_ITEMS[id].re.source, id)
  }
})

test('sealed: box key register is admin only, RSA-4096 only, fingerprint computed by the Worker', async () => {
  const w = makeWorld()
  const c = await createInstall(w)
  const p = `/installs/${c.body.install_id}/box-key`
  const { spki } = await boxKey()
  const good = { public_key: spki, token_sha256: sha256hex('t') }
  assert.equal((await w.request('PUT', p, { body: good, token: ENV.INSTALLER_SITE_SECRET })).status, 401)
  assert.equal((await w.request('PUT', p, { body: { ...good, token_sha256: 'nothex' }, ...admin })).status, 400)
  assert.equal((await w.request('PUT', p, { body: { ...good, public_key: 'AAAA' }, ...admin })).status, 400)
  const small = await rsaKey(2048)
  assert.equal((await w.request('PUT', p, { body: { ...good, public_key: small.spki }, ...admin })).status, 400)
  const res = await w.request('PUT', p, { body: { ...good, fp: 'SHA256:forged' }, ...admin })
  assert.equal(res.status, 200)
  const want = 'SHA256:' + createHash('sha256').update(Buffer.from(spki, 'base64')).digest('base64').replace(/=+$/, '')
  assert.equal((await res.json()).fp, want)
})

test('sealed: form needs a box key, refuses hetzner_token and unknown items', async () => {
  const w = makeWorld()
  const c = await createInstall(w)
  const p = `/installs/${c.body.install_id}/sealed-form`
  assert.equal((await w.request('POST', p, { body: { items: ['github_pat'] }, ...admin })).status, 409)
  const { id } = await withBox(w)
  const q = `/installs/${id}/sealed-form`
  assert.equal((await w.request('POST', q, { body: { items: ['github_pat'] }, token: ENV.INSTALLER_SITE_SECRET })).status, 401)
  assert.equal((await w.request('POST', q, { body: { items: ['hetzner_token'] }, ...admin })).status, 400)
  assert.equal((await w.request('POST', q, { body: { items: ['ssh_private_key'] }, ...admin })).status, 400)
  const f = await mintForm(w, id)
  assert.match(f.box_key_fp, /^SHA256:/)
  assert.match(f.path, /^\/s\/inst_/)
})

test('sealed: page carries the key and a CSP nonce, no input has a name, fingerprint matches', async () => {
  const w = makeWorld()
  const { id, fp } = await withBox(w)
  const f = await mintForm(w, id)
  const page = await w.fetch(new Request(`https://installer.test${f.path}`))
  assert.equal(page.status, 200)
  const csp = page.headers.get('content-security-policy')
  const nonce = /'nonce-([0-9a-f]+)'/.exec(csp)[1]
  assert.match(csp, /form-action 'none'/)
  const html = await page.text()
  assert.ok(html.includes(`nonce="${nonce}"`))
  assert.ok(!/<input[^>]*\sname=/.test(html), 'no input can ever be form-submitted')
  const client = clientFrom(html)
  const data = JSON.parse(/<script type="application\/json" id="sealed-data">(.*?)<\/script>/.exec(html)[1])
  assert.equal(await client.bbFingerprint(data.spki), fp)
  assert.equal((await w.fetch(new Request(`https://installer.test/s/${id}/${'A'.repeat(32)}`))).status, 404)
})

test('sealed: the plaintext key form cannot take a sealed token', async () => {
  const w = makeWorld()
  const { id } = await withBox(w)
  const f = await mintForm(w, id)
  const token = f.path.split('/').at(-1)
  assert.equal((await w.fetch(new Request(`https://installer.test/k/${id}/${token}`))).status, 404)
})

test('sealed: submit stores ciphertext only, single use; box fetch needs its own token; ack deletes', async () => {
  const w = makeWorld()
  const { id, token, kp } = await withBox(w)
  const f = await mintForm(w, id)
  const client = clientFrom(await (await w.fetch(new Request(`https://installer.test${f.path}`))).text())
  const { spki } = await boxKey()

  // Plaintext and wrong-sized blobs are refused before they are stored.
  assert.equal((await submit(w, f.path, { sealed: { github_pat: PAT } })).status, 400)
  assert.equal((await submit(w, f.path, { sealed: { github_pat: b64(randomBytes(256)) } })).status, 400)
  const ct = await client.bbSeal(spki, id, 'discord_bot_token', DISCORD)
  assert.equal((await submit(w, f.path, { sealed: { openai_api_key: ct } })).status, 400, 'not on this form')

  const res = await submit(w, f.path, { sealed: { discord_bot_token: ct } })
  assert.equal(res.status, 200)
  assert.equal((await submit(w, f.path, { sealed: { discord_bot_token: ct } })).status, 404, 'single use')
  assert.equal((await w.fetch(new Request(`https://installer.test${f.path}`))).status, 404)

  const stored = JSON.stringify([...w.stores.get(id).map.values()])
  assert.ok(!stored.includes(DISCORD), 'no plaintext in DO storage')
  const journal = JSON.stringify(await (await w.request('GET', `/installs/${id}/journal`, admin)).json())
  assert.ok(!journal.includes(DISCORD) && !journal.includes(token))

  assert.equal((await boxGet(w, id, 'wrong-token')).status, 401)
  assert.equal((await boxGet(w, id, ENV.INSTALLER_ADMIN_SECRET)).status, 401, 'admin bearer is not the box token')
  const got = await (await boxGet(w, id, token)).json()
  assert.equal(got.blobs.length, 1)
  assert.equal(Buffer.from(got.blobs[0].ct, 'base64').length, CIPHERTEXT_BYTES)
  const pt = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, kp.privateKey, Buffer.from(got.blobs[0].ct, 'base64')))
  assert.equal(pt, `bbsealed1\n${id}\ndiscord_bot_token\n${DISCORD}`)

  assert.equal((await boxGet(w, id, token)).status, 200, 'fetch does not delete')
  assert.equal((await boxAck(w, id, 'wrong-token', [got.blobs[0].id])).status, 401)
  assert.deepEqual((await (await boxAck(w, id, token, [got.blobs[0].id])).json()).deleted, [got.blobs[0].id])
  assert.equal((await (await boxGet(w, id, token)).json()).blobs.length, 0)
})

test('sealed: form and blobs expire; re-registering the box key voids both', async () => {
  const w = makeWorld()
  const { id, token } = await withBox(w)
  const f = await mintForm(w, id)
  const { spki } = await boxKey()
  const client = clientFrom(await (await w.fetch(new Request(`https://installer.test${f.path}`))).text())
  assert.equal((await submit(w, f.path, { sealed: { github_pat: await client.bbSeal(spki, id, 'github_pat', PAT) } })).status, 200)
  w.clock.advance(25 * 3600 * 1000)
  assert.equal((await (await boxGet(w, id, token)).json()).blobs.length, 0, 'blob TTL')
  const f2 = await mintForm(w, id)
  w.clock.advance(25 * 3600 * 1000)
  assert.equal((await w.fetch(new Request(`https://installer.test${f2.path}`))).status, 404, 'form TTL')

  const f3 = await mintForm(w, id)
  assert.equal((await submit(w, f3.path, { sealed: { github_pat: await client.bbSeal(spki, id, 'github_pat', PAT) } })).status, 200)
  const f4 = await mintForm(w, id)
  const other = await rsaKey()
  const res = await w.request('PUT', `/installs/${id}/box-key`, { body: { public_key: other.spki, token_sha256: sha256hex(token) }, ...admin })
  assert.equal((await res.json()).replaced, true)
  assert.equal((await (await boxGet(w, id, token)).json()).blobs.length, 0, 'blobs voided')
  assert.equal((await w.fetch(new Request(`https://installer.test${f4.path}`))).status, 404, 'form voided')
})

test('sealed: close deletes box key and blobs', async () => {
  const w = makeWorld()
  const { id, token } = await withBox(w)
  assert.equal((await w.request('POST', `/installs/${id}/close`, admin)).status, 200)
  assert.equal((await boxGet(w, id, token)).status, 401)
})

test('plaintext key form: KEYFORM_PLAINTEXT=off refuses box items, still takes hetzner_token', async () => {
  const w = makeWorld({ env: { ...ENV, KEYFORM_PLAINTEXT: 'off' } })
  const c = await createInstall(w)
  const p = `/installs/${c.body.install_id}/keyform`
  assert.equal((await w.request('POST', p, { body: { user: 'mochii', items: ['discord_bot_token'] }, ...admin })).status, 409)
  assert.equal((await w.request('POST', p, { body: { user: 'mochii', items: ['hetzner_token'] }, ...admin })).status, 200)
})

// End to end: the real key-intake.py makes the box key with openssl, the
// operator registers it, the browser code from the served page seals the
// values, and key-intake.py pulls them over HTTP, decrypts with openssl,
// writes the env files and acks.
test('sealed round trip: browser WebCrypto in, key-intake.py + openssl out', async (t) => {
  const w = makeWorld()
  const c = await createInstall(w)
  const id = c.body.install_id
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const ch of req) chunks.push(ch)
    const body = chunks.length ? Buffer.concat(chunks) : undefined
    const r = await w.fetch(new Request(`https://installer.test${req.url}`, { method: req.method, headers: req.headers, body }))
    res.writeHead(r.status, Object.fromEntries(r.headers))
    res.end(Buffer.from(await r.arrayBuffer()))
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const dir = mkdtempSync(join(tmpdir(), 'key-intake-'))
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const env = { ...process.env, KEY_INTAKE_ETC: join(dir, 'etc'), KEY_INTAKE_HOME: join(dir, 'home'), KEY_INTAKE_ALLOW_HTTP: '1' }
  // Async: the Worker answers from this same event loop, so a sync spawn
  // would deadlock against it.
  const run = (...args) =>
    new Promise((ok) => {
      const p = spawn('python3', [KEY_INTAKE, ...args], { env })
      let stdout = ''
      let stderr = ''
      p.stdout.on('data', (d) => (stdout += d))
      p.stderr.on('data', (d) => (stderr += d))
      p.on('close', (status) => ok({ status, stdout, stderr }))
    })
  const user = userInfo().username

  const init = (await run('init', '--worker', `http://127.0.0.1:${server.address().port}`, '--install', id, '--user', user))
  assert.equal(init.status, 0, init.stderr)
  const out = JSON.parse(init.stdout.trim())
  assert.equal(statSync(join(dir, 'etc', 'box-key.pem')).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'etc', 'token')).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'etc')).mode & 0o777, 0o700)
  const boxToken = readFileSync(join(dir, 'etc', 'token'), 'utf8').trim()
  assert.ok(!init.stdout.includes(boxToken), 'init prints the token hash, never the token')
  assert.equal(out.token_sha256, sha256hex(boxToken))

  const reg = await w.request('PUT', `/installs/${id}/box-key`, { body: { public_key: out.public_key, token_sha256: out.token_sha256 }, ...admin })
  assert.equal(reg.status, 200)
  const registeredFp = (await reg.json()).fp
  assert.equal(registeredFp, out.fp, 'Worker and openssl agree on the fingerprint')
  assert.equal((await run('fingerprint')).stdout.trim(), out.fp)

  const f = await mintForm(w, id, ['discord_bot_token', 'github_pat'])
  const html = await (await w.fetch(new Request(`https://installer.test${f.path}`))).text()
  const client = clientFrom(html)
  const data = JSON.parse(/<script type="application\/json" id="sealed-data">(.*?)<\/script>/.exec(html)[1])
  assert.equal(await client.bbFingerprint(data.spki), out.fp, 'the page shows the fingerprint the box prints')
  const sealed = {
    discord_bot_token: await client.bbSeal(data.spki, data.install, 'discord_bot_token', DISCORD),
    github_pat: await client.bbSeal(data.spki, data.install, 'github_pat', PAT),
  }
  assert.equal((await submit(w, f.path, { sealed })).status, 200)

  const pull = (await run('pull'))
  assert.equal(pull.status, 0, pull.stderr)
  assert.ok(!pull.stdout.includes(DISCORD) && !pull.stdout.includes(PAT) && !pull.stderr.includes(DISCORD), 'values never printed')
  assert.match(pull.stdout, /saved discord_bot_token/)
  const discordEnv = join(dir, 'home', '.claude/channels/discord/.env')
  assert.equal(readFileSync(discordEnv, 'utf8'), `DISCORD_BOT_TOKEN=${DISCORD}\n`)
  assert.equal(statSync(discordEnv).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'home', '.claude')).mode & 0o777, 0o700)
  assert.equal(statSync(discordEnv).uid, userInfo().uid)
  assert.equal(readFileSync(join(dir, 'home', '.behalfbot/.env'), 'utf8'), `GITHUB_PAT=${PAT}\n`)
  assert.equal((await (await boxGet(w, id, boxToken)).json()).blobs.length, 0, 'acked blobs are gone')
  assert.equal((await run('pull')).stdout.trim(), 'nothing waiting')

  // A blob sealed for another item is refused on the box, then acked away.
  const f2 = await mintForm(w, id, ['openai_api_key'])
  const swapped = await client.bbSeal(data.spki, data.install, 'github_pat', PAT)
  assert.equal((await submit(w, f2.path, { sealed: { openai_api_key: swapped } })).status, 200)
  const bad = (await run('pull'))
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /refused openai_api_key: sealed for a different item/)
  assert.ok(!readFileSync(join(dir, 'home', '.behalfbot/.env'), 'utf8').includes('OPENAI_API_KEY'))
  assert.equal((await (await boxGet(w, id, boxToken)).json()).blobs.length, 0)
})
