#!/usr/bin/env node
// The stdio MCP server claude starts in an Autopilot session. It holds
// nothing: every tools/list and tools/call goes to the shim's loopback bridge
// (autopilot.mjs startBridge), which owns the relay bearer, the ledger token
// and the scrubbing. Stdio JSON-RPC, no dependencies, same wire shape as
// new-jaxity scripts/autopilot-mcp.mjs.
//
// Env: AUTOPILOT_BRIDGE_URL (http://127.0.0.1:<port>), AUTOPILOT_BRIDGE_TOKEN.

import { createInterface } from 'node:readline'

const BRIDGE = process.env.AUTOPILOT_BRIDGE_URL || ''
const TOKEN = process.env.AUTOPILOT_BRIDGE_TOKEN || ''

if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(BRIDGE) || !TOKEN) {
  process.stderr.write('autopilot-tools: AUTOPILOT_BRIDGE_URL must be a loopback URL and AUTOPILOT_BRIDGE_TOKEN must be set\n')
  process.exit(2)
}

async function bridge(method, path, body) {
  const res = await fetch(BRIDGE + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`bridge answered ${res.status}`)
  return res.json()
}

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

async function onRequest(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    return write({
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'autopilot', version: '0.1.0' } },
    })
  }
  if (method === 'ping') return write({ jsonrpc: '2.0', id, result: {} })
  if (method === 'tools/list') {
    try {
      return write({ jsonrpc: '2.0', id, result: await bridge('GET', '/tools') })
    } catch (err) {
      return write({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } })
    }
  }
  if (method === 'tools/call') {
    try {
      const out = await bridge('POST', '/call', { name: params?.name, arguments: params?.arguments || {} })
      return write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(out.text) }], isError: out.isError === true } })
    } catch (err) {
      return write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `the tool bridge failed: ${String(err?.message || err)}` }], isError: true } })
    }
  }
  if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
  }
  onRequest(msg)
})
