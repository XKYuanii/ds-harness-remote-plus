#!/usr/bin/env node

import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { callBridge } from './ai-client.mjs'
import { controls, sessionClient } from './ai-sessions.mjs'

const { version } = createRequire(import.meta.url)('../package.json')
const maxBytes = 32 * 1024 * 1024
const text = { type: 'string' }
const id = { type: 'string', minLength: 1 }
const hostId = { ...id, description: 'Device ID from dsh_hosts, or local.' }
const operationId = { ...id, pattern: '^[0-9a-f]{32}$', description: 'Caller-generated 16 random bytes in lowercase hex.' }
const target = { hostId, workspaceId: id, sessionId: id }
const localCodex = { hostId: { type: 'string', enum: ['local'] } }
const codexThread = { ...localCodex, threadId: { ...id, maxLength: 256 } }
const binding = { ...id, description: 'Saved conversation name. Use this instead of all three target IDs.' }
const timeoutMs = { type: 'integer', minimum: 0, maximum: 60000 }
const attachment = {
  type: 'object', additionalProperties: false, required: ['type', 'name', 'mimeType', 'data'],
  properties: {
    type: { type: 'string', enum: ['image', 'file'] }, name: id, mimeType: id,
    data: { ...id, description: 'Base64-encoded bytes.' },
  },
}

function tool(description, required = {}, optional = {}) {
  return { description, inputSchema: {
    type: 'object', additionalProperties: false, required: Object.keys(required),
    properties: { ...required, ...optional },
  } }
}

function conversation(description, required = {}, optional = {}) {
  return tool(description + ' Supply either binding or the full hostId/workspaceId/sessionId triple.',
    required, { ...target, binding, ...optional })
}

const operations = {
  hosts: tool('List devices.'),
  workspaces: tool('List workspaces.', { hostId }, { cursor: text }),
  sessions: tool('List conversations.', { hostId, workspaceId: id }, { cursor: text }),
  search: tool('Find conversations by title or session ID on one device.', { hostId, query: id },
    { workspaceId: id, match: { type: 'string', enum: ['contains', 'exact'] }, cursor: text }),
  bind: tool('Save a verified target by name without overwriting another target.', { binding, ...target }),
  bindings: tool('List this client’s saved conversation names and IDs.'),
  unbind: tool('Remove a saved name, keeping the conversation.', { binding }),
  read: conversation('Read conversation history.', {}, { cursor: text }),
  status: conversation('Read the current conversation state.'),
  wait: conversation('Wait for conversation status.', {}, { timeoutMs }),
  reply: conversation('Wait and return visible assistant messages following a specific send requestId.',
    { requestId: id }, { timeoutMs }),
  receipt: tool('Look up a submission by its operation ID.', { hostId, operationId }),
  codexSearch: tool('Find saved local Codex conversations. Use nextCursor for the following page.',
    localCodex, { query: { ...id, maxLength: 1024 }, cursor: { ...id, maxLength: 4096 } }),
  codexRead: tool('Read visible messages and the activeTurnId if present. Use nextCursor for older messages.',
    codexThread, { cursor: { ...id, maxLength: 80 } }),
  codexQueue: tool('Queue the exact text in a saved local Codex conversation. An accepted receipt confirms enqueue only.',
    { ...codexThread, operationId, text: { ...id, maxLength: 256 * 1024 } }),
  codexSteer: tool('Steer the specified running local Codex turn with exact text. Does not queue or start a new turn.',
    { ...codexThread, operationId, text: { ...id, maxLength: 256 * 1024, pattern: '\\S' },
      expectedTurnId: { ...id, maxLength: 256, pattern: '^\\S+$', description: 'activeTurnId from codexRead.' } }),
  send: conversation('Send text or attachments to a conversation.', { operationId }, {
    mode: { type: 'string', enum: ['normal', 'queue', 'steer'], default: 'normal' },
    text, attachments: { type: 'array', items: attachment },
  }),
}
for (const [name, { description, scope, properties, required }] of Object.entries(controls)) {
  if (Object.hasOwn(operations, name)) throw Error('DUPLICATE_ACTION')
  const requiredFields = {}, optionalFields = {}
  for (const [key, rule] of Object.entries(properties)) {
    if (scope === 'session' && Object.hasOwn(target, key)) continue
    const fields = required.includes(key) ? requiredFields : optionalFields
    fields[key] = key === 'operationId' ? operationId : key === 'hostId' ? hostId : rule
  }
  const define = scope === 'session' ? conversation : tool
  operations[name] = define(description, requiredFields, optionalFields)
}
const tools = Object.entries(operations).map(([op, def]) => ({ name: 'dsh_' + op, ...def }))

