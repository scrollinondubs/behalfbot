// Behalf.bot executor Worker stub (issues #41 / #66).
//
// Thin trigger in front of the executor container. The Mac mini heartbeat
// (and later a Worker cron) POSTs /trigger with a bearer token; we forward
// to the singleton container instance, which starts one queue tick and
// answers 202 immediately. Before waking it, the Worker asks Turso whether
// the tick has anything to do (src/queue-gate.ts); an empty queue answers
// 200 {ok, skipped: 'queue_empty'} and the container stays asleep. No connection is ever held open for the job,
// so the Workers CPU limit is never in play - the 15-20 min work happens
// entirely inside the container.
//
// DO NOT DEPLOY without Sean's explicit approval (see README.md).

import { Container, getContainer } from '@cloudflare/containers'
import { deepHealthz } from './healthz'
import { gatedTrigger } from './queue-gate'
import { asksEnvVars, founderOsEnvVars, sessionForwardHeaders, sessionInFlight } from './founder-os-env'

interface Env {
  EXECUTOR_CONTAINER: DurableObjectNamespace<ExecutorContainer>
  // FounderOS sessions (behalfbot#215). A separate Container class and image
  // so the tenant-facing path never shares a process, env or filesystem with
  // the Asks executor's Turso and GitHub credentials.
  FOUNDER_OS_CONTAINER: DurableObjectNamespace<FounderOSContainer>
  // Bearer VCL's server side uses to start sessions. Distinct from
  // EXECUTOR_TRIGGER_TOKEN so the Mac mini poke cannot start one, and a VCL
  // leak cannot trigger Asks ticks.
  FOUNDER_OS_TRIGGER_TOKEN?: string
  // Plain var: base URL of the tenant-scoped ledger API
  // (docs/founder-os-ledger-api.md). Not a secret.
  FOUNDER_OS_VCL_API_BASE?: string
  // FounderOS Autopilot sessions (skills setup-tracking and
  // read-substack-stats). The bearer is the relay's driver bearer, the same
  // value as behalfbot-installer's AUTOPILOT_DRIVER_SECRET. It is sent to the
  // FounderOS container on the one internal request that needs it and is in
  // no container's env (src/founder-os-env.ts says why).
  AUTOPILOT_DRIVER_SECRET?: string
  // Plain var: the relay's base URL. Not a secret.
  AUTOPILOT_RELAY_URL?: string
  // Shared secret the Mac mini poke authenticates with. Minted fresh for
  // this Worker; not reused from any other system.
  EXECUTOR_TRIGGER_TOKEN: string
  // The executor secrets (issue #41's set + RESEND_API_KEY per #73). Set
  // via `wrangler secret put`, passed into the container as env vars
  // below. Nothing else - no Vaultwarden, no Postgres, no SiYuan, no
  // Discord, no OAuth (issue #66 packaging boundary).
  DATABASE_URL: string
  DATABASE_AUTH_TOKEN: string
  ENCRYPTION_SECRET: string
  GITHUB_PAT: string
  BEHALFBOT_ANTHROPIC_API_KEY: string
  // Member notifications. Without it the processor's notify step throws at
  // module load (resend-client constructs at import time) AFTER the PR has
  // shipped, retroactively marking completed jobs failed (#73).
  RESEND_API_KEY: string
  // Build identity (issue #173). Set as plain vars at deploy time by
  // deploy.sh, which reads them out of build-context/build-info.json so
  // the Worker and the container image always report the same commit.
  // Optional on purpose: a hand-rolled `wrangler deploy` that skips
  // deploy.sh leaves them undefined and /healthz answers null, which is
  // what the executor-drift monitor should see. A deploy with no
  // provenance must look like a deploy with no provenance.
  APP_COMMIT?: string
  BUILT_AT?: string
}

export class ExecutorContainer extends Container<Env> {
  defaultPort = 8080
  // Must exceed the executor's 30-min per-ask wallclock cap (and the
  // shim's 35-min hard kill) so the idle reaper can never sleep a
  // container mid-job. Each /trigger that wakes it resets the timer; the
  // queue gate still wakes it while any row is 'processing', so a running
  // job keeps getting its timer reset.
  sleepAfter = '45m'

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env)
    this.envVars = asksEnvVars(env)
  }
}

