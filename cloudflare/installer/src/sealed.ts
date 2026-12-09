// The sealed key form (behalfbot#362): the customer's browser encrypts each
// key to the box's own public key, the Worker stores ciphertext only, and the
// box pulls and decrypts it with chassis/scripts/key-intake.py. Nothing on
// the operator side (Worker, Jax, Autopilot) ever holds a usable key.
//
// Crypto: RSA-OAEP, 4096-bit, SHA-256 for both the hash and MGF1, one
// ciphertext per value. No hybrid scheme: `openssl enc` cannot do AES-GCM and
// the box has no other AES without a new dependency, while every KEY_ITEMS
// value fits in the 446 bytes one RSA-4096 block holds. The plaintext binds
// the value to its install and item, so the Worker cannot move a blob from
// one item to another without the box refusing it:
//
//   bbsealed1\n<install_id>\n<item>\n<value>
//
// Limit: the Worker serves the page and its JavaScript, so a malicious Worker
// could serve a page that encrypts to a key of its own. The page shows the
// fingerprint of the key it really encrypts to, computed in the browser, and
// the customer compares it with what `behalfbot-key-intake fingerprint` prints
// on their own box.

import { KEY_ITEMS } from './keyform.ts'

export const SEALED_ITEMS = Object.keys(KEY_ITEMS).filter((id) => KEY_ITEMS[id].env !== 'hetzner')
export const SEALED_TTL_S = 24 * 3600
export const BOX_KEY_BITS = 4096
export const CIPHERTEXT_BYTES = BOX_KEY_BITS / 8
// RSA-OAEP with SHA-256: k - 2*hLen - 2 = 512 - 64 - 2.
export const MAX_PLAINTEXT_BYTES = CIPHERTEXT_BYTES - 2 * 32 - 2
export const SEAL_PREFIX = 'bbsealed1'

export interface BoxKey {
  spki_b64: string
  fp: string
  token_sha256: string
  registered_at: number
}

export interface SealedFormState {
  token: string
  items: string[]
  expires_at: number
}

export interface SealedBlob {
  id: string
  item: string
  ct: string
  stored_at: number
  expires_at: number
}

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const HEX64_RE = /^[0-9a-f]{64}$/

