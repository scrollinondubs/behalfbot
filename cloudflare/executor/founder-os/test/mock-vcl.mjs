// Reference mock of the VCL tenant-scoped ledger API
// (docs/founder-os-ledger-api.md). Every rule in the contract's "Tenant rules"
// section is implemented here, so it doubles as an executable spec for
// vibecodelisboa#508. It also records every request it receives, which is how
// the isolation tests prove the executor never even asked for another
// founder's data.

import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { CONTENT_SHA, SKILLS, STAGE_FILES } from './fixtures/content.mjs'

const TABLES = ['artifacts', 'pains', 'interviews', 'audits', 'prfaq_versions', 'gate_decisions', 'stage_progress']
const AUDIT_TARGETS = new Set(['artifacts', 'pains', 'interviews', 'prfaq_versions'])
const EVIDENCE_TABLES = new Set(['artifacts', 'pains', 'interviews', 'prfaq_versions', 'audits'])

function hasFounderIdKey(v) {
  if (Array.isArray(v)) return v.some(hasFounderIdKey)
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => k === 'founder_id' || hasFounderIdKey(x))
  return false
}

export async function startMockVcl() {
  const now = () => new Date().toISOString()
  const founders = new Map()
  const rows = Object.fromEntries(TABLES.map(t => [t, []]))
  const tokens = new Map()
  const requests = []
  const sessionResults = []
  // GET /content/skill and /content/stage serve the synthetic fixtures
  // (fixtures/content.mjs) for the token's skill, as VCL serves the session's,
  // until a test sets a body or a handler (req, url, send) => void.
  let skillContent = null
  let stageContent = null
  // GET /safari/corpus works the same way: 404 until a test serves something.
  let safariCorpus = null
  // Autopilot sessions: what each /tracking-setup and /funnel call carried,
  // per founder, in arrival order. `tracking.fail` makes one route answer an
  // error: { '/tracking-setup/secret': 500 }.
  // `tracking.amplitude`, when a test sets { apiKey, secretKey }, is what the
  // connect proof checks the saved pair against.
  const tracking = { statuses: [], secrets: [], results: [], reachEmail: [], postHistory: [], fail: {}, amplitude: null }

  const state = {
    founders,
    rows,
    requests,
    sessionResults,
    tracking,
    addFounder({ stage = 1, name = 'Test founder' } = {}) {
      const founder_id = randomUUID()
      founders.set(founder_id, {
        founder_id, display_name: name, cohort: 'c1', current_stage: stage, context: {},
        created_at: now(), updated_at: now(),
      })
      for (let s = 0; s <= stage; s++) {
        rows.stage_progress.push({
          id: randomUUID(), founder_id, stage: s, status: s < stage ? 'passed' : 'in_progress',
          started_at: now(), passed_at: s < stage ? now() : null, updated_at: now(),
        })
      }
      return founder_id
    },
    seed(table, founder_id, fields) {
      const row = { id: randomUUID(), founder_id, created_at: now(), ...fields }
      rows[table].push(row)
      return row
    },
    // Like VCL, a token is minted for one session and so one skill.
    mintToken(founder_id, { ttlMs = 15 * 60 * 1000, skill = null, sessionId = randomUUID() } = {}) {
      const token = `tok_${randomUUID().replace(/-/g, '')}`
      tokens.set(token, { founder_id, session_id: sessionId, expires_at: new Date(Date.now() + ttlMs).toISOString(), skill })
      return token
    },
    tokenInfo: token => tokens.get(token),
    serveSkillContent(value) {
      skillContent = value
    },
    serveStageContent(value) {
      stageContent = value
    },
    serveSafariCorpus(value) {
      safariCorpus = value
    },
    rowsFor: (table, founder_id) => rows[table].filter(r => r.founder_id === founder_id),
  }

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: raw })
      const send = (status, body) => {
        res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' })
        res.end(body === undefined ? undefined : JSON.stringify(body))
      }
      const fail = (status, error) => send(status, { error, message: error })

      const token = (req.headers.authorization || '').replace(/^Bearer /, '')
      const info = tokens.get(token)
      if (!info) return fail(401, 'unauthorized')
      if (Date.parse(info.expires_at) <= Date.now() && !req.url.startsWith('/me')) return fail(403, 'token_expired')
      const fid = info.founder_id

      const url = new URL(req.url, 'http://mock')
      if (url.searchParams.has('founder_id')) return fail(400, 'founder_id_not_accepted')
      let body = {}
      if (raw) {
        try {
          body = JSON.parse(raw)
        } catch {
          return fail(400, 'bad_request')
        }
        if (hasFounderIdKey(body)) return fail(400, 'founder_id_not_accepted')
      }
      const mine = table => rows[table].filter(r => r.founder_id === fid)
      const owned = (table, id) => mine(table).find(r => r.id === id)
      const insert = (table, fields) => {
        const row = { id: randomUUID(), founder_id: fid, created_at: now(), ...fields }
        rows[table].push(row)
        return send(201, row)
      }
      const p = url.pathname
      const m = req.method

      if (m === 'GET' && p === '/me') {
        const { skill: _skill, ...me } = info
        return send(200, me)
      }
      if (m === 'GET' && p === '/founder') return send(200, founders.get(fid))
      if (m === 'GET' && p === '/content/skill') {
        if (typeof skillContent === 'function') return skillContent(req, url, send)
        if (skillContent !== null) return send(200, skillContent)
        if (!info.skill || !Object.hasOwn(SKILLS, info.skill)) return fail(404, 'not_found')
        return send(200, { base_sha: CONTENT_SHA, name: info.skill, text: SKILLS[info.skill] })
      }
      if (m === 'GET' && p === '/content/stage') {
        if (typeof stageContent === 'function') return stageContent(req, url, send)
        if (stageContent !== null) return send(200, stageContent)
        // VCL serves the venture's track; here the session's skill stands in for it.
        const track = String(info.skill).startsWith('founder-os-basic-') ? 'basic' : 'advanced'
        const files = STAGE_FILES[track][Number(url.searchParams.get('stage'))] ?? []
        return send(200, { base_sha: CONTENT_SHA, files })
      }
      if (m === 'GET' && p === '/safari/corpus') {
        if (safariCorpus === null) return fail(404, 'not_found')
        if (typeof safariCorpus === 'function') return safariCorpus(req, url, send)
        return send(200, safariCorpus)
      }
      if (m === 'GET' && p === '/stage-progress') return send(200, { rows: mine('stage_progress') })
      const gp = /^\/stage-progress\/(\d+)\/gate-pending$/.exec(p)
      if (m === 'POST' && gp) {
        const row = mine('stage_progress').find(r => r.stage === Number(gp[1]))
        if (!row || founders.get(fid).current_stage !== row.stage) return fail(422, 'ledger_error')
        row.status = 'gate_pending'
        return send(200, row)
      }

      if (m === 'GET' && p === '/artifacts') {
        let list = mine('artifacts')
        if (url.searchParams.has('stage')) list = list.filter(r => r.stage === Number(url.searchParams.get('stage')))
        if (url.searchParams.has('kind')) list = list.filter(r => r.kind === url.searchParams.get('kind'))
        return send(200, { rows: list })
      }
      const art = /^\/artifacts\/([^/]+)$/.exec(p)
      if (m === 'GET' && art) {
        const row = owned('artifacts', decodeURIComponent(art[1]))
        return row ? send(200, row) : fail(404, 'not_found')
      }
      if (m === 'POST' && p === '/artifacts') {
        if (!body.kind || !body.body || !Number.isInteger(body.stage)) return fail(422, 'ledger_error')
        const version = mine('artifacts').filter(r => r.kind === body.kind).length + 1
        return insert('artifacts', { stage: body.stage, kind: body.kind, title: body.title ?? null, body: body.body, meta: body.meta ?? {}, version })
      }

      if (m === 'GET' && p === '/pains') return send(200, { rows: mine('pains') })
      if (m === 'POST' && p === '/pains') {
        if (!body.quote) return fail(422, 'ledger_error')
        return insert('pains', { quote: body.quote, job: body.job ?? null, tags: body.tags ?? [] })
      }
      if (m === 'GET' && p === '/interviews') return send(200, { rows: mine('interviews') })
      if (m === 'POST' && p === '/interviews') {
        if (!body.interviewee || !body.notes) return fail(422, 'ledger_error')
        return insert('interviews', { interviewee: body.interviewee, notes: body.notes, commitment: body.commitment ?? 'none', earlyvangelist: !!body.earlyvangelist })
      }

      if (m === 'GET' && p === '/audits') return send(200, { rows: mine('audits') })
      if (m === 'POST' && p === '/audits') {
        if (!AUDIT_TARGETS.has(body.target_table)) return fail(422, 'ledger_error')
        if (!owned(body.target_table, body.target_id)) return fail(404, 'not_found')
        return insert('audits', { target_table: body.target_table, target_id: body.target_id, auditor: body.auditor, check_name: body.check_name, verdict: body.verdict, findings: body.findings ?? null })
      }

      if (m === 'GET' && p === '/prfaq') return send(200, { rows: mine('prfaq_versions') })
      if (m === 'GET' && p === '/prfaq/latest') return send(200, mine('prfaq_versions').at(-1) ?? null)
      if (m === 'POST' && p === '/prfaq') {
        return insert('prfaq_versions', { stage: body.stage, body: body.body, assumptions: body.assumptions ?? [], version: mine('prfaq_versions').length })
      }

      if (m === 'GET' && p === '/gate-decisions') return send(200, { rows: mine('gate_decisions') })
      if (m === 'POST' && p === '/gate-decisions') {
        if (body.sean_signoff === true || body.decided_by === 'claude+sean') return fail(403, 'signoff_not_allowed')
        if (!Array.isArray(body.evidence) || body.evidence.length === 0) return fail(422, 'ledger_error')
        for (const ref of body.evidence) {
          if (!EVIDENCE_TABLES.has(ref?.table) || !owned(ref.table, ref.id)) return fail(404, 'not_found')
        }
        if (body.decision === 'pass' && body.stage >= 3) return fail(422, 'ledger_error')
        return insert('gate_decisions', { stage: body.stage, gate_id: body.gate_id, decision: body.decision, decided_by: body.decided_by, sean_signoff: false, evidence: body.evidence, rationale: body.rationale })
      }

      if (m === 'POST' && Object.hasOwn(tracking.fail, p)) return fail(tracking.fail[p], 'forced_failure')
      if (m === 'POST' && p === '/tracking-setup/status') {
        if (!['pairing', 'running', 'human_step', 'done', 'failed'].includes(body.status)) return fail(400, 'bad_request')
        tracking.statuses.push({ founder_id: fid, ...body })
        return send(200, { ok: true })
      }
      if (m === 'POST' && p === '/tracking-setup/secret') {
        if (!['amplitude_api_key', 'amplitude_secret_key'].includes(body.item) || typeof body.value !== 'string' || !body.value) return fail(400, 'bad_request')
        tracking.secrets.push({ founder_id: fid, item: body.item, value: body.value })
        // Once both items are held VCL runs its Amplitude connect proof, and
        // says whether the pair worked. Never echoes a value.
        const latest = item => tracking.secrets.findLast(s => s.founder_id === fid && s.item === item)?.value
        const api = latest('amplitude_api_key')
        const secret = latest('amplitude_secret_key')
        const connected = !!api && !!secret &&
          (tracking.amplitude === null || (api === tracking.amplitude.apiKey && secret === tracking.amplitude.secretKey))
        return send(200, { ok: true, item: body.item, connected })
      }
      if (m === 'POST' && p === '/tracking-setup/result') {
        tracking.results.push({ founder_id: fid, ...body })
        return send(200, { ok: true })
      }
      if (m === 'POST' && p === '/funnel/posts/reach-email') {
        if (!Array.isArray(body.rows)) return fail(400, 'bad_request')
        tracking.reachEmail.push({ founder_id: fid, rows: body.rows })
        return send(200, { ok: true, updated: body.rows.length })
      }
      if (m === 'POST' && p === '/funnel/posts/history') {
        if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > 100) return fail(400, 'bad_request')
        tracking.postHistory.push({ founder_id: fid, rows: body.rows })
        return send(200, { matched: 1, created: body.rows.length - 1, unmatched: [] })
      }

      if (m === 'POST' && p === '/session/result') {
        if (body.session_id !== info.session_id) return fail(403, 'token_founder_mismatch')
        sessionResults.push({ founder_id: fid, ...body })
        tokens.delete(token)
        return send(204)
      }

      return fail(404, 'not_found')
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    ...state,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
