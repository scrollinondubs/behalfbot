// Storage seams. InstallCore and RegistryCore only see these shapes, so the
// node tests can back them with node:sqlite and a Map while production hands
// in ctx.storage.sql and ctx.storage.

export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] }
}

export interface KvLike {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

export type FetchLike = (input: Request) => Promise<Response>

// The installer secret set is closed (CONTRACT.md "Installer Worker secret
// set"). Customer secrets are per-install DO storage, never Worker secrets.
export interface InstallerSecrets {
  DISCORD_INSTALLER_BOT_TOKEN: string
  DISCORD_GUILD_ID: string
  DISCORD_ESCALATION_CHANNEL_ID: string
  ANTHROPIC_API_KEY: string
  INSTALLER_SITE_SECRET: string
  INSTALLER_ADMIN_SECRET: string
  // Bearer of the FounderOS executor shim. Scoped in router.ts to fos-*
  // customers and DRIVER_RUNBOOKS; unset means no driver bearer exists.
  AUTOPILOT_DRIVER_SECRET?: string
}

// Plain Worker vars (wrangler.jsonc "vars"), not secrets.
export interface InstallerVars {
  // GitHub login invited to each agent's own repo; unset means jacketyjax.
  OPERATOR_GITHUB_LOGIN?: string
  // Comma-separated Discord user ids added to every install channel.
  OPERATOR_DISCORD_IDS?: string
  // 'off' stops the plaintext key form (keyform.ts) taking box keys, once the
  // sealed form (sealed.ts) has replaced it. Unset means on. The Hetzner
  // token, the Worker's own credential, stays on the plaintext form either way.
  KEYFORM_PLAINTEXT?: string
}

// Handlers return this instead of throwing so results cross the DO RPC
// boundary as plain data.
export interface Reply {
  status: number
  body: Record<string, unknown>
}
