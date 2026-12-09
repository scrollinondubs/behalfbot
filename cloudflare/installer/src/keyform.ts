// The key form: a one-time page where a customer pastes the keys their
// install needs, so no key ever passes through chat or an operator.
//
// Admin mints a link (POST /installs/:id/keyform {user, items}); the customer
// opens GET /k/:installId/:token, pastes, and POST /k/:installId/:token sends
// each value to the box over the pinned SSH transport as stdin (never in a
// command line), or for the Hetzner token into the install DO. Items, env var
// names and target files are fixed here: the caller only picks from this list.

export interface KeyItem {
  label: string
  help: string
  // The env var written on the box, or 'hetzner' for the DO-held token.
  env: string | 'hetzner'
  // File under /home/<user>/ that gets ENV=value. Unused for 'hetzner'.
  file: string
  re: RegExp
}

export const KEY_ITEMS: Record<string, KeyItem> = {
  hetzner_token: {
    label: 'Hetzner Cloud API token',
    help: 'Hetzner Console > your project > Security > API tokens > Generate API token. Permission: Read & Write. Copy it straight into this box.',
    env: 'hetzner',
    file: '',
    re: /^[A-Za-z0-9]{64}$/,
  },
  discord_bot_token: {
    label: "Your bot's Discord token",
    help: 'discord.com/developers/applications > your bot > Bot > Reset Token. Also turn on Message Content Intent on the same page.',
    env: 'DISCORD_BOT_TOKEN',
    file: '.claude/channels/discord/.env',
    re: /^[A-Za-z0-9_-]{20,40}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{20,60}$/,
  },
  github_pat: {
    label: "Your bot's GitHub token",
    help: "Signed in as your bot's GitHub account: Settings > Developer settings > Personal access tokens > Fine-grained > Generate new token.",
    env: 'GITHUB_PAT',
    file: '.behalfbot/.env',
    re: /^(ghp_[A-Za-z0-9]{30,60}|github_pat_[A-Za-z0-9_]{40,120})$/,
  },
  briefings_webhook: {
    label: 'Discord webhook for your briefings channel',
    help: 'In your private server: create a channel called briefings > Edit Channel > Integrations > Webhooks > New Webhook > Copy Webhook URL.',
    env: 'BRIEFINGS_WEBHOOK_URL',
    file: '.behalfbot/.env',
    re: /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{50,100}$/,
  },
  ops_webhook: {
    label: 'Discord webhook for your ops channel',
    help: 'Same again for a channel called ops, where your bot reports its own health: Edit Channel > Integrations > Webhooks > New Webhook > Copy Webhook URL.',
    env: 'OPS_WEBHOOK_URL',
    file: '.behalfbot/.env',
    re: /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{50,100}$/,
  },
  openai_api_key: {
    label: 'OpenAI API key (optional)',
    help: 'platform.openai.com > API keys > Create new secret key.',
    env: 'OPENAI_API_KEY',
    file: '.behalfbot/.env',
    re: /^sk-[A-Za-z0-9_-]{20,200}$/,
  },
}

export const KEYFORM_USER_RE = /^[a-z][a-z0-9]{1,20}$/
export const KEYFORM_TTL_S = 24 * 3600

export interface KeyFormState {
  token: string
  user: string
  items: string[]
  saved: string[]
  expires_at: number
}

export function parseKeyFormCreate(body: Record<string, unknown>): { ok: true; user: string; items: string[] } | { ok: false; error: string } {
  if (typeof body.user !== 'string' || !KEYFORM_USER_RE.test(body.user)) return { ok: false, error: 'want {user: the Linux user the bot runs as}' }
  const items = body.items
  if (!Array.isArray(items) || items.length === 0 || items.length > 8) return { ok: false, error: `want {items: [...]}, from ${Object.keys(KEY_ITEMS).join(', ')}` }
  for (const i of items) if (typeof i !== 'string' || !(i in KEY_ITEMS)) return { ok: false, error: `unknown item ${String(i)}` }
  return { ok: true, user: body.user, items: [...new Set(items as string[])] }
}

// The remote side reads the value from stdin and replaces any earlier
// ENV= line in the target file. Every interpolated piece comes from
// KEY_ITEMS or a validated user name, never from the request.
export function writeEnvCommand(user: string, item: KeyItem): string {
  const f = `/home/${user}/${item.file}`
  // mkdir -p runs as root, so every directory it creates under the home is
  // root-owned and the bot cannot reach its own file. Chown each one.
  const parts = item.file.split('/').slice(0, -1)
  const dirs = parts.map((_, i) => `'/home/${user}/${parts.slice(0, i + 1).join('/')}'`)
  return [
    'set -e',
    'umask 077',
    `f='${f}'`,
    'mkdir -p "$(dirname "$f")"',
    'touch "$f"',
    'v=$(cat)',
    '[ -n "$v" ] || exit 3',
    `{ grep -v '^${item.env}=' "$f" || true; printf '%s=%s\\n' '${item.env}' "$v"; } > "$f.tmp"`,
    'mv "$f.tmp" "$f"',
    'chmod 600 "$f"',
    `chown ${user}:${user} "$f" ${dirs.join(' ')}`,
  ].join('; ')
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

export function renderKeyForm(name: string, st: KeyFormState, notes: Record<string, string> = {}): string {
  const rows = st.items.map((id) => {
    const it = KEY_ITEMS[id]
    const done = st.saved.includes(id)
    const note = notes[id] ? `<p class="note">${esc(notes[id])}</p>` : ''
    return `<div class="item${done ? ' done' : ''}">
  <label for="${id}">${esc(it.label)}${done ? ' <span class="ok">Saved</span>' : ''}</label>
  <p class="help">${esc(it.help)}</p>
  <input id="${id}" name="${id}" type="password" autocomplete="off" spellcheck="false" placeholder="${done ? 'Saved. Paste again only to replace it.' : 'Paste here'}">
  ${note}
</div>`
  }).join('\n')
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Behalf.bot: keys for your bot</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#111}
h1{font-size:24px}.item{border:1px solid #ddd;border-radius:10px;padding:14px 16px;margin:14px 0}.item.done{border-color:#2a8a4a}
label{font-weight:600}.help{color:#555;font-size:14px;margin:4px 0 8px}input{width:100%;box-sizing:border-box;padding:10px;font:inherit;border:1px solid #bbb;border-radius:8px}
.ok{color:#2a8a4a;font-size:14px}.note{color:#b00;font-size:14px;margin:6px 0 0}button{font:inherit;padding:10px 18px;border:0;border-radius:8px;background:#111;color:#fff;cursor:pointer}
.small{color:#666;font-size:13px}</style></head><body>
<h1>Keys for ${esc(name)}'s bot</h1>
<p>Paste each key below and press Save. They go straight to your bot's server, encrypted in transit, and are never shown to anyone, Jax included. Leave a box empty to skip it.</p>
<form method="post">${rows}<button type="submit">Save</button></form>
<p class="small">This link is yours alone and expires ${new Date(st.expires_at * 1000).toUTCString()}.</p>
</body></html>`
}
