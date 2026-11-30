// What the Worker hands each container (src/founder-os-env.ts). index.ts
// imports Cloudflare runtime modules and cannot load here, so it builds its
// env maps and forward headers with these functions and nothing else.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  AUTOPILOT_SKILLS, KEEP_AWAKE_CEILING_MS, RELAY_SECRET_HEADER, RELAY_URL_HEADER,
  asksEnvVars, founderOsEnvVars, sessionForwardHeaders, sessionInFlight,
} from '../src/founder-os-env.ts'
import { AUTOPILOT_SKILLS as SHIM_SKILLS } from '../founder-os/autopilot.mjs'
import * as shim from '../founder-os/server.mjs'

const DRIVER = 'driver-bearer-for-tests-0123456789'
const env = {
  DATABASE_URL: 'libsql://db', DATABASE_AUTH_TOKEN: 'turso', ENCRYPTION_SECRET: 'enc', GITHUB_PAT: 'pat',
  BEHALFBOT_ANTHROPIC_API_KEY: 'key', RESEND_API_KEY: 're',
  FOUNDER_OS_VCL_API_BASE: 'https://vcl.example/api', FOUNDER_OS_TRIGGER_TOKEN: 'trigger', EXECUTOR_TRIGGER_TOKEN: 'poke',
  AUTOPILOT_DRIVER_SECRET: DRIVER, AUTOPILOT_RELAY_URL: 'https://relay.example',
}

test('the relay driver bearer is in neither container\'s env', () => {
  const asks = asksEnvVars(env)
  const fos = founderOsEnvVars(env)
  assert.deepEqual(Object.keys(asks).sort(), ['BEHALFBOT_ANTHROPIC_API_KEY', 'DATABASE_AUTH_TOKEN', 'DATABASE_URL', 'ENCRYPTION_SECRET', 'GITHUB_PAT', 'RESEND_API_KEY'])
  assert.deepEqual(Object.keys(fos).sort(), ['BEHALFBOT_ANTHROPIC_API_KEY', 'FOUNDER_OS_VCL_API_BASE'])
  for (const vars of [asks, fos]) {
    const text = JSON.stringify(vars)
    assert.ok(!text.includes(DRIVER))
    assert.ok(!text.includes('relay.example'))
    assert.ok(!/AUTOPILOT/.test(text))
  }
  // The FounderOS container still gets no Asks credential.
  for (const k of ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'GITHUB_PAT', 'ENCRYPTION_SECRET', 'RESEND_API_KEY']) assert.ok(!(k in fos))
})

test('index.ts builds both env maps from these functions and names the bearer nowhere else', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(src, /this\.envVars = asksEnvVars\(env\)/)
  assert.match(src, /this\.envVars = founderOsEnvVars\(env\)/)
  assert.equal(src.match(/this\.envVars\s*=/g).length, 2)
  // Apart from the Env declaration, the Worker never reads the bearer itself.
  const uses = src.split('\n').filter(l => l.includes('AUTOPILOT_DRIVER_SECRET') && !l.trim().startsWith('//'))
  assert.deepEqual(uses.map(l => l.trim()), ['AUTOPILOT_DRIVER_SECRET?: string'])
  assert.match(src, /sessionForwardHeaders\(env, skill\)/)
})

test('the bearer is forwarded for the two Autopilot skills and for nothing else', () => {
  for (const skill of AUTOPILOT_SKILLS) {
    assert.deepEqual(sessionForwardHeaders(env, skill), {
      'content-type': 'application/json',
      authorization: `Bearer ${DRIVER}`,
      [RELAY_URL_HEADER]: 'https://relay.example',
    })
  }
  for (const skill of ['founder-os-stage-1-alpha', 'founder-os-basic-coach', 'setup-tracking ', 'Setup-Tracking', 'setup-tracking\n', '', undefined, null, 7, ['setup-tracking'], { skill: 'setup-tracking' }]) {
    assert.deepEqual(sessionForwardHeaders(env, skill), { 'content-type': 'application/json' }, JSON.stringify(skill))
  }
})

test('an Autopilot skill on a Worker without the bearer or the relay URL is refused, not started without it', () => {
  for (const missing of [{ AUTOPILOT_DRIVER_SECRET: undefined }, { AUTOPILOT_DRIVER_SECRET: '' }, { AUTOPILOT_RELAY_URL: undefined }, { AUTOPILOT_RELAY_URL: '' }]) {
    assert.equal(sessionForwardHeaders({ ...env, ...missing }, 'setup-tracking'), null)
    assert.deepEqual(sessionForwardHeaders({ ...env, ...missing }, 'founder-os-stage-1-alpha'), { 'content-type': 'application/json' })
  }
})

test('the Worker and the shim agree on the skill names and the header names', () => {
  assert.deepEqual([...AUTOPILOT_SKILLS].sort(), Object.keys(SHIM_SKILLS).sort())
  assert.equal(shim.RELAY_SECRET_HEADER, RELAY_SECRET_HEADER)
  assert.equal(RELAY_SECRET_HEADER, 'authorization')
  assert.equal(shim.RELAY_URL_HEADER, RELAY_URL_HEADER)
})

test('keep-awake: only while the shim reports a session in flight, and never past the ceiling', async () => {
  const now = Date.parse('2026-11-29T12:00:00Z')
  const says = body => async () => Response.json(body)
  const started = msAgo => ({ inFlight: { startedAt: new Date(now - msAgo).toISOString(), sessionId: 'x', skill: 'setup-tracking' }, lastSession: null })
  assert.equal(await sessionInFlight(says(started(60_000)), now), true)
  assert.equal(await sessionInFlight(says(started(KEEP_AWAKE_CEILING_MS - 1000)), now), true)
  assert.equal(await sessionInFlight(says(started(KEEP_AWAKE_CEILING_MS + 1000)), now), false)
  assert.equal(await sessionInFlight(says({ inFlight: null, lastSession: null }), now), false)
  assert.equal(await sessionInFlight(says({}), now), false)
  assert.equal(await sessionInFlight(says({ inFlight: { startedAt: 'yesterday' } }), now), false)
  assert.equal(await sessionInFlight(async () => new Response('nope', { status: 500 }), now), false)
  assert.equal(await sessionInFlight(async () => new Response('not json'), now), false)
  assert.equal(await sessionInFlight(async () => { throw new Error('container gone') }, now), false)
  // A shim that never answers reads as idle, after the timeout.
  assert.equal(await sessionInFlight(() => new Promise(() => {}), now, 20), false)
})
