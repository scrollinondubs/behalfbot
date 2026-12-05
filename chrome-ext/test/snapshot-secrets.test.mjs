import { test } from 'node:test'
import assert from 'node:assert/strict'
import { READ_FIELD_FN, compactAX, looksSecret, redactSecrets, secretFromRead, secretShapeIds, secretSpans } from '../policy.js'

// Fake credentials are built by concatenation so no scanner mistakes this file
// for a leak. None of them is a real key.
const CF_TOKEN = 'cf' + 'ut_' + 'Q7mZ2xK9pL4vR8nT3wY6bH1jD5sF0gA2cE7uI9oP'
const ACCOUNT_ID = '8a1b2c3d4e5f60718293a4b5c6d7e8f9'
const CURL = `curl "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/tokens/verify" -H "Authorization: Bearer ${CF_TOKEN}"`

// What Accessibility.getFullAXTree gives for Cloudflare's "token created"
// page: the token as plain text next to a Copy button, then an example curl
// command in a code block with the token in its Bearer header.
function tokenCreatedPage() {
  const n = (nodeId, parentId, role, name, ref, extra = {}) => ({ nodeId, parentId, role: { value: role }, name: { value: name }, backendDOMNodeId: ref, ...extra })
  return {
    nodes: [
      n('1', undefined, 'RootWebArea', 'API Tokens | Cloudflare', 1, { childIds: ['2', '3', '4', '6', '7', '8', '10'] }),
      n('2', '1', 'heading', 'Your API token was successfully created', 10),
      n('3', '1', 'StaticText', 'Copy this token to access the Cloudflare API. For security this will not be shown again.', 11),
      n('4', '1', 'generic', '', 30, { childIds: ['5'] }),
      n('5', '4', 'StaticText', CF_TOKEN, 31),
      n('6', '1', 'button', 'Copy API token to clipboard', 32),
      n('7', '1', 'StaticText', 'Test this token', 33),
      n('8', '1', 'code', '', 40, { childIds: ['9'] }),
      n('9', '8', 'StaticText', CURL, 41),
      n('10', '1', 'link', `View account ${ACCOUNT_ID}`, 50),
    ],
  }
}

const readFn = new Function(`return (${READ_FIELD_FN})`)()

test('snapshot of a token-created page carries no token, only pointers to its refs', () => {
  const rows = compactAX(tokenCreatedPage())
  const text = JSON.stringify(rows)
  assert.ok(!text.includes(CF_TOKEN), 'token leaked into the snapshot')
  assert.ok(!text.includes(CF_TOKEN.slice(5, 25)), 'part of the token leaked into the snapshot')
  const byRef = new Map(rows.map((r) => [r.ref, r.name]))
  assert.equal(byRef.get(31), '[secret: save_secret ref 31]')
  assert.equal(
    byRef.get(41),
    `curl "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/tokens/verify" -H "Authorization: Bearer [secret: save_secret ref 41]"`,
  )
  // Ordinary text, the URL and the 32-hex account id are untouched.
  assert.equal(byRef.get(10), 'Your API token was successfully created')
  assert.equal(byRef.get(32), 'Copy API token to clipboard')
  assert.equal(byRef.get(50), `View account ${ACCOUNT_ID}`)
})

test('save_secret on either redacted ref still gets the live token', () => {
  // A StaticText ref resolves to a DOM Text node: no value, only its text.
  // Real Text nodes are covered by the e2e run; a stand-in has no nodeType.
  const plain = readFn.call({ textContent: `  ${CF_TOKEN}\n` })
  assert.deepEqual(plain, { value: CF_TOKEN, field: false, parts: [] })
  assert.deepEqual(secretFromRead(plain), { value: CF_TOKEN })
  const curl = readFn.call({ textContent: CURL })
  assert.deepEqual(secretFromRead(curl), { value: CF_TOKEN })
  // A cell holding the token and its Copy button: textContent glues them
  // with no space, so each text node is judged on its own.
  const cell = { value: `${CF_TOKEN}Copy`, field: false, parts: [CF_TOKEN, 'Copy'] }
  assert.deepEqual(secretFromRead(cell), { value: CF_TOKEN })
})

test('save_secret on a field keeps its whole value; text with no secret is kept whole', () => {
  const field = readFn.call({ value: 'my-project-id-1234', textContent: '' })
  assert.deepEqual(field, { value: 'my-project-id-1234', field: true, parts: [] })
  assert.deepEqual(secretFromRead(field), { value: 'my-project-id-1234' })
  assert.deepEqual(secretFromRead(readFn.call({ value: '', textContent: 'kit-assistant-514520' })), { value: 'kit-assistant-514520' })
  assert.deepEqual(secretFromRead(undefined), { value: '' })
})