export function b64decode(s: string): Uint8Array | null {
  if (typeof s !== 'string' || s.length % 4 !== 0 || !B64_RE.test(s)) return null
  try {
    const bin = atob(s)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function b64encode(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// Same shape as an OpenSSH fingerprint: SHA256 of the SPKI DER, unpadded base64.
export async function spkiFingerprint(der: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', der))
  return 'SHA256:' + b64encode(d).replace(/=+$/, '')
}

// The fingerprint is computed here from the key the Worker actually stores,
// never taken from the caller.
export async function parseBoxKey(
  body: Record<string, unknown>,
): Promise<{ ok: true; spki_b64: string; fp: string; token_sha256: string } | { ok: false; error: string }> {
  const want = 'want {public_key: base64 SPKI DER of an RSA-4096 key, token_sha256: 64 lowercase hex}'
  if (typeof body.public_key !== 'string' || typeof body.token_sha256 !== 'string') return { ok: false, error: want }
  if (!HEX64_RE.test(body.token_sha256)) return { ok: false, error: want }
  const spki = body.public_key.replace(/\s+/g, '')
  const der = b64decode(spki)
  if (!der) return { ok: false, error: want }
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey('spki', der, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt'])
  } catch {
    return { ok: false, error: 'public_key is not an RSA public key' }
  }
  const alg = key.algorithm as unknown as { modulusLength?: number }
  if (alg.modulusLength !== BOX_KEY_BITS) return { ok: false, error: `the box key must be RSA-${BOX_KEY_BITS}` }
  return { ok: true, spki_b64: spki, fp: await spkiFingerprint(der), token_sha256: body.token_sha256 }
}

export function parseSealedFormCreate(body: Record<string, unknown>): { ok: true; items: string[] } | { ok: false; error: string } {
  const items = body.items
  if (!Array.isArray(items) || items.length === 0 || items.length > SEALED_ITEMS.length) {
    return { ok: false, error: `want {items: [...]}, from ${SEALED_ITEMS.join(', ')}` }
  }
  for (const i of items) {
    if (i === 'hetzner_token') return { ok: false, error: 'hetzner_token is the Worker\'s own credential, not a box secret: use the plaintext key form for it' }
    if (typeof i !== 'string' || !SEALED_ITEMS.includes(i)) return { ok: false, error: `unknown item ${String(i)}` }
  }
  return { ok: true, items: [...new Set(items as string[])] }
}

// The submit body: {sealed: {<item>: <base64 ciphertext>}}. Anything that is
// not exactly one RSA block of ciphertext per listed item is refused, so a
// plaintext value can never be stored here by mistake.
export function parseSealedSubmit(raw: unknown, allowed: string[]): { ok: true; sealed: Record<string, string> } | { ok: false; error: string } {
  const s = (raw as { sealed?: unknown } | null)?.sealed
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, error: 'want {sealed: {item: ciphertext}}' }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
    if (!allowed.includes(k)) return { ok: false, error: `item ${k} is not on this form` }
    const bytes = typeof v === 'string' ? b64decode(v) : null
    if (!bytes || bytes.length !== CIPHERTEXT_BYTES) return { ok: false, error: `item ${k} is not a sealed value` }
    out[k] = v as string
  }
  if (Object.keys(out).length === 0) return { ok: false, error: 'nothing to save' }
  return { ok: true, sealed: out }
}

// Served verbatim in the page under a CSP nonce. The tests pull this exact
// text out of the rendered page and run bbSeal / bbFingerprint in Node, so
// what is tested is what the browser runs. Plain ES2020, no build step.
export const SEALED_CLIENT_JS = `
async function bbImport(spkiB64) {
  const der = Uint8Array.from(atob(spkiB64), (c) => c.charCodeAt(0))
  return { der, key: await crypto.subtle.importKey('spki', der, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']) }
}
async function bbFingerprint(spkiB64) {
  const { der } = await bbImport(spkiB64)
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', der))
  return 'SHA256:' + btoa(String.fromCharCode(...d)).replace(/=+$/, '')
}
async function bbSeal(spkiB64, installId, item, value) {
  const { key } = await bbImport(spkiB64)
  const pt = new TextEncoder().encode('${SEAL_PREFIX}\\n' + installId + '\\n' + item + '\\n' + value)
  if (pt.length > ${MAX_PLAINTEXT_BYTES}) throw new Error('too long')
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, pt))
  let bin = ''
  for (const b of ct) bin += String.fromCharCode(b)
  return btoa(bin)
}
if (typeof document !== 'undefined') {
  const d = JSON.parse(document.getElementById('sealed-data').textContent)
  const fpEl = document.getElementById('fp')
  bbFingerprint(d.spki).then((fp) => { fpEl.textContent = fp }, () => { fpEl.textContent = 'could not read the key' })
  const form = document.getElementById('sealed-form')
  const status = document.getElementById('status')
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    status.textContent = ''
    const sealed = {}
    let bad = false
    for (const it of d.items) {
      const input = document.getElementById(it.id)
      const note = document.getElementById(it.id + '-note')
      note.textContent = ''
      const v = input.value.trim()
      if (!v) continue
      if (!new RegExp(it.re).test(v)) {
        note.textContent = "That doesn't look like the right kind of key. Check you copied all of it."
        bad = true
        continue
      }
      try {
        sealed[it.id] = await bbSeal(d.spki, d.install, it.id, v)
      } catch (e) {
        note.textContent = 'That one is too long to seal. Check you copied only the key.'
        bad = true
      }
    }
    if (bad) return
    if (Object.keys(sealed).length === 0) { status.textContent = 'Paste at least one key first.'; return }
    const btn = form.querySelector('button')
    btn.disabled = true
    try {
      const res = await fetch(location.pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sealed }) })
      if (!res.ok) throw new Error(String(res.status))
      for (const it of d.items) document.getElementById(it.id).value = ''
      form.hidden = true
      document.getElementById('done').hidden = false
    } catch (e) {
      btn.disabled = false
      status.textContent = 'Sending failed. Nothing was saved. Try again in a minute, or ask for a new link.'
    }
  })
}
`

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

export function sealedCsp(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#111}
h1{font-size:24px}.item{border:1px solid #ddd;border-radius:10px;padding:14px 16px;margin:14px 0}
label{font-weight:600}.help{color:#555;font-size:14px;margin:4px 0 8px}input{width:100%;box-sizing:border-box;padding:10px;font:inherit;border:1px solid #bbb;border-radius:8px}
.note{color:#b00;font-size:14px;margin:6px 0 0}button{font:inherit;padding:10px 18px;border:0;border-radius:8px;background:#111;color:#fff;cursor:pointer}
.fp{font:14px ui-monospace,monospace;background:#f4f4f4;border-radius:8px;padding:10px;word-break:break-all}.small{color:#666;font-size:13px}`

export function renderSealedForm(name: string, installId: string, st: SealedFormState, box: BoxKey, nonce: string): string {
  const rows = st.items.map((id) => {
    const it = KEY_ITEMS[id]
    return `<div class="item">
  <label for="${id}">${esc(it.label)}</label>
  <p class="help">${esc(it.help)}</p>
  <input id="${id}" type="password" autocomplete="off" spellcheck="false" placeholder="Paste here">
  <p class="note" id="${id}-note"></p>
</div>`
  }).join('\n')
  const data = JSON.stringify({ spki: box.spki_b64, install: installId, items: st.items.map((id) => ({ id, re: KEY_ITEMS[id].re.source })) }).replace(/</g, '\\u003c')
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Behalf.bot: keys for your bot</title><style>${STYLE}</style></head><body>
<h1>Keys for ${esc(name)}'s bot</h1>
<p>Paste each key and press Save. Your browser locks each key to your own server before it leaves this page, and only your server can unlock it. We get the locked copy and nothing else. That goes for Jax too.</p>
<p>Your server's fingerprint:</p>
<p class="fp" id="fp">checking...</p>
<p class="small">Run <code>sudo behalfbot-key-intake fingerprint</code> on your server. It should print the same line. If it doesn't, stop and tell us in your install channel before you paste anything.</p>
<noscript><p class="note">This page needs JavaScript to lock your keys. Nothing is sent without it.</p></noscript>
<form id="sealed-form">${rows}<button type="submit">Save</button><p class="note" id="status"></p></form>
<div id="done" hidden><p><strong>Sent.</strong> Your server picks the keys up within a minute or two. You can close this page. This link has now been used up.</p></div>
<p class="small">This link works once and expires ${new Date(st.expires_at * 1000).toUTCString()}.</p>
<script type="application/json" id="sealed-data">${data}</script>
<script nonce="${nonce}">${SEALED_CLIENT_JS}</script>
</body></html>`
}