// FounderOS session container. Holds the dedicated Anthropic key and the
// ledger API base URL, and nothing else: no DATABASE_*, no GITHUB_PAT, no
// ENCRYPTION_SECRET. Ledger access is only through the per-session token VCL
// sends with each request, which is scoped to one founder_id.
export class FounderOSContainer extends Container<Env> {
  defaultPort = 8080
  // Above the shim's 10-min session cap so the reaper never sleeps an
  // instance mid-session.
  sleepAfter = '20m'

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env)
    this.envVars = founderOsEnvVars(env)
  }

  // An Autopilot session outlasts sleepAfter with no request to renew it.
  // Returning without stopping leaves the container up for another window
  // (the library renews the timer after this hook).
  //
  // Read against @cloudflare/containers 0.3.7 alarm(): the hook runs only
  // when the container is running, and alarm() has already set the next
  // alarm before calling it, so skipping the stop leaves the loop going and
  // this is asked again one sleepAfter later. The running guard is here too
  // because containerFetch would start a stopped container.
  override async onActivityExpired(): Promise<void> {
    if (this.ctx.container?.running) {
      const busy = await sessionInFlight(() => this.containerFetch(new Request('http://container/status')), Date.now())
      if (busy) return
    }
    await super.onActivityExpired()
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_SESSION_BODY_BYTES = 256 * 1024

// Each founder gets their own container instance, named by founder_id, so
// one instance's filesystem and process only ever see one tenant.
async function handleFounderOs(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = request.headers.get('authorization') ?? ''
  if (!env.FOUNDER_OS_TRIGGER_TOKEN || auth !== `Bearer ${env.FOUNDER_OS_TRIGGER_TOKEN}`) {
    return unauthorized()
  }

  if (request.method === 'POST' && url.pathname === '/founder-os/sessions') {
    const text = await request.text()
    if (text.length > MAX_SESSION_BODY_BYTES) {
      return Response.json({ error: 'body_too_large' }, { status: 413 })
    }
    let founderId: unknown
    let skill: unknown
    try {
      ;({ founder_id: founderId, skill } = JSON.parse(text) as { founder_id?: unknown; skill?: unknown })
    } catch {
      return Response.json({ error: 'bad_request' }, { status: 400 })
    }
    if (typeof founderId !== 'string' || !UUID_RE.test(founderId)) {
      return Response.json({ error: 'bad_request', message: 'founder_id must be a UUID' }, { status: 400 })
    }
    const headers = sessionForwardHeaders(env, skill)
    if (!headers) {
      return Response.json({ started: false, error: 'autopilot_not_configured' }, { status: 503 })
    }
    const container = getContainer(env.FOUNDER_OS_CONTAINER, founderId.toLowerCase())
    return container.fetch(new Request('http://container/session', { method: 'POST', headers, body: text }))
  }

  if (request.method === 'GET' && url.pathname === '/founder-os/status') {
    const founderId = url.searchParams.get('founder_id') ?? ''
    if (!UUID_RE.test(founderId)) {
      return Response.json({ error: 'bad_request', message: 'founder_id must be a UUID' }, { status: 400 })
    }
    return getContainer(env.FOUNDER_OS_CONTAINER, founderId.toLowerCase()).fetch(
      new Request('http://container/status'),
    )
  }

  return Response.json({ error: 'not_found' }, { status: 404 })
}

function unauthorized(): Response {
  return Response.json({ error: 'unauthorized' }, { status: 401 })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    // Unauthenticated liveness probe for the Worker itself (does not wake
    // the container).
    //
    // It also carries build identity (issue #173), read from the Worker's
    // own vars so a probe never wakes a standard-1 instance. That makes it
    // free, but it only proves what the Worker upload carried: wrangler
    // uploads the Worker before it pushes the container image, so a failed
    // push leaves this answering the new commit over the old image. The
    // container's own answer is behind ?deep=1 below. Deploying without
    // deploy.sh yields nulls rather than a lie.
    if (request.method === 'GET' && url.pathname === '/healthz' && url.searchParams.get('deep') !== '1') {
      return Response.json({
        ok: true,
        appCommit: env.APP_COMMIT ?? null,
        builtAt: env.BUILT_AT ?? null,
      })
    }

    // FounderOS routes carry their own bearer and never reach the Asks
    // singleton below.
    if (url.pathname.startsWith('/founder-os/')) {
      return handleFounderOs(request, env, url)
    }

    const auth = request.headers.get('authorization') ?? ''
    if (auth !== `Bearer ${env.EXECUTOR_TRIGGER_TOKEN}`) {
      return unauthorized()
    }

    // Singleton instance preserves the single-in-flight contract at the
    // instance level; the DB-level optimistic UPDATE remains the
    // authoritative lock (same as on the Mac mini today).
    // Resolved lazily so a gated /trigger that skips never touches it.
    const container = () => getContainer(env.EXECUTOR_CONTAINER, 'singleton')

    // Deep health: ask the executor container which image it booted from.
    // Behind the trigger bearer because it starts the singleton if it is
    // asleep and resets its 45m sleepAfter, so an open version would be a
    // way for anyone to keep a billable instance awake. The Asks container
    // only - FounderOS has no singleton to ask, and probing it would
    // cold-start a per-founder instance that reports no app commit at all,
    // only that its content comes from VCL.
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return deepHealthz(
        { appCommit: env.APP_COMMIT ?? null, builtAt: env.BUILT_AT ?? null },
        () => container().fetch(new Request('http://container/healthz')),
      )
    }

    if (request.method === 'POST' && url.pathname === '/trigger') {
      const mode = url.searchParams.get('mode') === 'prescan' ? 'prescan' : 'executor'
      const query = mode === 'prescan' ? '?mode=prescan' : ''
      return gatedTrigger(
        { url: env.DATABASE_URL, authToken: env.DATABASE_AUTH_TOKEN },
        mode,
        () => container().fetch(new Request(`http://container/run${query}`, { method: 'POST' })),
      )
    }

    if (request.method === 'GET' && url.pathname === '/status') {
      return container().fetch(new Request('http://container/status'))
    }

    return Response.json({ error: 'not_found' }, { status: 404 })
  },
}