function valid(value, rule) {
  if (Object.hasOwn(rule, 'const')) return value === rule.const
  if (rule.anyOf) return rule.anyOf.some(part => valid(value, part))
  if (rule.type === 'boolean') return typeof value === 'boolean'
  if (rule.type === 'null') return value === null
  if (rule.type === 'object') {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && (rule.required ?? []).every(key => Object.hasOwn(value, key))
      && Object.keys(value).every(key => Object.hasOwn(rule.properties, key) && valid(value[key], rule.properties[key]))
  }
  if (rule.type === 'array') return Array.isArray(value) && value.length >= (rule.minItems ?? 0)
    && value.length <= (rule.maxItems ?? Infinity) && value.every(item => valid(item, rule.items))
  if (rule.type === 'integer' || rule.type === 'number') return Number.isFinite(value)
    && (rule.type !== 'integer' || Number.isSafeInteger(value))
    && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity)
    && value > (rule.exclusiveMinimum ?? -Infinity) && value < (rule.exclusiveMaximum ?? Infinity)
  return rule.type === 'string' && typeof value === 'string' && value.length >= (rule.minLength ?? 0)
    && value.length <= (rule.maxLength ?? Infinity)
    && (!rule.enum || rule.enum.includes(value)) && (!rule.pattern || new RegExp(rule.pattern).test(value))
}

async function dispatch(request, call) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('INVALID_REQUEST')
  const { op, ...params } = request
  if (typeof op !== 'string' || !Object.hasOwn(operations, op) || !valid(params, operations[op].inputSchema)
    || (op === 'send' && !params.text && !params.attachments?.length)) throw Error('INVALID_REQUEST')
  if (operations[op].inputSchema.properties.binding && !operations[op].inputSchema.required.includes('binding')) {
    const ids = Object.keys(target).filter(k => Object.hasOwn(params, k))
    if (params.binding ? ids.length !== 0 : ids.length !== 3) throw Error('INVALID_TARGET')
  }
  if (Buffer.byteLength(JSON.stringify(request)) > maxBytes) throw Error('REQUEST_TOO_LARGE')
  return call(request)
}

// Never include payloads, credential-bearing errors or local paths in diagnostics.
function errorCode(err) {
  const code = err?.code ?? err?.message
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'BRIDGE_ERROR'
}

function parse(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw Error('INVALID_JSON')
  }
}

async function readJson(stream) {
  const chunks = []
  let length = 0
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > maxBytes) throw Error('REQUEST_TOO_LARGE')
    chunks.push(chunk)
  }
  return parse(Buffer.concat(chunks, length))
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

export async function rpc(message, call) {
  const { id, jsonrpc, method, params } = message ?? {}
  if (jsonrpc !== '2.0' || typeof method !== 'string'
    || (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))) {
    return rpcError(null, -32600, 'Invalid request')
  }
  // Notifications never dispatch a tool, including a send without an id.
  if (id === undefined) return
  let result
  switch (method) {
    case 'initialize': {
      const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      const requested = params?.protocolVersion
      result = {
        protocolVersion: protocols.includes(requested) ? requested : protocols[0],
        capabilities: { tools: {} }, serverInfo: { name: 'dsh-ai', version },
      }
      break
    }
    case 'ping':
      result = {}
      break
    case 'tools/list':
      result = { tools }
      break
    case 'tools/call': {
      const op = typeof params?.name === 'string' && params.name.startsWith('dsh_') ? params.name.slice(4) : ''
      const args = params?.arguments === undefined ? {} : params.arguments
      if (!Object.hasOwn(operations, op) || !args || typeof args !== 'object' || Array.isArray(args) || Object.hasOwn(args, 'op')) {
        return rpcError(id, -32602, 'Invalid parameters')
      }
      try {
        const output = await dispatch({ op, ...args }, call)
        result = { content: [{ type: 'text', text: JSON.stringify(output) }] }
      } catch (err) {
        result = { isError: true, content: [{ type: 'text', text: errorCode(err) }] }
      }
      break
    }
    default: return rpcError(id, -32601, 'Method not found')
  }
  return { jsonrpc: '2.0', id, result }
}

export async function mcp(input, output, call) {
  // Keep mutation order, but never hold a later steer behind a long poll.
  const waits = new Set()
  const write = async reply => {
    if (reply && !output.write(JSON.stringify(reply) + '\n')) await once(output, 'drain')
  }
  let writeError
  function waitForReply(message) {
    const pending = rpc(message, call).then(write).catch(error => { writeError = error })
      .finally(() => waits.delete(pending))
    waits.add(pending)
  }
  // Delimit in bytes, including when a UTF-8 code point straddles a chunk.
  let parts = []
  let size = 0
  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end === -1 ? chunk.length : end)
      size += part.length
      if (size <= maxBytes) parts.push(part)
      if (end === -1) break
      let message
      try {
        if (size <= maxBytes) message = parse(Buffer.concat(parts, size))
      } catch {
        await write(rpcError(null, -32700, 'Parse error'))
      }
      if (writeError) throw writeError
      if (size > maxBytes) await write(rpcError(null, -32600, 'Request too large'))
      else if (message?.method === 'tools/call' && ['dsh_wait', 'dsh_reply'].includes(message?.params?.name) && message.id !== undefined) {
        if (waits.size >= 8) await write(rpcError(message.id, -32000, 'Wait capacity reached'))
        else waitForReply(message)
      } else if (message !== undefined) await write(await rpc(message, call))
      parts = []
      size = 0
      start = end + 1
    }
  }
  await Promise.all(waits)
  if (writeError) throw writeError
}

