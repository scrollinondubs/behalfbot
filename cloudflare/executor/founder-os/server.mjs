// In-container HTTP shim for FounderOS sessions (behalfbot#215).
//
// Runs in FounderOSContainer, a separate Container class and image from the
// Asks executor. The Worker names each instance by founder_id, so one
// instance only ever serves one founder. This shim adds:
//   - a founder binding: the first founder_id an instance sees is the only
//     one it will ever serve, a belt under the Worker's routing
//   - one session in flight per instance (409 otherwise)
//   - synchronous preflight (4xx/503 straight back to VCL), then 202 and the
//     claude run in the background, same no-held-connection rule as Asks
//
// This process has no database or GitHub credential in its env. The only
// secret is BEHALFBOT_ANTHROPIC_API_KEY, and claude's child env is an
// allowlist that carries that key and nothing else of value.
//
// Autopilot sessions (autopilot.mjs) also need the relay driver bearer. The
// Worker sends it as the authorization header on that one /session request, so it is in this
// process's memory while the session runs and never in the env, a file or
// /status.

import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { SessionError, executeSession, prepareSession } from './session.mjs'
import { executeAutopilotSession, isAutopilotSkill, prepareAutopilotSession } from './autopilot.mjs'

const MAX_BODY_BYTES = 256 * 1024

export const RELAY_SECRET_HEADER = 'authorization'
export const RELAY_URL_HEADER = 'x-autopilot-relay-url'

function relayFrom(req) {
  const one = v => (typeof v === 'string' && v ? v : null)
  const bearer = /^Bearer (.+)$/.exec(one(req.headers[RELAY_SECRET_HEADER]) ?? '')
  return { url: one(req.headers[RELAY_URL_HEADER]), secret: bearer ? bearer[1] : null }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new SessionError(413, 'body_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function createFounderOsServer(deps) {
  let boundFounderId = null
  let inFlight = null // { startedAt, sessionId, skill }
  let lastSession = null // { startedAt, endedAt, sessionId, skill, status, error, writes }
  let lastDone = Promise.resolve()
  let current = null // the in-flight session, for stop()

  const server = createServer(async (req, res) => {
    const respond = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'GET' && req.url === '/healthz') {
      return respond(200, { ok: true, inFlight: inFlight !== null, content: 'vcl' })
    }

    if (req.method === 'GET' && req.url === '/status') {
      return respond(200, { inFlight, lastSession })
    }

    if (req.method === 'POST' && req.url === '/session') {
      if (inFlight) return respond(409, { started: false, error: 'session_in_flight', inFlight })
      let session
      try {
        const body = JSON.parse(await readBody(req))
        if (boundFounderId && body?.founder_id !== boundFounderId) {
          throw new SessionError(409, 'instance_bound_to_other_founder')
        }
        // Claim the slot before the first await on the network, so two
        // requests racing through preflight cannot both start.
        if (inFlight) throw new SessionError(409, 'session_in_flight')
        inFlight = { startedAt: new Date().toISOString(), sessionId: null, skill: body?.skill ?? null }
        try {
          session = isAutopilotSkill(body?.skill)
            ? await prepareAutopilotSession(body, relayFrom(req), deps)
            : await prepareSession(body, deps)
        } catch (err) {
          inFlight = null
          throw err
        }
      } catch (err) {
        if (err instanceof SyntaxError) return respond(400, { started: false, error: 'bad_request' })
        const status = err instanceof SessionError ? err.status : 500
        return respond(status, { started: false, error: err.code || 'internal_error', message: err.message })
      }

      boundFounderId = session.req.founderId
      inFlight.sessionId = session.sessionId
      const startedAt = inFlight.startedAt
      current = session
      const run = session.kind === 'autopilot' ? executeAutopilotSession : executeSession
      lastDone = run(session, deps).then(outcome => {
        current = null
        lastSession = {
          startedAt,
          endedAt: new Date().toISOString(),
          sessionId: session.sessionId,
          skill: session.skill.name,
          status: outcome.status,
          error: outcome.error ?? null,
          errorCheck: outcome.error_detail?.check ?? null,
          writes: outcome.writes.map(w => ({ method: w.method, status: w.status })),
        }
        inFlight = null
        console.log(JSON.stringify({ event: 'founder_os_session_done', ...lastSession }))
        return outcome
      })
      return respond(202, { started: true, sessionId: session.sessionId, startedAt })
    }

    respond(404, { error: 'not_found' })
  })

  // Stops an Autopilot session in flight so it can release the founder's
  // browser and report failed before the process goes. Coach sessions have
  // nothing to release and run to their own end.
  const stop = () => {
    current?.abort?.abort()
    return lastDone
  }

  return { server, settled: () => lastDone, stop }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, stop } = createFounderOsServer({
    workRoot: process.env.FOUNDER_OS_WORK_ROOT || '/tmp/founder-os-work',
    apiBase: process.env.FOUNDER_OS_VCL_API_BASE,
    apiKey: process.env.BEHALFBOT_ANTHROPIC_API_KEY,
    model: process.env.FOUNDER_OS_CLAUDE_MODEL || undefined,
    claudeBin: process.env.FOUNDER_OS_CLAUDE_BIN || 'claude',
  })
  // PID 1 ignores SIGTERM without a handler, so the idle stop from
  // @cloudflare/containers never landed and instances lived until the next
  // deploy replaced them. Same fix as container/server.mjs in the executor.
  process.on('SIGTERM', () => {
    console.log(JSON.stringify({ event: 'sigterm' }))
    server.close()
    // Up to 8 s for an Autopilot session to end its relay session and post
    // failed; the platform's own kill follows soon after SIGTERM.
    const exit = () => process.exit(0)
    Promise.resolve(stop()).then(exit, exit)
    setTimeout(exit, 8000).unref()
  })
  server.listen(8080, () => console.log(JSON.stringify({ event: 'listening', port: 8080 })))
}
