// FounderOS Autopilot sessions (founder-os/autopilot.mjs).
//
// Nothing here is mocked at the seam under test. The relay is the installer
// Worker's real router and AutopilotCore (cloudflare/installer), reached with
// the driver bearer; VCL is the reference mock; the "model" is a script that
// starts the real stdio tool server claude would start and calls its tools
// over JSON-RPC. The founder's browser is a fake extension socket.
//
// What the tests prove: a key the browser hands over reaches VCL
// /tracking-setup/secret and nothing else, the model never holds the relay
// bearer or the ledger token, and every way a session can end releases the
// founder's browser and tells VCL.

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockVcl } from './mock-vcl.mjs'
import { ENV as RELAY_ENV, makeWorld } from '../../../installer/test/helpers.mjs'
import { CODE_TTL_MS } from '../../../installer/src/autopilot.ts'
import {
  AUTOPILOT_SKILLS, TOOLS_SERVER_PATH, Scrubber, createRelayClient, createTools, executeAutopilotSession,
  prepareAutopilotSession, startBridge, validateAutopilotRequest,
} from '../autopilot.mjs'
import { prepareSession } from '../session.mjs'
import { RELAY_URL_HEADER, createFounderOsServer } from '../server.mjs'

const API_KEY = 'sk-ant-test-dedicated-key'
const RELAY_URL = 'https://relay.test'
const DRIVER = RELAY_ENV.AUTOPILOT_DRIVER_SECRET
const PROJECT = '7c1f0a52-venture'
const CUSTOMER = `fos-${PROJECT}`
// What the Worker adds to the internal /session request.
const RELAY_HEADERS = { authorization: `Bearer ${DRIVER}`, [RELAY_URL_HEADER]: RELAY_URL }

// Built at run time so no key-shaped string sits in the repo.
const hex = n => randomBytes(n).toString('hex')

let vcl, world, A, B, workRoot, logs, amplitudeApiKey, amplitudeSecretKey

beforeEach(async () => {
  vcl = await startMockVcl()
  A = vcl.addFounder({ stage: 1, name: 'Founder A' })
  B = vcl.addFounder({ stage: 1, name: 'Founder B' })
  // The relay runs on the real clock here, so its code and liveness windows
  // line up with the shim's.
  world = makeWorld({ clock: { now: () => Date.now(), advance() {} } })
  workRoot = mkdtempSync(join(tmpdir(), 'fos-autopilot-'))
  logs = []
  amplitudeApiKey = hex(16)
  amplitudeSecretKey = hex(16)
  // What Amplitude would accept, for the mock's connect proof.
  vcl.tracking.amplitude = { apiKey: amplitudeApiKey, secretKey: amplitudeSecretKey }
})

afterEach(async () => {
  await vcl.close()
  rmSync(workRoot, { recursive: true, force: true })
})

const relayFetch = (url, init) => world.fetch(new Request(url, init))
const relay = () => ({ url: RELAY_URL, secret: DRIVER })

function deps(extra = {}) {
  return {
    workRoot,
    apiBase: vcl.baseUrl,
    apiKey: API_KEY,
    relayFetchImpl: relayFetch,
    pairPollMs: 5,
    // Settle pauses (0.7 to 1.5 s after a click or navigate) shrink to 2 ms;
    // a long sleep stays long, so the stop() test proves an abort wakes it.
    sleep: (ms, signal) => new Promise(resolve => {
      const t = setTimeout(resolve, ms > 10_000 ? ms : Math.min(ms, 2))
      signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
    }),
    pacing: 'off',
    log: line => logs.push(line),
    parentEnv: { PATH: process.env.PATH, HOME: '/home/executor', BEHALFBOT_ANTHROPIC_API_KEY: API_KEY, FOUNDER_OS_VCL_API_BASE: vcl.baseUrl },
    ...extra,
  }
}

function body(extra = {}) {
  const skill = extra.skill ?? 'setup-tracking'
  return {
    founder_id: A,
    skill,
    project_id: PROJECT,
    site_host: 'acme-rockets.com',
    blog_host: 'blog.acme-rockets.com',
    blog_kind: 'substack',
    ...extra,
    session_token: extra.session_token ?? vcl.mintToken(A, { skill, ttlMs: 90 * 60 * 1000 }),
  }
}

const until = async (fn, what, ms = 4000) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 5))
  }
}

// The fake page: an Amplitude settings screen. Ref 11 shows the API key as
// text (as Amplitude does), ref 12 is the secret key field.
function page() {
  return [
    { ref: 10, role: 'heading', name: 'Project settings', depth: 0 },
    { ref: 11, role: 'StaticText', name: `API Key ${amplitudeApiKey}`, depth: 1 },
    { ref: 12, role: 'textbox', name: 'Secret Key', depth: 1, filled: true },
    { ref: 13, role: 'textbox', name: 'Amplitude API key (GTM tag)', depth: 1, filled: false },
    { ref: 14, role: 'button', name: 'Save', depth: 1 },
  ]
}

function browserAnswer(cmd) {
  if (cmd.op === 'cdp' && cmd.method === 'Accessibility.getFullAXTree') return { ok: true, result: page() }
  if (cmd.op === 'save_secret') return { ok: true, secret: true, value: cmd.ref === 11 ? amplitudeApiKey : cmd.ref === 12 ? amplitudeSecretKey : '' }
  if (cmd.op === 'challenge') return { ok: true, result: { kind: null } }
  if (cmd.op === 'human_step') return { ok: true, result: 'done' }
  return { ok: true, result: null }
}

// The founder: reads the pairing code from VCL, types it into the extension,
// and the extension opens its socket. `skip` codes are ones already used.
async function founderPairs({ answer = browserAnswer, after = 0 } = {}) {
  const code = await until(() => vcl.tracking.statuses.filter(s => s.status === 'pairing')[after]?.pair_code, 'a pairing code in VCL')
  const res = await world.request('POST', '/autopilot/pair', { body: { code } })
  assert.equal(res.status, 200)
  const paired = await res.json()
  const conn = await world.autopilot.connect(new Request(`${RELAY_URL}/autopilot/ws?token=${paired.token}`, { headers: { upgrade: 'websocket' } }))
  const ws = conn.ws
  // The extension tells the relay which page the tab is on: at hello, and
  // again after each navigation.
  const tab = url => world.autopilot.core.onMessage(ws, JSON.stringify({ type: 'tab', tab_url: url }))
  await world.autopilot.core.onMessage(ws, JSON.stringify({ type: 'hello', tab_url: paired.start_url }))
  ws.answer = cmd => {
    if (cmd.op === 'cdp' && cmd.method === 'Page.navigate') tab(cmd.params.url)
    return answer(cmd)
  }
  return { code, paired, ws, tab }
}