export async function listenHttp(port, token, call) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('INVALID_PORT')
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw Error('INVALID_HTTP_TOKEN')
  const expected = Buffer.from('Bearer ' + token)
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
    void handle(req, res).catch(() => res.destroy())
  })
  async function handle(req, res) {
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' })
      res.end(JSON.stringify(value))
    }
    const fields = req.headersDistinct
    if (fields.host?.length !== 1 || fields.host[0] !== '127.0.0.1:' + req.socket.localPort
      || fields.origin || fields['sec-fetch-site']) return reply(403, { error: 'FORBIDDEN' })
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (fields.authorization?.length !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reply(401, { error: 'UNAUTHORIZED' })
    }
    if (req.method !== 'POST' || req.url !== '/ds-harness-remote/ai') return reply(404, { error: 'NOT_FOUND' })
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return reply(415, { error: 'NOT_JSON' })
    try {
      const request = await readJson(req)
      reply(200, await dispatch(request, call))
    } catch (err) {
      const error = errorCode(err)
      const status = error === 'REQUEST_TOO_LARGE' ? 413 : error === 'INVALID_JSON' || error === 'INVALID_REQUEST' ? 400 : 502
      reply(status, { error })
    }
  }
  server.listen({ host: '127.0.0.1', port, exclusive: true })
  await once(server, 'listening')
  return server
}

const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
])

// Only explicit CLI options can read files. HTTP and MCP accept inline bytes.
export async function cli(input, args, call) {
  const request = await readJson(input)
  if (args.length) {
    if (!['send', 'sendSubagent'].includes(request?.op) || (request.attachments !== undefined && !Array.isArray(request.attachments))) {
      throw Error('INVALID_REQUEST')
    }
    request.attachments ??= []
    let size = Buffer.byteLength(JSON.stringify(request))
    for (let i = 0; i < args.length; i += 2) {
      const path = args[i + 1]
      if (args[i] !== '--attach' || !path) throw Error('INVALID_ARGUMENTS')
      const file = await open(path, 'r')
      try {
        const stat = await file.stat()
        if (!stat.isFile()) throw Error('INVALID_FILE')
        size += 4 * Math.ceil(stat.size / 3)
        if (size > maxBytes) throw Error('REQUEST_TOO_LARGE')
        const mime = imageTypes.get(extname(path).toLowerCase())
        const bytes = await file.readFile()
        if (bytes.length !== stat.size) throw Error('FILE_CHANGED')
        request.attachments.push({
          type: mime ? 'image' : 'file', name: basename(path),
          mimeType: mime ?? 'application/octet-stream', data: bytes.toString('base64'),
        })
      } finally {
        await file.close()
      }
    }
  }
  return dispatch(request, call)
}

async function main([command = 'call', ...args]) {
  const client = sessionClient(callBridge)
  switch (command) {
    case '--help':
      if (args.length) {
        const name = args[0].replace(/^dsh_/, '')
        if (!Object.hasOwn(operations, name)) throw Error('INVALID_OPERATION')
        console.log(JSON.stringify(operations[name], null, 2))
        return
      }
      console.log('dsh-ai ' + version + '\ndsh-ai call [--attach PATH ...] < request.json\ndsh-ai mcp\ndsh-ai http PORT  (DSH_AI_HTTP_TOKEN = base64url or hex, 32 random bytes)\nOperations: ' + Object.keys(operations).join(', '))
      return
    case 'mcp':
      if (args.length) throw Error('INVALID_ARGUMENTS')
      return mcp(process.stdin, process.stdout, client)
    case 'http':
      if (args.length !== 1 || !/^[1-9]\d{0,4}$/.test(args[0])) throw Error('INVALID_PORT')
      await listenHttp(Number(args[0]), process.env.DSH_AI_HTTP_TOKEN, client)
      return
    case 'call':
      console.log(JSON.stringify(await cli(process.stdin, args, client)))
      return
    default: throw Error('INVALID_ARGUMENTS')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(err => {
    console.error(JSON.stringify({ error: errorCode(err) }))
    process.exitCode = 1
  })
}
