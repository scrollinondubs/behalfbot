// What each container is given, kept out of index.ts so the node tests can
// load it (index.ts imports Cloudflare runtime modules).
//
// The relay driver bearer (AUTOPILOT_DRIVER_SECRET) is deliberately in
// neither container's env. A coach session in the FounderOS container can
// Read files, and /proc/1/environ is a file, so anything in that env could
// end up in a reply a founder sees. The bearer rides on the one internal
// /session request that needs it instead, and the shim keeps it in memory
// for that session only (founder-os/autopilot.mjs).

export interface AsksSecrets {
  DATABASE_URL: string
  DATABASE_AUTH_TOKEN: string
  ENCRYPTION_SECRET: string
  GITHUB_PAT: string
  BEHALFBOT_ANTHROPIC_API_KEY: string
  RESEND_API_KEY: string
}

export interface FounderOsConfig {
  BEHALFBOT_ANTHROPIC_API_KEY: string
  FOUNDER_OS_VCL_API_BASE?: string
  AUTOPILOT_DRIVER_SECRET?: string
  AUTOPILOT_RELAY_URL?: string
}

export function asksEnvVars(env: AsksSecrets): Record<string, string> {
  return {
    DATABASE_URL: env.DATABASE_URL,
    DATABASE_AUTH_TOKEN: env.DATABASE_AUTH_TOKEN,
    ENCRYPTION_SECRET: env.ENCRYPTION_SECRET,
    GITHUB_PAT: env.GITHUB_PAT,
    BEHALFBOT_ANTHROPIC_API_KEY: env.BEHALFBOT_ANTHROPIC_API_KEY,
    RESEND_API_KEY: env.RESEND_API_KEY,
  }
}

export function founderOsEnvVars(env: FounderOsConfig): Record<string, string> {
  return {
    BEHALFBOT_ANTHROPIC_API_KEY: env.BEHALFBOT_ANTHROPIC_API_KEY,
    FOUNDER_OS_VCL_API_BASE: env.FOUNDER_OS_VCL_API_BASE ?? '',
  }
}

// Must match AUTOPILOT_SKILLS in founder-os/autopilot.mjs (a test holds the
// two together).
export const AUTOPILOT_SKILLS: readonly string[] = ['setup-tracking', 'read-substack-stats']
// The bearer rides in `authorization`, the one header name log pipelines
// redact as a matter of course.
export const RELAY_SECRET_HEADER = 'authorization'
export const RELAY_URL_HEADER = 'x-autopilot-relay-url'

// Headers for the internal Worker -> FounderOS container /session request.
// The bearer goes along for the two Autopilot skills and for nothing else.
// null means an Autopilot skill was asked for and this Worker cannot run it.
export function sessionForwardHeaders(env: FounderOsConfig, skill: unknown): Record<string, string> | null {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (typeof skill !== 'string' || !AUTOPILOT_SKILLS.includes(skill)) return headers
  if (!env.AUTOPILOT_DRIVER_SECRET || !env.AUTOPILOT_RELAY_URL) return null
  headers[RELAY_SECRET_HEADER] = `Bearer ${env.AUTOPILOT_DRIVER_SECRET}`
  headers[RELAY_URL_HEADER] = env.AUTOPILOT_RELAY_URL
  return headers
}

// An Autopilot session can run an hour (15 min to pair, 45 to work) with no
// request reaching the container, so the 20-minute idle stop would kill it
// mid-setup. The container stays up while its shim reports a session in
// flight, up to this ceiling: a stuck shim cannot hold a billable instance
// awake for good.
export const KEEP_AWAKE_CEILING_MS = 75 * 60 * 1000

export const STATUS_TIMEOUT_MS = 5000

export async function sessionInFlight(
  fetchStatus: () => Promise<Response>,
  now: number,
  timeoutMs: number = STATUS_TIMEOUT_MS,
): Promise<boolean> {
  try {
    // A shim that does not answer reads as idle: the container stops as it
    // would have without this check.
    let timer: ReturnType<typeof setTimeout> | null = null
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('status timeout')), timeoutMs)
    })
    let res: Response
    try {
      res = await Promise.race([fetchStatus(), late])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
    if (!res.ok) return false
    const body = (await res.json()) as { inFlight?: { startedAt?: unknown } | null }
    const startedAt = typeof body?.inFlight?.startedAt === 'string' ? Date.parse(body.inFlight.startedAt) : NaN
    if (!Number.isFinite(startedAt)) return false
    return now - startedAt < KEEP_AWAKE_CEILING_MS
  } catch {
    return false
  }
}