// Stands in for the claude binary. It records what claude would have been
// given, starts the real stdio tool server from its --mcp-config exactly as
// claude would, and runs `script(call, rec)` as the model.
function scriptedClaude(script) {
  const calls = []
  const spawnImpl = (bin, args, opts) => {
    const rec = { bin, args, opts, stdin: '', tools: [], results: [] }
    calls.push(rec)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.stdin.setEncoding('utf8')
    child.stdin.on('data', c => (rec.stdin += c))
    let mcp = null
    let killed = false
    child.kill = () => {
      killed = true
      mcp?.kill()
    }
    ;(async () => {
      const cfg = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.autopilot
      rec.mcp = cfg
      mcp = spawn(cfg.command, cfg.args, { env: { ...opts.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      const waiting = new Map()
      createInterface({ input: mcp.stdout }).on('line', line => {
        const msg = JSON.parse(line)
        waiting.get(msg.id)?.(msg)
      })
      let id = 0
      const rpc = (method, params) => new Promise(resolve => {
        waiting.set(++id, resolve)
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
      await rpc('initialize', { protocolVersion: '2025-06-18' })
      rec.tools = (await rpc('tools/list')).result.tools.map(t => t.name)
      const call = async (name, a = {}) => {
        const r = (await rpc('tools/call', { name, arguments: a })).result
        const out = { name, text: r.content[0].text, isError: r.isError }
        rec.results.push(out)
        return out
      }
      const text = await script(call, rec)
      mcp.kill()
      if (killed) return
      child.stdout.end(JSON.stringify({ result: text, usage: { input_tokens: 10, output_tokens: 5 } }))
      child.emit('close', 0)
    })().catch(err => {
      mcp?.kill()
      if (killed) return
      child.stderr.end(String(err?.stack || err))
      child.stdout.end('')
      child.emit('close', 1)
    })
    return child
  }
  return { spawnImpl, calls }
}

// The whole skill, as a model would walk it.
async function fullSetup(call) {
  await call('human_step', { text: 'Sign in to Amplitude, then press Done.' })
  await call('snapshot')
  await call('save_secret', { ref: 11, item: 'amplitude_api_key' })
  await call('save_secret', { ref: '[12]', item: 'amplitude_secret_key' })
  await call('report_progress', { step: 'amplitude', message: 'Amplitude keys saved' })
  await call('navigate', { url: 'https://tagmanager.google.com/' })
  await call('snapshot')
  await call('type', { ref: 13, saved_item: 'amplitude_api_key', clear: true })
  await call('click', { ref: 14 })
  await call('wait', { text: 'project settings' })
  await call('scroll', { dy: 400 })
  await call('report_result', { gtm_container_id: 'GTM-ABC1234', amplitude_region: 'EU', events: { engaged: ['page_scrolled'], actions: ['signup_completed'], purchase: ['order_paid'] }, notes: 'Tag is live.' })
  await call('report_reach_email', { rows: [{ campaign: 'founderos-is-live', opens: 143 }] })
  return 'Tracking is set up. Nothing left for you to do.'
}

async function run(reqBody, script, extra = {}) {
  const claude = scriptedClaude(script)
  const session = await prepareAutopilotSession(reqBody, relay(), deps())
  const [outcome, founder] = await Promise.all([
    executeAutopilotSession(session, deps({ spawnImpl: claude.spawnImpl, ...extra })),
    founderPairs(extra.founder),
  ])
  return { outcome, founder, claude, session, rec: claude.calls[0] }
}

function customerSessions() {
  return world.autopilot.core['rows']('SELECT s.session_id FROM ap_session s JOIN ap_customer c ON c.customer_id = s.install_id WHERE c.name_key = ?', CUSTOMER)
}

// --- the happy path -------------------------------------------------------------

test('setup-tracking: pairs, drives the browser, saves both keys to VCL and reports done', async () => {
  const { outcome, founder, rec } = await run(body(), fullSetup)
  assert.equal(outcome.status, 'completed', JSON.stringify({ outcome, results: rec?.results, logs }))
  assert.equal(outcome.reply, 'Tracking is set up. Nothing left for you to do.')

  // Shim code opened the relay session with the venture's own sites added.
  assert.match(founder.code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/)
  assert.deepEqual(founder.paired.allow, ['amplitude.com', 'tagmanager.google.com', 'accounts.google.com', 'substack.com', 'acme-rockets.com', 'blog.acme-rockets.com'])

  // What the founder's UI saw, in order.
  const seen = vcl.tracking.statuses.map(s => s.status)
  assert.deepEqual(seen, ['pairing', 'running', 'human_step', 'running', 'running', 'done'])
  assert.ok(vcl.tracking.statuses.every(s => s.founder_id === A))
  assert.equal(vcl.tracking.statuses[2].message, 'Sign in to Amplitude, then press Done.')
  assert.deepEqual({ step: vcl.tracking.statuses[4].step, message: vcl.tracking.statuses[4].message }, { step: 'amplitude', message: 'Amplitude keys saved' })
  assert.equal(vcl.tracking.statuses.at(-1).message, outcome.reply)

  assert.deepEqual(vcl.tracking.secrets, [
    { founder_id: A, item: 'amplitude_api_key', value: amplitudeApiKey },
    { founder_id: A, item: 'amplitude_secret_key', value: amplitudeSecretKey },
  ])
  assert.deepEqual(vcl.tracking.results, [{
    founder_id: A, gtm_container_id: 'GTM-ABC1234', amplitude_region: 'eu',
    events: { engaged: ['page_scrolled'], actions: ['signup_completed'], purchase: ['order_paid'] }, notes: 'Tag is live.',
  }])
  assert.deepEqual(vcl.tracking.reachEmail, [{ founder_id: A, rows: [{ campaign: 'founderos-is-live', opens: 143 }] }])
  assert.equal(vcl.sessionResults.length, 1)
  assert.equal(vcl.sessionResults[0].status, 'completed')

  // The relay session is gone and the founder's tab is released.
  assert.equal(founder.ws.closed.code, 1000)
  assert.equal(customerSessions().length, 0)
  assert.equal(world.autopilot.core['rows']('SELECT * FROM ap_secret').length, 0)
  assert.deepEqual(readdirSync(workRoot), [])
})

test('a saved key reaches VCL /tracking-setup/secret and nothing else: not the model, a log, a journal or any other request', async () => {
  const { outcome, founder, rec } = await run(body(), async call => {
    await fullSetup(call)
    // After takeSecret the relay no longer cuts the value out of a snapshot;
    // the API key is on the page as plain text.
    await call('snapshot')
    await call('wait', { text: 'api key' })
    await call('report_progress', { step: 'check', message: `the key is ${amplitudeApiKey}` })
    await call('report_result', { notes: `secret ${amplitudeSecretKey} and ${Buffer.from(amplitudeSecretKey).toString('base64')}` })
    return `Done. Your API key is ${amplitudeApiKey}.`
  })
  assert.equal(outcome.status, 'completed')
  const keys = [amplitudeApiKey, amplitudeSecretKey, Buffer.from(amplitudeSecretKey).toString('base64')]
  const holds = text => keys.some(k => String(text).includes(k))

  // The model: every tool result it got back.
  assert.ok(rec.results.length >= 15)
  for (const r of rec.results) assert.ok(!holds(r.text), `tool ${r.name} returned a key`)
  const snapshots = rec.results.filter(r => r.name === 'snapshot')
  // Before save_secret the key is on the page as text and is cut by shape;
  // afterwards it is cut by value.
  assert.match(snapshots[0].text, /API Key \[key hidden\]/)
  assert.match(snapshots.at(-1).text, /API Key \[saved amplitude_api_key\]/)
  assert.deepEqual(rec.results.filter(r => r.name === 'save_secret').map(r => JSON.parse(r.text)), [
    { saved: true, item: 'amplitude_api_key' },
    { saved: true, item: 'amplitude_secret_key' },
  ])
  // What claude was started with.
  assert.ok(!holds(JSON.stringify({ args: rec.args, env: rec.opts.env, stdin: rec.stdin })))

  // VCL: the two secret posts carry the values; no other request does.
  const secretPosts = vcl.requests.filter(r => r.url === '/tracking-setup/secret')
  assert.equal(secretPosts.length, 2)
  for (const r of vcl.requests) {
    if (r.url === '/tracking-setup/secret') continue
    assert.ok(!holds(`${r.url} ${r.body}`), `${r.method} ${r.url} carried a key`)
  }
  assert.match(vcl.tracking.statuses.find(s => s.step === 'check').message, /the key is \[saved amplitude_api_key\]/)
  assert.ok(!holds(JSON.stringify(vcl.sessionResults)))
  assert.ok(!holds(JSON.stringify(outcome)))

  // Logs and the relay journal.
  assert.ok(!holds(logs.join('\n')))
  const journal = world.autopilot.core['rows']('SELECT line FROM ap_journal').map(j => j.line).join('\n')
  assert.ok(!holds(journal))
  assert.match(journal, /secret captured for vault item "amplitude_secret_key"/)

  // The one place the API key is allowed to travel besides VCL: typed into
  // the GTM field in the founder's own browser, by shim code.
  const typed = founder.ws.commands().filter(c => c.op === 'type')
  assert.equal(typed.length, 1)
  assert.equal(typed[0].text, amplitudeApiKey)
  assert.equal(typed[0].ref, 13)
  assert.ok(!holds(typed[0].label))
  assert.equal(rec.results.find(r => r.name === 'type').text, 'typed the saved amplitude_api_key into textbox "Amplitude API key (GTM tag)"')
  for (const c of founder.ws.commands()) if (c.op !== 'type') assert.ok(!holds(JSON.stringify(c)), `${c.op} carried a key to the browser`)
})

test('claude gets no built-in tools, no relay bearer and no ledger token; its tool server holds only a loopback token', async () => {
  const reqBody = body()
  const { rec } = await run(reqBody, fullSetup)
  const { args, opts } = rec

  assert.deepEqual(Object.keys(opts.env).sort(), ['ANTHROPIC_API_KEY', 'HOME', 'MCP_TOOL_TIMEOUT', 'PATH'])
  const everything = JSON.stringify({ args, env: opts.env, stdin: rec.stdin, mcp: rec.mcp })
  for (const secret of [DRIVER, reqBody.session_token, RELAY_URL, 'relay.test', vcl.baseUrl, RELAY_ENV.INSTALLER_ADMIN_SECRET]) {
    assert.ok(!everything.includes(secret), `claude was given ${secret}`)
  }
  assert.ok(args.includes('--bare'))
  assert.ok(args.includes('--strict-mcp-config'))
  assert.equal(args[args.indexOf('--tools') + 1], '')
  const denied = args[args.indexOf('--disallowedTools') + 1].split(',')
  for (const tool of ['Bash', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Task']) assert.ok(denied.includes(tool), tool)
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',')
  assert.ok(allowed.every(t => t.startsWith('mcp__autopilot__')), allowed.join(','))
  assert.ok(!args.includes('--add-dir'))

  assert.deepEqual(Object.keys(rec.mcp.env).sort(), ['AUTOPILOT_BRIDGE_TOKEN', 'AUTOPILOT_BRIDGE_URL'])
  assert.match(rec.mcp.env.AUTOPILOT_BRIDGE_URL, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.deepEqual(rec.mcp.args, [TOOLS_SERVER_PATH])
  assert.deepEqual(rec.tools, ['snapshot', 'click', 'type', 'navigate', 'scroll', 'wait', 'human_step', 'human_step_wait', 'save_secret', 'report_progress', 'report_result', 'report_reach_email', 'report_post_history'])
  // The bridge is gone with the session.
  await assert.rejects(fetch(`${rec.mcp.env.AUTOPILOT_BRIDGE_URL}/tools`, { headers: { authorization: `Bearer ${rec.mcp.env.AUTOPILOT_BRIDGE_TOKEN}` } }))
})

test('page text is data: the prompt marks it untrusted and the skill arrives from VCL', async () => {
  const { rec } = await run(body({ message: 'Use my existing project.' }), fullSetup)
  const system = rec.args[rec.args.indexOf('--append-system-prompt') + 1]
  assert.match(system, /untrusted/)
  assert.match(system, /human_step/)
  assert.match(rec.stdin, /# SKILL \(setup-tracking\)/)
  assert.match(rec.stdin, /Set up tracking \(fixture\)/)
  assert.match(rec.stdin, /"site_host": "acme-rockets\.com"/)
  assert.match(rec.stdin, /# FOUNDER MESSAGE\nUse my existing project\./)
})

// --- what a tool refuses --------------------------------------------------------

test('tools refuse what the skill has no use for, before anything reaches the browser or VCL', async () => {
  const { outcome, founder, rec } = await run(body(), async call => {
    await call('snapshot')
    await call('save_secret', { ref: 12, item: 'stripe_secret_key' })
    await call('save_secret', { ref: 12, item: 'Places key' })
    await call('save_secret', { ref: 99, item: 'amplitude_api_key' })
    await call('type', { ref: 13, text: 'x', saved_item: 'amplitude_api_key' })
    await call('type', { ref: 13 })
    await call('type', { ref: 13, saved_item: 'amplitude_secret_key' })
    await call('navigate', { url: 'http://tagmanager.google.com/' })
    await call('navigate', { url: 'javascript:alert(1)' })
    await call('report_result', { gtm_container_id: 'not-a-container' })
    await call('report_result', { amplitude_region: 'mars' })
    await call('report_result', {})
    await call('report_reach_email', { rows: [{ campaign: 'x', opens: -1 }] })
    await call('report_reach_email', { rows: [] })
    await call('human_step', { text: 'x'.repeat(301) })
    await call('screenshot')
    await call('report_result', { notes: 'partial' })
    return 'stopped'
  })
  assert.equal(outcome.status, 'completed')
  const r = rec.results
  assert.match(r[1].text, /item must be one of amplitude_api_key, amplitude_secret_key/)
  assert.match(r[2].text, /item must be one of/)
  assert.deepEqual(JSON.parse(r[3].text), { saved: false, item: 'amplitude_api_key', error: 'the browser could not read a value from that field' })
  assert.match(r[4].text, /pass text or saved_item/)
  assert.match(r[5].text, /pass text or saved_item/)
  assert.match(r[6].text, /saved_item must be one of amplitude_api_key/)
  assert.match(r[7].text, /url must be https/)
  assert.match(r[8].text, /url must be https/)
  assert.match(r[9].text, /GTM-XXXXXXX/)
  assert.match(r[10].text, /us or eu/)
  assert.match(r[11].text, /nothing to record/)
  assert.match(r[12].text, /opens must be a whole number/)
  assert.match(r[13].text, /1 to 200 posts/)
  assert.match(r[14].text, /at most 300/)
  assert.match(r[15].text, /unknown tool screenshot/)
  for (const i of [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]) assert.equal(r[i].isError, true, `call ${i}`)

  const sent = founder.ws.commands().map(c => (c.op === 'cdp' ? c.method : c.op))
  assert.deepEqual(sent, ['Accessibility.getFullAXTree', 'save_secret'])
  assert.deepEqual(vcl.tracking.secrets, [])
  assert.deepEqual(vcl.tracking.results, [{ founder_id: A, notes: 'partial' }])
  assert.deepEqual(vcl.tracking.reachEmail, [])
})

// The item name on a save is the model's claim. A model talked into filing
// the secret key as the API key must not be able to type it into a page.
test('a secret key saved under the API key\'s name cannot be typed anywhere: typing waits for VCL\'s pair proof', async () => {
  const { founder, rec } = await run(body(), async call => {
    await call('snapshot')
    await call('save_secret', { ref: 12, item: 'amplitude_api_key' })
    await call('navigate', { url: 'https://tagmanager.google.com/' })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key' })
    await call('save_secret', { ref: 11, item: 'amplitude_secret_key' })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key' })
    await call('navigate', { url: 'https://acme-rockets.com/contact' })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key', submit: true })
    await call('snapshot')
    return 'stuck'
  })
  const r = rec.results
  assert.deepEqual(JSON.parse(r[1].text), { saved: true, item: 'amplitude_api_key' })
  assert.match(r[3].text, /has not confirmed the two saved keys as a working pair/)
  assert.deepEqual(JSON.parse(r[4].text), { saved: true, item: 'amplitude_secret_key' })
  // Both are saved now, but swapped: Amplitude refused them, so VCL never
  // said connected.
  assert.match(r[5].text, /has not confirmed the two saved keys as a working pair/)
  assert.match(r[5].text, /human_step/)
  assert.match(r[7].text, /has not confirmed/)
  for (const i of [3, 5, 7]) assert.equal(r[i].isError, true)
  assert.deepEqual(founder.ws.commands().filter(c => c.op === 'type'), [])
  for (const c of founder.ws.commands()) assert.ok(!JSON.stringify(c).includes(amplitudeSecretKey), `${c.op} carried the secret key to the browser`)
  for (const x of r) assert.ok(!x.text.includes(amplitudeSecretKey) && !x.text.includes(amplitudeApiKey))
})

test('a proven API key is typed only into Google Tag Manager, never with submit, and re-saving a key resets the proof', async () => {
  const { founder, rec } = await run(body(), async call => {
    await call('save_secret', { ref: 11, item: 'amplitude_api_key' })
    await call('navigate', { url: 'https://tagmanager.google.com/' })
    // One key is not a pair.
    await call('type', { ref: 13, saved_item: 'amplitude_api_key' })
    await call('save_secret', { ref: 12, item: 'amplitude_secret_key' })
    for (const url of ['https://app.amplitude.com/settings', 'https://acme-rockets.com/contact', 'https://blog.acme-rockets.com/', 'https://substack.com/home', 'https://accounts.google.com/']) {
      await call('navigate', { url })
      await call('type', { ref: 13, saved_item: 'amplitude_api_key' })
    }
    await call('navigate', { url: 'https://tagmanager.google.com/#/container' })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key', submit: true })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key', clear: true })
    // The secret key filed over the API key: the proof no longer holds.
    await call('save_secret', { ref: 12, item: 'amplitude_api_key' })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key' })
    return 'done'
  })
  const r = rec.results
  assert.match(r[2].text, /has not confirmed/)
  for (const i of [5, 7, 9, 11, 13]) {
    assert.match(r[i].text, /can only be typed on tagmanager\.google\.com/, `call ${i}`)
    assert.equal(r[i].isError, true)
  }
  assert.match(r[15].text, /typed without submit/)
  assert.equal(r[16].text, 'typed the saved amplitude_api_key into element 13')
  assert.match(r[18].text, /has not confirmed/)
  const typed = founder.ws.commands().filter(c => c.op === 'type')
  assert.equal(typed.length, 1)
  assert.equal(typed[0].text, amplitudeApiKey)
  assert.equal(typed[0].submit, undefined)
})

test('a session id that looks like a key still reaches VCL intact', async () => {
  const sessionId = hex(16)
  const token = vcl.mintToken(A, { skill: 'setup-tracking', ttlMs: 90 * 60 * 1000, sessionId })
  const { outcome } = await run(body({ session_token: token }), fullSetup)
  assert.equal(outcome.status, 'completed')
  assert.equal(vcl.sessionResults.length, 1)
  assert.equal(vcl.sessionResults[0].session_id, sessionId)
  assert.ok(logs.some(l => l.includes(sessionId)))
})

test('read-substack-stats: read-only tools, the Substack runbook, done once the opens are recorded', async () => {
  const reqBody = body({ skill: 'read-substack-stats', site_host: undefined, blog_host: 'letters.acme-rockets.com' })
  const { outcome, founder, rec } = await run(reqBody, async call => {
    await call('snapshot')
    await call('save_secret', { ref: 12, item: 'amplitude_api_key' })
    await call('report_result', { notes: 'x' })
    await call('report_reach_email', { rows: [{ campaign: ' why-i-stopped-hiring-devs ', opens: 120 }, { campaign: 'founderos-is-live', opens: 143 }] })
    return 'Read 2 posts.'
  })
  assert.equal(outcome.status, 'completed')
  assert.deepEqual(founder.paired.allow, ['substack.com', 'letters.acme-rockets.com'])
  assert.deepEqual(rec.tools, ['snapshot', 'click', 'type', 'navigate', 'scroll', 'wait', 'human_step', 'human_step_wait', 'report_progress', 'report_reach_email', 'report_post_history'])
  assert.match(rec.results[1].text, /unknown tool save_secret/)
  assert.match(rec.results[2].text, /unknown tool report_result/)
  assert.deepEqual(vcl.tracking.reachEmail[0].rows, [{ campaign: 'why-i-stopped-hiring-devs', opens: 120 }, { campaign: 'founderos-is-live', opens: 143 }])
  assert.deepEqual(vcl.tracking.secrets, [])
  assert.equal(founder.ws.commands().filter(c => c.op === 'save_secret').length, 0)
  assert.match(rec.args[rec.args.indexOf('--append-system-prompt') + 1], /This session reads only/)
})

const statsBody = () => body({ skill: 'read-substack-stats', site_host: undefined, blog_host: 'letters.acme-rockets.com' })

test('report_post_history forwards the rows to VCL as read, leaves out what the page did not show, and completes the session', async () => {
  const { outcome, rec } = await run(statsBody(), async call => {
    await call('report_post_history', {
      rows: [
        { campaign: ' founderos-is-now-live ', title: ' FounderOS is Now Live ', published_at: '2026-11-17', views: 143, opens: 53, sent: 133, clicks: 5 },
        { campaign: 'web-only-post', title: 'A web-only post', published_at: null, views: 12, opens: null },
      ],
    })
    return 'Read 2 posts.'
  })
  assert.equal(outcome.status, 'completed')
  assert.deepEqual(vcl.tracking.postHistory, [{
    founder_id: A,
    rows: [
      { campaign: 'founderos-is-now-live', title: 'FounderOS is Now Live', published_at: '2026-11-17T00:00:00.000Z', views: 143, opens: 53, sent: 133, clicks: 5 },
      { campaign: 'web-only-post', title: 'A web-only post', views: 12 },
    ],
  }])
  assert.deepEqual(vcl.tracking.reachEmail, [])
  // VCL's answer goes back to the model, so it can name what did not match.
  assert.equal(rec.results[0].text, 'recorded 2 posts (matched 1; created 1)')
  assert.equal(vcl.tracking.statuses.at(-1).status, 'done')
  const system = rec.args[rec.args.indexOf('--append-system-prompt') + 1]
  assert.match(system, /report_post_history, then the email opens with report_reach_email/)
})

test('report_post_history refuses a bad batch before anything reaches VCL', async () => {
  const row = { campaign: 'a-post', title: 'A post', views: 1 }
  const { outcome, rec } = await run(statsBody(), async call => {
    await call('report_post_history', { rows: [] })
    await call('report_post_history', { rows: Array.from({ length: 101 }, (_, i) => ({ ...row, campaign: `post-${i}` })) })
    await call('report_post_history', { rows: [{ title: 'No slug', views: 1 }] })
    await call('report_post_history', { rows: [{ campaign: 'no-title', views: 1 }] })
    await call('report_post_history', { rows: [{ ...row, views: -1 }] })
    await call('report_post_history', { rows: [{ ...row, opens: 12.5 }] })
    await call('report_post_history', { rows: [{ ...row, sent: '133' }] })
    await call('report_post_history', { rows: [{ ...row, published_at: 'last Tuesday' }] })
    await call('report_post_history', { rows: [{ ...row, founder_id: B }] })
    return 'stopped'
  })
  assert.match(rec.results[0].text, /1 to 100 posts/)
  assert.match(rec.results[1].text, /1 to 100 posts/)
  assert.match(rec.results[2].text, /needs a campaign/)
  assert.match(rec.results[3].text, /needs a title/)
  assert.match(rec.results[4].text, /views must be a whole number/)
  assert.match(rec.results[5].text, /opens must be a whole number/)
  assert.match(rec.results[6].text, /sent must be a whole number/)
  assert.match(rec.results[7].text, /published_at must be a date/)
  for (const r of rec.results.slice(0, 8)) assert.equal(r.isError, true)
  // An unknown field is dropped, never forwarded.
  assert.equal(rec.results[8].isError, false)
  assert.deepEqual(vcl.tracking.postHistory, [{ founder_id: A, rows: [row] }])
  assert.equal(outcome.status, 'completed')
})

test('a VCL that refuses the history is told to the model as a code, and the session is not done on it', async () => {
  vcl.tracking.fail['/funnel/posts/history'] = 403
  const { outcome, rec } = await run(statsBody(), async call => {
    await call('report_post_history', { rows: [{ campaign: 'a-post', title: 'A post', views: 1 }] })
    return 'could not record'
  })
  assert.equal(rec.results[0].isError, true)
  assert.match(rec.results[0].text, /FounderOS did not accept that/)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.error, 'incomplete')
})

test('a key VCL refuses is not kept for typing, and is still scrubbed from what the model sees', async () => {
  vcl.tracking.fail['/tracking-setup/secret'] = 500
  const { rec, founder } = await run(body(), async call => {
    await call('save_secret', { ref: 11, item: 'amplitude_api_key' })
    await call('type', { ref: 13, saved_item: 'amplitude_api_key' })
    await call('snapshot')
    return 'could not save'
  })
  assert.deepEqual(JSON.parse(rec.results[0].text), { saved: false, item: 'amplitude_api_key', error: 'FounderOS did not accept it' })
  assert.match(rec.results[1].text, /has not been saved/)
  assert.ok(!rec.results[2].text.includes(amplitudeApiKey))
  assert.deepEqual(founder.ws.commands().filter(c => c.op === 'type'), [])
  assert.ok(!logs.join('\n').includes(amplitudeApiKey))
})

test('a field that does not hold a key-shaped value is not sent anywhere', async () => {
  for (const value of ['short', 'two words here now', 'x'.repeat(600)]) {
    vcl.tracking.secrets.length = 0
    vcl.tracking.statuses.length = 0
    const answer = cmd => (cmd.op === 'save_secret' ? { ok: true, secret: true, value } : browserAnswer(cmd))
    const { rec } = await run(body(), async call => {
      await call('save_secret', { ref: 12, item: 'amplitude_secret_key' })
      return 'no'
    }, { founder: { answer } })
    assert.deepEqual(JSON.parse(rec.results[0].text), { saved: false, item: 'amplitude_secret_key', error: 'that field did not hold a key' })
    assert.deepEqual(vcl.tracking.secrets, [])
  }
})

// --- every exit releases the browser and tells VCL ------------------------------

test('pair_timeout: nobody types the code, so VCL hears failed: pair_timeout and claude never starts', async () => {
  const claude = scriptedClaude(fullSetup)
  const session = await prepareAutopilotSession(body(), relay(), deps())
  const outcome = await executeAutopilotSession(session, deps({ spawnImpl: claude.spawnImpl, pairWaitMs: 60 }))
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.error, 'pair_timeout')
  assert.equal(claude.calls.length, 0)
  assert.equal(vcl.tracking.statuses[0].status, 'pairing')
  assert.deepEqual({ status: vcl.tracking.statuses.at(-1).status, message: vcl.tracking.statuses.at(-1).message }, { status: 'failed', message: 'pair_timeout' })
  assert.equal(vcl.sessionResults[0].status, 'failed')
  assert.equal(vcl.sessionResults[0].error, 'pair_timeout')
  assert.equal(customerSessions().length, 0)
})

test('pairing: a code about to lapse is replaced, and the founder pairs with the new one', async () => {
  const claude = scriptedClaude(fullSetup)
  const session = await prepareAutopilotSession(body(), relay(), deps())
  // Reissue 40 ms after each code instead of 9.5 minutes.
  const running = executeAutopilotSession(session, deps({ spawnImpl: claude.spawnImpl, codeReissueMarginMs: CODE_TTL_MS - 40 }))
  const founder = await founderPairs({ after: 2 })
  const outcome = await running
  assert.equal(outcome.status, 'completed')
  const codes = vcl.tracking.statuses.filter(s => s.status === 'pairing').map(s => s.pair_code)
  assert.ok(codes.length >= 3)
  assert.equal(new Set(codes).size, codes.length)
  assert.equal(founder.code, codes[2])
})

test('a session left over from an earlier run is ended before a new code is issued', async () => {
  const made = await (await world.request('POST', '/autopilot/sessions', { token: DRIVER, body: { customer: CUSTOMER, runbook: 'fos-read-substack-stats', extra_hosts: ['old-site.example.org'] } })).json()
  const old = await (await world.request('POST', '/autopilot/pair', { body: { code: made.code } })).json()
  const oldConn = await world.autopilot.connect(new Request(`${RELAY_URL}/autopilot/ws?token=${old.token}`, { headers: { upgrade: 'websocket' } }))
  oldConn.ws.answer = () => ({ ok: true, result: [{ ref: 1, role: 'text', name: 'OLD TAB', depth: 0 }] })

  const { outcome, founder, rec } = await run(body(), async call => {
    await call('snapshot')
    await call('report_result', { notes: 'ok' })
    return 'ok'
  })
  assert.equal(outcome.status, 'completed')
  assert.equal(oldConn.ws.closed.code, 1000)
  assert.equal(oldConn.ws.commands().length, 0)
  assert.notEqual(founder.paired.session, old.session)
  assert.ok(!rec.results[0].text.includes('OLD TAB'))
  assert.ok(!founder.paired.allow.includes('old-site.example.org'))
  assert.match(logs.join('\n'), /founder_os_autopilot_stale_sessions_ended/)
})

test('claude dying mid-session: failed, and the founder\'s browser is released', async () => {
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => {}
    setImmediate(() => {
      child.stderr.end('boom')
      child.stdout.end('')
      child.emit('close', 1)
    })
    return child
  }
  const session = await prepareAutopilotSession(body(), relay(), deps())
  const [outcome, founder] = await Promise.all([executeAutopilotSession(session, deps({ spawnImpl })), founderPairs()])
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.error, 'claude_failed')
  assert.equal(founder.ws.closed.code, 1000)
  assert.equal(customerSessions().length, 0)
  assert.deepEqual({ status: vcl.tracking.statuses.at(-1).status, message: vcl.tracking.statuses.at(-1).message }, { status: 'failed', message: 'claude_failed' })
  assert.equal(vcl.sessionResults[0].error, 'claude_failed')
  assert.deepEqual(readdirSync(workRoot), [])
})

test('claude running past the cap is killed: failed timeout, browser released', async () => {
  const { outcome, founder } = await run(body(), async call => {
    await call('snapshot')
    await new Promise(r => setTimeout(r, 2000))
    return 'late'
  }, { autopilotTimeoutMs: 150 })
  assert.equal(outcome.error, 'timeout')
  assert.equal(founder.ws.closed.code, 1000)
  assert.equal(vcl.tracking.statuses.at(-1).message, 'timeout')
})

test('a model that stops without recording the result is failed: incomplete, never done', async () => {
  const { outcome, founder } = await run(body(), async call => {
    await call('snapshot')
    await call('report_reach_email', { rows: [{ campaign: 'a', opens: 1 }] })
    return 'I think it is all set up!'
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.error, 'incomplete')
  assert.equal(vcl.tracking.statuses.at(-1).status, 'failed')
  assert.ok(!vcl.tracking.statuses.some(s => s.status === 'done'))
  assert.equal(founder.ws.closed.code, 1000)
})

test('the relay refusing the session (a host it will not allow) fails before any code reaches the founder', async () => {
  // Past the shim's own check, refused by the relay's: a shared suffix.
  const session = await prepareAutopilotSession(body({ site_host: 'co.uk' }), relay(), deps())
  const outcome = await executeAutopilotSession(session, deps({ spawnImpl: scriptedClaude(fullSetup).spawnImpl }))
  assert.equal(outcome.error, 'relay_refused')
  assert.deepEqual(vcl.tracking.statuses.map(s => s.status), ['failed'])
  assert.equal(world.autopilot.core['rows']('SELECT * FROM ap_code').length, 0)
})

test('a wrong relay bearer fails the session and says nothing about the bearer', async () => {
  const wrong = 'not-the-driver-secret-0123456789'
  const session = await prepareAutopilotSession(body(), { url: RELAY_URL, secret: wrong }, deps())
  const outcome = await executeAutopilotSession(session, deps({ spawnImpl: scriptedClaude(fullSetup).spawnImpl }))
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.error, 'relay_failed')
  assert.ok(!JSON.stringify({ outcome, logs, results: vcl.sessionResults, statuses: vcl.tracking.statuses }).includes(wrong))
})

test('VCL failing on status posts does not strand the browser: the session still ends and reports', async () => {
  vcl.tracking.fail['/tracking-setup/status'] = 500
  const claude = scriptedClaude(fullSetup)
  const session = await prepareAutopilotSession(body(), relay(), deps())
  const outcome = await executeAutopilotSession(session, deps({ spawnImpl: claude.spawnImpl, pairWaitMs: 60 }))
  assert.equal(outcome.error, 'pair_timeout')
  assert.equal(vcl.sessionResults[0].error, 'pair_timeout')
  assert.match(logs.join('\n'), /founder_os_autopilot_status_failed/)
})

// --- preflight ------------------------------------------------------------------

test('preflight: the request shape for the two skills', async () => {
  const ok = validateAutopilotRequest(body({ stage: 3, artifact_refs: [], focus: null }))
  assert.deepEqual(
    { projectId: ok.projectId, siteHost: ok.siteHost, blogHost: ok.blogHost, blogKind: ok.blogKind },
    { projectId: PROJECT, siteHost: 'acme-rockets.com', blogHost: 'blog.acme-rockets.com', blogKind: 'substack' },
  )
  // No stage, no message, no blog: still a session.
  const bare = validateAutopilotRequest({ founder_id: A, skill: 'setup-tracking', session_token: 'x'.repeat(16), project_id: 'p1', site_host: 'Acme-Rockets.com ' })
  assert.deepEqual({ siteHost: bare.siteHost, blogHost: bare.blogHost, blogKind: bare.blogKind }, { siteHost: 'acme-rockets.com', blogHost: null, blogKind: null })
  assert.equal(validateAutopilotRequest(body({ skill: 'read-substack-stats', site_host: null, blog_host: '' })).siteHost, null)

  const bad = [
    { project_id: undefined }, { project_id: '' }, { project_id: 'Venture-1' }, { project_id: 'venture_1' }, { project_id: 'a'.repeat(61) },
    { project_id: 'p 1' }, { project_id: 'p/1' }, { project_id: 7 }, { project_id: 'fos-x\n' },
    { site_host: undefined }, { site_host: 'https://acme.com' }, { site_host: 'acme.com/path' }, { site_host: 'acme.com:8443' },
    { site_host: '*.acme.com' }, { site_host: '127.0.0.1' }, { site_host: 'localhost' }, { site_host: 'acme' }, { site_host: 7 },
    { blog_host: 'not a host' }, { blog_host: '10.0.0.1' }, { blog_host: ['a.com'] },
    { blog_kind: 'Sub Stack' }, { blog_kind: 7 }, { founder_id: 'nope' }, { session_token: 'short' }, { message: 7 },
  ]
  for (const extra of bad) {
    assert.throws(() => validateAutopilotRequest(body(extra)), e => e.status === 400, JSON.stringify(extra))
  }
  assert.throws(() => validateAutopilotRequest(body({ skill: 'founder-os-stage-1-alpha' })), e => e.status === 404)
})

test('preflight: no relay bearer on the request means 503, before VCL is asked anything', async () => {
  for (const r of [undefined, null, {}, { url: RELAY_URL }, { secret: DRIVER }, { url: RELAY_URL, secret: 'short' }, { url: 'http://relay.test', secret: DRIVER }, { url: 'not a url', secret: DRIVER }]) {
    vcl.requests.length = 0
    await assert.rejects(prepareAutopilotSession(body(), r, deps()), e => e.status === 503 && e.code === 'autopilot_not_configured', JSON.stringify(r))
    assert.equal(vcl.requests.length, 0)
  }
})

test('preflight: the token must be this founder\'s, live, and minted for this skill', async () => {
  await assert.rejects(prepareAutopilotSession(body({ session_token: vcl.mintToken(B, { skill: 'setup-tracking' }) }), relay(), deps()), e => e.status === 403 && e.code === 'token_founder_mismatch')
  await assert.rejects(prepareAutopilotSession(body({ session_token: vcl.mintToken(A, { skill: 'setup-tracking', ttlMs: -1000 }) }), relay(), deps()), e => e.status === 403 && e.code === 'token_expired')
  await assert.rejects(prepareAutopilotSession(body({ session_token: vcl.mintToken(A, { skill: 'read-substack-stats' }) }), relay(), deps()), e => e.status === 409 && e.code === 'skill_mismatch')
  await assert.rejects(prepareAutopilotSession(body({ session_token: vcl.mintToken(A, { skill: 'nothing-vcl-has' }) }), relay(), deps()), e => e.status === 404)
  await assert.rejects(prepareAutopilotSession(body({ session_token: 'tok_' + 'f'.repeat(32) }), relay(), deps()), e => e.status === 401)
})

test('a coach session can never run an Autopilot skill: the file-reading path refuses the names', async () => {
  for (const skill of Object.keys(AUTOPILOT_SKILLS)) {
    await assert.rejects(prepareSession({ ...body({ skill }), stage: 1, message: 'hi' }, deps()), e => e.status === 404 && e.code === 'skill_not_found')
  }
})

// --- pieces ---------------------------------------------------------------------

test('the bridge answers only its own token', async () => {
  const tools = { list: [{ name: 'snapshot' }], call: async () => ({ text: 'ok', isError: false }) }
  const bridge = await startBridge(tools)
  try {
    const get = headers => fetch(`${bridge.url}/tools`, { headers })
    assert.equal((await get({})).status, 401)
    assert.equal((await get({ authorization: 'Bearer nope' })).status, 401)
    assert.equal((await get({ authorization: bridge.token })).status, 401)
    assert.equal((await get({ authorization: `Bearer ${bridge.token}x` })).status, 401)
    assert.equal((await get({ authorization: `Bearer ${bridge.token}` })).status, 200)
    const noAuthCall = await fetch(`${bridge.url}/call`, { method: 'POST', body: JSON.stringify({ name: 'snapshot' }) })
    assert.equal(noAuthCall.status, 401)
    const other = await fetch(`${bridge.url}/status`, { headers: { authorization: `Bearer ${bridge.token}` } })
    assert.equal(other.status, 404)
  } finally {
    await bridge.close()
  }
})

test('the stdio tool server only talks to a loopback bridge', async () => {
  const exit = env => new Promise(resolve => {
    const child = spawn(process.execPath, [TOOLS_SERVER_PATH], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'ignore', 'ignore'] })
    child.on('close', code => resolve(code))
    setTimeout(() => child.kill(), 500)
  })
  assert.equal(await exit({}), 2)
  assert.equal(await exit({ AUTOPILOT_BRIDGE_URL: 'https://evil.example', AUTOPILOT_BRIDGE_TOKEN: 't' }), 2)
  assert.equal(await exit({ AUTOPILOT_BRIDGE_URL: 'http://127.0.0.1.evil.example:80', AUTOPILOT_BRIDGE_TOKEN: 't' }), 2)
  assert.equal(await exit({ AUTOPILOT_BRIDGE_URL: 'http://127.0.0.1:9', AUTOPILOT_BRIDGE_TOKEN: '' }), 2)
})

test('scrubber: the value, its URL-encoded and base64 forms, wherever they sit', () => {
  const s = new Scrubber()
  const key = 'k+/=' + hex(12)
  s.add('amplitude_secret_key', key)
  const b64 = Buffer.from(key).toString('base64')
  const text = `a ${key} b ${encodeURIComponent(key)} c ${b64} d ${b64.replace(/=+$/, '')}`
  assert.equal(s.scrub(text), 'a [saved amplitude_secret_key] b [saved amplitude_secret_key] c [saved amplitude_secret_key] d [saved amplitude_secret_key]')
  assert.deepEqual(s.deepValues({ a: [key, 1, { b: `x${key}` }], c: null }), { a: ['[saved amplitude_secret_key]', 1, { b: 'x[saved amplitude_secret_key]' }], c: null })
  // Anything key-shaped is hidden from the model, saved or not; what goes to
  // VCL keeps its ids.
  const unsaved = hex(16)
  assert.equal(s.scrub(`API Key ${unsaved}`), 'API Key [key hidden]')
  assert.equal(s.values(`session ${unsaved}`), `session ${unsaved}`)
})

test('the relay client refuses a plain-http relay and a missing bearer', () => {
  assert.throws(() => createRelayClient({ url: 'http://relay.example', secret: DRIVER }), e => e.code === 'autopilot_not_configured')
  assert.throws(() => createRelayClient({ url: RELAY_URL, secret: '' }), e => e.code === 'autopilot_not_configured')
  assert.throws(() => createTools({ relay: {}, sessionId: 'aps_nope', ledger: {}, spec: AUTOPILOT_SKILLS['setup-tracking'], scrubber: new Scrubber(), status: async () => {} }), /bad relay session id/)
})

// --- the shim server --------------------------------------------------------------

test('shim: the Worker\'s headers start an Autopilot session; /status and the logs never show the bearer', async () => {
  const claude = scriptedClaude(fullSetup)
  const { server, settled } = createFounderOsServer(deps({ spawnImpl: claude.spawnImpl }))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (b, headers = {}) => fetch(`${base}/session`, { method: 'POST', headers, body: JSON.stringify(b) }).then(async r => ({ status: r.status, body: await r.json() }))
  try {
    const without = await post(body())
    assert.equal(without.status, 503)
    assert.equal(without.body.error, 'autopilot_not_configured')

    const reqBody = body()
    const started = await post(reqBody, RELAY_HEADERS)
    assert.equal(started.status, 202, JSON.stringify(started.body))
    const mid = await (await fetch(`${base}/status`)).text()
    assert.match(mid, /"skill":"setup-tracking"/)
    const second = await post(body(), RELAY_HEADERS)
    assert.equal(second.status, 409)

    const founder = await founderPairs()
    const outcome = await settled()
    assert.equal(outcome.status, 'completed')
    assert.equal(founder.ws.closed.code, 1000)
    const after = await (await fetch(`${base}/status`)).text()
    assert.match(after, /"status":"completed"/)
    for (const text of [mid, after, JSON.stringify(started.body), logs.join('\n')]) {
      for (const secret of [DRIVER, reqBody.session_token, amplitudeApiKey, amplitudeSecretKey]) assert.ok(!text.includes(secret))
    }

    // The headers do nothing for a coach session.
    const coach = await post(
      { founder_id: A, stage: 1, skill: 'founder-os-nope', message: 'hi', session_token: vcl.mintToken(A, { skill: 'founder-os-nope' }) },
      RELAY_HEADERS,
    )
    assert.equal(coach.status, 404)
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('shim: stop() during a session (the SIGTERM path) releases the browser and reports failed: aborted', async () => {
  let reached
  const inTool = new Promise(r => (reached = r))
  const claude = scriptedClaude(async call => {
    await call('snapshot')
    reached()
    await new Promise(r => setTimeout(r, 5000))
    return 'never'
  })
  const { server, stop } = createFounderOsServer(deps({ spawnImpl: claude.spawnImpl }))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/session`, {
      method: 'POST', headers: RELAY_HEADERS, body: JSON.stringify(body()),
    })
    assert.equal(res.status, 202)
    const founder = await founderPairs()
    await inTool
    const outcome = await stop()
    assert.equal(outcome.status, 'failed')
    assert.equal(outcome.error, 'aborted')
    assert.equal(founder.ws.closed.code, 1000)
    assert.equal(customerSessions().length, 0)
    assert.deepEqual({ status: vcl.tracking.statuses.at(-1).status, message: vcl.tracking.statuses.at(-1).message }, { status: 'failed', message: 'aborted' })
    assert.equal(vcl.sessionResults[0].error, 'aborted')
  } finally {
    await new Promise(r => server.close(r))
  }
})

test('shim: stop() while still waiting for the founder to pair ends the wait at once', async () => {
  const { server, stop } = createFounderOsServer(deps({ spawnImpl: scriptedClaude(fullSetup).spawnImpl, pairPollMs: 60_000 }))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/session`, {
      method: 'POST', headers: RELAY_HEADERS, body: JSON.stringify(body()),
    })
    await until(() => vcl.tracking.statuses.some(s => s.status === 'pairing'), 'the pairing status')
    const outcome = await stop()
    assert.equal(outcome.error, 'aborted')
    assert.equal(vcl.tracking.statuses.at(-1).status, 'failed')
  } finally {
    await new Promise(r => server.close(r))
  }
})