test('save_secret refuses text holding two different secrets, accepts one shown twice', () => {
  const other = 'gh' + 'p_' + 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z'
  assert.ok(secretFromRead({ value: `${CF_TOKEN} and ${other}`, field: false }).error)
  assert.deepEqual(secretFromRead({ value: `${CF_TOKEN}\n${CURL}`, field: false }), { value: CF_TOKEN })
})

test('dotted keys are hidden and saved whole, not cut at a pattern edge', () => {
  const sendgrid = 'S' + 'G.' + 'aB3dE5fG7hJ9kL1mN3pQ5r' + '.' + 'Zx8Qw2Er4Ty6Ui8Op0As2Df4Gh6Jk8Lz0Xc2Vb4Nm6Pq'
  const jwt = 'ey' + 'JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' + '.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0' + '.' + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  for (const key of [sendgrid, jwt]) {
    assert.equal(redactSecrets(`Your key: ${key} (shown once)`, 4), 'Your key: [secret: save_secret ref 4] (shown once)')
    assert.deepEqual(secretFromRead({ value: key, field: false }), { value: key })
    assert.deepEqual(secretFromRead({ value: `Your key: ${key}`, field: false }), { value: key })
    assert.deepEqual(secretFromRead({ value: `Authorization: Bearer ${key}`, field: false }), { value: key })
  }
  // A full stop after the key ends the sentence; it is not saved with it.
  assert.deepEqual(secretFromRead({ value: `Your token is ${CF_TOKEN}.`, field: false }), { value: CF_TOKEN })
})

test('screenshot masking sees the Cloudflare token too', () => {
  const ids = secretShapeIds(tokenCreatedPage())
  assert.ok(ids.includes(31) && ids.includes(41))
  assert.ok(!ids.includes(10) && !ids.includes(50))
})

test('known prefixes are caught in running text', () => {
  const tail = 'Zx8Qw2Er4Ty6Ui8Op0As2Df4Gh6Jk8Lz0Xc2Vb4'
  const samples = [
    'cf' + 'ut_' + tail,
    'cf' + 'at_' + tail,
    'sk_' + 'live_' + tail,
    'sk_' + 'test_' + tail,
    'rk_' + 'live_' + tail,
    'rk_' + 'test_' + tail,
    'gh' + 'p_' + tail,
    'gh' + 'o_' + tail,
    'github_' + 'pat_' + tail,
    'xo' + 'xb-' + '1234567890-abcdefghij',
    'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
    'sk-' + 'ant-' + tail,
    'whs' + 'ec_' + tail,
    'np' + 'm_' + tail.slice(0, 36),
    'gl' + 'pat-' + tail.slice(0, 20),
  ]
  for (const s of samples) {
    const line = `Your key: ${s} (shown once)`
    assert.equal(redactSecrets(line, 7), 'Your key: [secret: save_secret ref 7] (shown once)', s.slice(0, 12))
  }
})

test('the Bearer credential is redacted whatever its shape', () => {
  const opaque = 'abcdefghijklmnopqrstuvwxyz'
  assert.equal(redactSecrets(`Authorization: Bearer ${opaque}`, 3), 'Authorization: Bearer [secret: save_secret ref 3]')
  assert.equal(redactSecrets(`-H 'authorization: bearer ${opaque}.x/y+z=='`, 3), "-H 'authorization: bearer [secret: save_secret ref 3]'")
  assert.ok(!looksSecret('Send the token as a Bearer token in the Authorization header'))
})

test('long random-looking runs are caught without a prefix', () => {
  const token = 'Q7mZ2xK9pL4vR8nT3wY6bH1jD5sF0gA2-cE7u'
  assert.deepEqual(secretSpans(`token=${token};`), [[6, 6 + token.length]])
})

test('ordinary page text, ids and URLs are left alone', () => {
  const keep = [
    'Create Additional Tokens with the API Token Templates',
    '550e8400-e29b-41d4-a716-446655440000',
    ACCOUNT_ID,
    `https://dash.cloudflare.com/${ACCOUNT_ID}/pages/view/my-site`,
    'create-a-new-cloudflare-pages-project-2024-guide',
    'MY_ENVIRONMENT_VARIABLE_NAME_FOR_PROD_2',
    'getAccessibilityTreeForBackendNode2Ids',
    'XMLHttpRequestUploadProgressEventHandler2',
    'arn:aws:s3:::my-backup-bucket/nightly/*',
    'Token was created on 2026-12-05 at 14:32:07 UTC',
  ]
  for (const t of keep) assert.equal(redactSecrets(t, 1), t, t)
})

test('redaction happens before the 200-character cut, so no token head survives', () => {
  const long = `${'x '.repeat(90)}${CF_TOKEN}`
  const rows = compactAX({ nodes: [{ nodeId: 'a', role: { value: 'StaticText' }, name: { value: long }, backendDOMNodeId: 9 }] })
  assert.ok(!rows[0].name.includes('cf' + 'ut_'))
})
