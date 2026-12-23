import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../scripts/zentrola-mcp.mjs', import.meta.url))
const fixedClock = fileURLToPath(new URL('./fixtures/fixed-clock.cjs', import.meta.url))
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const protocolVersion = '2025-06-18'
const emptyClientEnvironment = {
  CODEX_HOME: join(tmpdir(), 'zentrola-mcp-test-no-codex'),
  CLAUDE_CONFIG_DIR: join(tmpdir(), 'zentrola-mcp-test-no-claude'),
  OPENAI_BASE_URL: '',
  OPENAI_API_KEY: '',
  ANTHROPIC_BASE_URL: '',
  ANTHROPIC_AUTH_TOKEN: '',
  ANTHROPIC_API_KEY: '',
  ZENTROLA_BASE_URL: '',
  ZENTROLA_VIRTUAL_KEY: '',
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
}

function close(server) {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}

async function startApi(t, handler) {
  const server = http.createServer(handler)
  await listen(server)
  t.after(() => close(server))
  return server
}

function respondJson(response, body, statusCode = 200) {
  response.statusCode = statusCode
  response.setHeader('Content-Type', 'application/json')
  response.end(JSON.stringify(body))
}

function successBody() {
  return {
    code: 'OK',
    data: {
      tokens: 156000,
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-15T03:20:00Z',
    },
  }
}

function startMcp(t, client, clientEnvironment = {}, now = undefined) {
  const args = now ? ['--require', fixedClock, script] : [script]
  if (client) args.push(`--client=${client}`)
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      ...emptyClientEnvironment,
      ...clientEnvironment,
      ...(now ? { ZENTROLA_TEST_NOW: now } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  const pending = new Map()
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    const entry = pending.get(message.id)
    if (entry) {
      pending.delete(message.id)
      entry.resolve(message)
    }
  })

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP response ${id} timed out${stderr ? `: ${stderr.trim()}` : ''}`))
      }, 5000)
      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timeout)
          resolve(message)
        },
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  return { rpc }
}

async function initialize(rpc, requestedVersion = protocolVersion) {
  return rpc(1, 'initialize', { protocolVersion: requestedVersion })
}

async function callUsage(rpc, argumentsValue = {}) {
  return rpc(3, 'tools/call', { name: 'get_usage', arguments: argumentsValue })
}

async function callQuota(rpc, argumentsValue = {}) {
  return rpc(6, 'tools/call', { name: 'get_quota', arguments: argumentsValue })
}

async function callUpstreamQuota(rpc, argumentsValue = {}) {
  return rpc(7, 'tools/call', { name: 'get_upstream_quota', arguments: argumentsValue })
}

test('quota tools use the active key and preserve unknown upstream state', async (t) => {
  const requests = []
  const api = await startApi(t, (request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization })
    if (request.url === '/api/v1/me/quota?model=gpt-5.6-sol') {
      respondJson(response, { code: 'OK', data: { usedTokens: '100', personalLimit: '200', personalRemaining: '100', effectiveRemaining: '50', periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-11-01T00:00:00Z', model: 'gpt-5.6-sol' } })
    } else if (request.url === '/api/v1/me/upstream-quota') {
      respondJson(response, { code: 'OK', data: [{ providerName: 'OpenAI', subscriptionName: 'Codex A', status: 'UNKNOWN', checkedAt: null, quotas: [] }] })
    } else { respondJson(response, { code: 'NOT_FOUND' }, 404) }
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-test-key' })
  await initialize(rpc)
  const quota = await callQuota(rpc, { model: 'gpt-5.6-sol' })
  assert.equal(quota.result.structuredContent.effectiveRemaining, '50')
  assert.match(quota.result.content[0].text, /Personal remaining: 100/)
  const upstream = await callUpstreamQuota(rpc)
  assert.equal(upstream.result.structuredContent.accounts[0].status, 'UNKNOWN')
  assert.match(upstream.result.content[0].text, /Quota status: UNKNOWN/)
  assert.match(upstream.result.content[0].text, /Last checked: -/)
  assert.deepEqual(requests.map((request) => request.url), ['/api/v1/me/quota?model=gpt-5.6-sol', '/api/v1/me/upstream-quota'])
  assert.ok(requests.every((request) => request.authorization === 'Bearer vk-test-key'))
})

test('upstream quota text includes saved item values and rejects unauthorized keys', async (t) => {
  const api = await startApi(t, (request, response) => {
    if (request.headers.authorization === 'Bearer vk-denied') {
      respondJson(response, { code: 'FORBIDDEN' }, 403)
      return
    }
    if (request.url !== '/api/v1/me/upstream-quota') {
      respondJson(response, { code: 'BAD_REQUEST' }, 400)
      return
    }
    respondJson(response, { code: 'OK', data: [
      { status: 'KNOWN', subscriptionName: 'Primary', providerName: 'Example',
        checkedAt: '2026-10-23T00:00:00Z', quotas: [{ code: 'tokens', name: 'Tokens', status: 'AVAILABLE',
          limitValue: '1000', usedValue: '300', remainingValue: '700', unit: 'tokens' }] },
      { status: 'KNOWN', subscriptionName: 'Codex A', providerName: 'OpenAI', checkedAt: '2026-10-24T01:00:00Z',
        quotas: [{ code: 'secondary', name: null, status: 'AVAILABLE', usedPercent: 1, windowDurationSeconds: 604800,
          resetsAt: '2026-10-30T02:45:00Z', observedAt: '2026-10-24T01:00:00Z' }] },
      { status: 'UNKNOWN', subscriptionName: 'Codex B', providerName: 'OpenAI Codex', checkedAt: null, quotas: [] },
    ] })
  })
  const { port } = api.address()
  const environment = { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-allowed' }
  const { rpc } = startMcp(t, 'codex', environment)
  await initialize(rpc)
  const quota = await callUpstreamQuota(rpc)
  assert.equal(quota.result.structuredContent.accounts.length, 3)
  assert.match(quota.result.content[0].text, /\n- Tokens: AVAILABLE; limit 1000, used 300, remaining 700 tokens/)

  const openai = await callUpstreamQuota(rpc, { provider: ' openai ' })
  assert.deepEqual(openai.result.structuredContent.accounts.map(({ subscriptionName }) => subscriptionName), ['Codex A', 'Codex B'])
  const text = openai.result.content[0].text
  assert.match(text, /Subscription: Codex A \(OpenAI\)/)
  assert.match(text, /\n- 7-day window: AVAILABLE; 99% remaining; resets at 2026-10-30T02:45:00Z \(2026-10-\d{2}T\d{2}:\d{2}:00(?:Z|[+-]\d{2}:\d{2})\)/)
  assert.match(text, /Subscription: Codex B \(OpenAI Codex\)\nQuota status: UNKNOWN/)
  assert.doesNotMatch(text, /Primary/)

  const none = await callUpstreamQuota(rpc, { provider: 'Missing' })
  assert.match(none.result.content[0].text, /No subscription accounts found for provider Missing/)

  const legacy = await callUpstreamQuota(rpc, { model: 'gpt-5.6-sol' })
  assert.equal(legacy.result.isError, true)
  assert.match(legacy.result.content[0].text, /accepts only provider/)

  const denied = startMcp(t, 'codex', { ...environment, ZENTROLA_VIRTUAL_KEY: 'vk-denied' })
  await initialize(denied.rpc)
  const result = await callUpstreamQuota(denied.rpc)
  assert.equal(result.result.isError, true)
  assert.match(result.result.content[0].text, /HTTP 403/)
})

test('upstream quota reports stale snapshots with their refresh error', async (t) => {
  const api = await startApi(t, (request, response) => {
    respondJson(response, { code: 'OK', data: [
      { status: 'STALE', subscriptionName: 'Claude A', providerName: 'Anthropic', checkedAt: '2026-10-22T01:49:03Z',
        refreshError: 'UPSTREAM_AUTH_FAILED', quotas: [{ code: 'seven_day', name: null, status: 'NEAR_LIMIT', usedPercent: 89,
          windowDurationSeconds: 604800, resetsAt: '2026-10-23T17:00:00Z', observedAt: '2026-10-22T01:49:03Z' },
        { code: 'subscription', name: 'Subscription', status: 'NEAR_LIMIT', usedPercent: null, windowDurationSeconds: null,
          resetsAt: '2026-10-23T17:00:00Z', observedAt: '2026-10-22T01:49:03Z' }] },
      { status: 'UNKNOWN', subscriptionName: 'Claude B', providerName: 'Anthropic', checkedAt: null,
        refreshError: 'PROVIDER_MODEL_MAPPING_REQUIRED', quotas: [] },
      { status: 'KNOWN', subscriptionName: 'Codex A', providerName: 'OpenAI', checkedAt: '2026-10-24T02:00:00Z',
        refreshError: null, quotas: [] },
    ] })
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-allowed' })
  await initialize(rpc)
  const quota = await callUpstreamQuota(rpc, { provider: 'anthropic' })
  assert.notEqual(quota.result.isError, true)
  assert.deepEqual(quota.result.structuredContent.accounts.map(({ status }) => status), ['STALE', 'UNKNOWN'])
  const text = quota.result.content[0].text
  assert.match(text, /Quota status: STALE\nLast checked: 2026-10-22T01:49:03Z [^\n]*\nRefresh failed: UPSTREAM_AUTH_FAILED\nSnapshot is older than 5 minutes/)
  assert.match(text, /\n- 7-day window: NEAR_LIMIT; 11% remaining/)
  // The overall subscription status is a list item, never confused with an account header.
  assert.match(text, /\n- Subscription: NEAR_LIMIT; resets at 2026-10-23T17:00:00Z/)
  assert.deepEqual(text.split('\n').filter((line) => line.startsWith('Subscription: ')),
    ['Subscription: Claude A (Anthropic)', 'Subscription: Claude B (Anthropic)'])
  assert.match(text, /Quota status: UNKNOWN\nLast checked: -\nRefresh failed: PROVIDER_MODEL_MAPPING_REQUIRED/)
})

test('member management tools create only ordinary active members and Keys', async (t) => {
  const requests = []
  const api = await startApi(t, async (request, response) => {
    let payload = ''
    for await (const chunk of request) payload += chunk
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body: payload ? JSON.parse(payload) : undefined })
    if (request.headers.authorization === 'Bearer vk-denied') {
      respondJson(response, { code: 'FORBIDDEN' }, 403)
    } else if (request.url.startsWith('/api/v1/me/manage/groups')) {
      respondJson(response, { code: 'OK', data: { items: [{ id: '7', code: 'dev', name: 'Developers', remark: null, status: 'ACTIVE' }], nextCursor: '7', total: 2 } })
    } else if (request.url === '/api/v1/me/manage/members') {
      respondJson(response, { code: 'OK', data: { id: '123', name: 'Alice', status: 'ACTIVE', key: { id: '124', key: 'vk-new', canManageMembers: false } } }, 201)
    } else if (request.url === '/api/v1/me/manage/members/123/keys') {
      respondJson(response, { code: 'OK', data: { id: '125', key: 'vk-another', canManageMembers: false } }, 201)
    } else if (request.url === '/api/v1/me/manage/members/123/status') {
      respondJson(response, { code: 'OK', data: { id: '123', status: JSON.parse(payload).status } })
    } else if (request.url === '/api/v1/me/manage/members/789/keys') {
      respondJson(response, { code: 'OK', data: { id: '126', key: 'vk-odd' } }, 201)
    } else if (request.url === '/api/v1/me/manage/members/790/keys') {
      respondJson(response, { code: 'OK', data: { id: '127' } }, 201)
    } else if (request.url === '/api/v1/me/manage/members/124/status') {
      respondJson(response, { code: 'OK', data: { id: '124', status: 'ACTIVE' } })
    } else if (request.url === '/api/v1/me/manage/members/456/keys') {
      respondJson(response, { code: 'MEMBER_DISABLED' }, 409)
    } else { respondJson(response, { code: 'NOT_FOUND' }, 404) }
  })
  const { port } = api.address()
  const environment = { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-authorized' }
  const { rpc } = startMcp(t, 'codex', environment)
  await initialize(rpc)
  for (const [id, args] of [
    [9, { name: 'Alice', keyName: 'First', groupIds: ['7'], isAdmin: true }],
    [10, { name: 'Alice', keyName: 'First' }],
    [11, { name: 'Alice', keyName: 'First', groupIds: [] }],
    [30, { name: '汉'.repeat(43), keyName: 'First', groupIds: ['7'] }],
    [31, { name: 'Al\u0007ice', keyName: 'First', groupIds: ['7'] }],
    [32, { name: 'Alice', keyName: 'First\uD800', groupIds: ['7'] }],
    [33, { name: 'Alice', keyName: 'First', groupIds: ['7'], remark: 'x'.repeat(2001) }],
  ]) {
    const invalid = await rpc(id, 'tools/call', { name: 'create_member', arguments: args })
    assert.equal(invalid.result.isError, true)
  }
  for (const [id, name, args] of [
    [12, 'set_member_status', { memberId: '123', status: 'DELETED' }],
    [13, 'set_member_status', { memberId: '123' }],
    [14, 'list_groups', { limit: 0 }],
    [15, 'list_groups', { after: 'abc' }],
    [16, 'list_groups', { status: 'DISABLED' }],
  ]) {
    const invalid = await rpc(id, 'tools/call', { name, arguments: args })
    assert.equal(invalid.result.isError, true, `${name} accepted ${JSON.stringify(args)}`)
  }
  assert.equal(requests.length, 0)

  const groups = await rpc(17, 'tools/call', { name: 'list_groups', arguments: { after: '99', limit: 1 } })
  assert.equal(groups.result.isError, undefined)
  assert.match(groups.result.content[0].text, /Developers \(ID 7, code dev\)/)
  assert.match(groups.result.content[0].text, /after=7/)
  const created = await rpc(18, 'tools/call', { name: 'create_member', arguments: { name: 'Alice', keyName: 'First', groupIds: ['7'] } })
  assert.equal(created.result.structuredContent.status, 'ACTIVE')
  assert.match(created.result.content[0].text, /vk-new/)
  const issued = await rpc(19, 'tools/call', { name: 'issue_member_key', arguments: { memberId: '123', name: 'Second' } })
  assert.match(issued.result.content[0].text, /vk-another/)
  const disabled = await rpc(20, 'tools/call', { name: 'set_member_status', arguments: { memberId: '123', status: 'DISABLED' } })
  assert.equal(disabled.result.structuredContent.status, 'DISABLED')
  assert.match(disabled.result.content[0].text, /Disabled ordinary member 123/)
  const enabled = await rpc(21, 'tools/call', { name: 'set_member_status', arguments: { memberId: '123', status: 'ACTIVE' } })
  assert.match(enabled.result.content[0].text, /Enabled ordinary member 123/)
  const rejected = await rpc(22, 'tools/call', { name: 'issue_member_key', arguments: { memberId: '456', name: 'Blocked' } })
  assert.equal(rejected.result.isError, true)
  assert.match(rejected.result.content[0].text, /MEMBER_DISABLED/)

  assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.url}`), [
    'GET /api/v1/me/manage/groups?after=99&limit=1',
    'POST /api/v1/me/manage/members',
    'POST /api/v1/me/manage/members/123/keys',
    'PUT /api/v1/me/manage/members/123/status',
    'PUT /api/v1/me/manage/members/123/status',
    'POST /api/v1/me/manage/members/456/keys',
  ])
  assert.ok(requests.every((entry) => entry.authorization === 'Bearer vk-authorized'))
  assert.deepEqual(requests[1].body, { name: 'Alice', keyName: 'First', groupIds: ['7'] })
  assert.deepEqual(requests[3].body, { status: 'DISABLED' })

  const listed = await rpc(34, 'tools/list')
  assert.deepEqual(toolNamed(listed, 'set_member_status').annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false })
  assert.equal(toolNamed(listed, 'create_member').inputSchema.properties.groupIds.minItems, 1)

  const odd = await rpc(35, 'tools/call', { name: 'issue_member_key', arguments: { memberId: '789', name: 'Odd' } })
  assert.equal(odd.result.isError, undefined)
  assert.match(odd.result.content[0].text, /One-time Virtual Key: vk-odd/)
  assert.match(odd.result.content[0].text, /Warning: .*member management permission.*upstream quota permission/)
  const keyless = await rpc(36, 'tools/call', { name: 'issue_member_key', arguments: { memberId: '790', name: 'Keyless' } })
  assert.equal(keyless.result.isError, true)
  assert.match(keyless.result.content[0].text, /most likely completed; do not retry/)
  const mismatch = await rpc(37, 'tools/call', { name: 'set_member_status', arguments: { memberId: '124', status: 'DISABLED' } })
  assert.equal(mismatch.result.isError, undefined)
  assert.match(mismatch.result.content[0].text, /Warning: .*reported status is ACTIVE/)
  assert.deepEqual(requests.slice(6).map((entry) => `${entry.method} ${entry.url}`), [
    'POST /api/v1/me/manage/members/789/keys',
    'POST /api/v1/me/manage/members/790/keys',
    'PUT /api/v1/me/manage/members/124/status',
  ])

  const denied = startMcp(t, 'codex', { ...environment, ZENTROLA_VIRTUAL_KEY: 'vk-denied' })
  await initialize(denied.rpc)
  for (const [id, name, args] of [
    [23, 'create_member', { name: 'Alice', keyName: 'First', groupIds: ['7'] }],
    [24, 'list_groups', {}],
    [25, 'set_member_status', { memberId: '123', status: 'DISABLED' }],
  ]) {
    const result = await denied.rpc(id, 'tools/call', { name, arguments: args })
    assert.equal(result.result.isError, true)
    assert.match(result.result.content[0].text, /HTTP 403/)
  }
})

function toolNamed(listed, name) {
  const tool = listed.result.tools.find((candidate) => candidate.name === name)
  assert.ok(tool, `missing tool ${name}`)
  return tool
}

async function callProvider(rpc, argumentsValue = { model: 'gpt-5.6-sol' }) {
  return rpc(4, 'tools/call', { name: 'get_provider', arguments: argumentsValue })
}

async function callImage(rpc, argumentsValue = { prompt: 'Draw an otter.' }) {
  return rpc(5, 'tools/call', { name: 'generate_image', arguments: argumentsValue })
}

async function readRequestBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function testEnvironment(t, client, clientEnvironment, expectedKey = 'vk-test-key') {
  const from = '2026-08-31T16:00:00.000Z'
  const to = '2026-09-15T03:20:00.000Z'
  const usageURL = `/api/v1/me/usage?${new URLSearchParams({ from, to })}`
  const requests = []
  const api = await startApi(t, (request, response) => {
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization ?? '',
    })
    assert.equal(request.method, 'GET')
    if (request.url === usageURL) {
      respondJson(response, { code: 'OK', data: { tokens: 156000, from, to } })
      return
    }
    if (request.url === '/api/v1/me/provider?model=gpt-5.6-sol') {
      respondJson(response, { code: 'OK', data: { name: 'Zentrola' }, requestId: 'request-1' })
      return
    }
    respondJson(response, { code: 'NOT_FOUND' }, 404)
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, client, { TZ: 'Asia/Shanghai', ...clientEnvironment(port) }, to)

  const initialized = await initialize(rpc)
  assert.equal(initialized.result.protocolVersion, protocolVersion)
  assert.equal(initialized.result.serverInfo.name, 'zentrola')
  assert.match(initialized.result.instructions, /get_usage/)
  assert.match(initialized.result.instructions, /get_provider/)
  assert.match(initialized.result.instructions, /generate_image/)

  const listed = await rpc(2, 'tools/list')
  assert.deepEqual(listed.result.tools.map(({ name }) => name), [
    'get_usage',
    'get_quota',
    'get_upstream_quota',
    'list_groups',
    'create_member',
    'issue_member_key',
    'set_member_status',
    'get_provider',
    'list_knowledge_bases',
    'list_knowledge_categories',
    'search_knowledge_base',
    'generate_image',
  ])
  assert.deepEqual(listed.result.tools[0].inputSchema, {
    type: 'object',
    properties: {
      from: {
        type: 'string',
        format: 'date-time',
        description:
          'Inclusive range start as a UTC RFC3339 timestamp ending in Z. Must be provided together with to.',
      },
      to: {
        type: 'string',
        format: 'date-time',
        description:
          'Exclusive range end as a UTC RFC3339 timestamp ending in Z. Must be provided together with from.',
      },
    },
    additionalProperties: false,
  })
  assert.deepEqual(listed.result.tools[0].outputSchema, {
    type: 'object',
    properties: {
      tokens: { type: 'integer', minimum: 0 },
      from: { type: 'string' },
      to: { type: 'string' },
      timezone: { type: 'string' },
      fromLocal: { type: 'string' },
      toLocal: { type: 'string' },
    },
    required: ['tokens', 'from', 'to', 'timezone', 'fromLocal', 'toLocal'],
    additionalProperties: false,
  })
  assert.deepEqual(toolNamed(listed, 'get_provider').inputSchema, {
    type: 'object',
    properties: {
      model: {
        type: 'string',
        minLength: 1,
        description: 'Model identifier to resolve, for example gpt-5.6-sol.',
      },
    },
    required: ['model'],
    additionalProperties: false,
  })
  assert.deepEqual(toolNamed(listed, 'get_provider').outputSchema, {
    type: 'object',
    properties: {
      name: { type: 'string' },
    },
    required: ['name'],
    additionalProperties: false,
  })
  assert.deepEqual(toolNamed(listed, 'generate_image').inputSchema, {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        minLength: 1,
        description: 'A complete natural-language description of the image to generate.',
      },
      model: {
        type: 'string',
        minLength: 1,
        default: 'gpt-5.6-sol',
        description: 'Zentrola model identifier. Defaults to gpt-5.6-sol.',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  })

  const called = await callUsage(rpc)
  assert.deepEqual(called.result.structuredContent, {
    tokens: 156000,
    from,
    to,
    timezone: 'Asia/Shanghai',
    fromLocal: '2026-09-01T00:00:00+08:00',
    toLocal: '2026-09-15T11:20:00+08:00',
  })
  assert.match(called.result.content[0].text, /Current-month token usage: 156,000/)
  assert.match(
    called.result.content[0].text,
    /Reporting period start: 2026-09-01T00:00:00\+08:00 \(Asia\/Shanghai\)/,
  )
  const provider = await callProvider(rpc)
  assert.deepEqual(provider.result.structuredContent, { name: 'Zentrola' })
  assert.match(provider.result.content[0].text, /Current service provider: Zentrola/)
  assert.deepEqual(requests, [
    {
      method: 'GET',
      url: usageURL,
      authorization: `Bearer ${expectedKey}`,
    },
    {
      method: 'GET',
      url: '/api/v1/me/provider?model=gpt-5.6-sol',
      authorization: `Bearer ${expectedKey}`,
    },
  ])
}

test('Zentrola tools reuse the existing OpenAI-compatible environment', async (t) => {
  await testEnvironment(t, 'codex', (port) => ({
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  }))
})

test('Zentrola tools reuse the existing Anthropic-compatible environment', async (t) => {
  await testEnvironment(t, 'claude', (port) => ({
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
    ANTHROPIC_API_KEY: 'vk-test-key',
  }))
})

test('Zentrola tools support the dedicated virtual key environment', async (t) => {
  await testEnvironment(t, 'codex', (port) => ({
    ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`,
    ZENTROLA_VIRTUAL_KEY: 'vk-dedicated-key',
  }), 'vk-dedicated-key')
})

test('generate_image streams a multi-megabyte SSE image from Zentrola', async (t) => {
  const png = Buffer.alloc(3 * 1024 * 1024 + 8, 0x5a)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
  const imageBase64 = png.toString('base64')
  const requests = []
  const api = await startApi(t, (request, response) => {
    void readRequestBody(request).then((body) => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        accept: request.headers.accept,
        contentType: request.headers['content-type'],
        body: JSON.parse(body),
      })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(
        `event: response.image_generation_call.partial_image\ndata: ${JSON.stringify({ partial_image_b64: imageBase64 })}\n\n`,
      )
      response.write(
        `event: response.image_generation_call.completed\ndata: ${JSON.stringify({ type: 'response.image_generation_call.completed' })}\n\n`,
      )
      response.end('event: response.completed\ndata: {"type":"response.completed"}\n\n')
    })
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-image-key',
  })
  await initialize(rpc)

  const called = await callImage(rpc, {
    prompt: '生成一张戴宇航员头盔的水獭插画，透明背景，1024×1024',
  })

  assert.equal(called.result.isError, undefined)
  assert.deepEqual(called.result.structuredContent, {
    model: 'gpt-5.6-sol',
    mimeType: 'image/png',
    bytes: png.length,
  })
  assert.match(called.result.content[0].text, /gpt-5\.6-sol/)
  assert.deepEqual(called.result.content[1], {
    type: 'image',
    data: imageBase64,
    mimeType: 'image/png',
  })
  assert.deepEqual(requests, [
    {
      method: 'POST',
      url: '/v1/responses',
      authorization: 'Bearer vk-image-key',
      accept: 'text/event-stream',
      contentType: 'application/json',
      body: {
        model: 'gpt-5.6-sol',
        input: '生成一张戴宇航员头盔的水獭插画，透明背景，1024×1024',
        tools: [{ type: 'image_generation' }],
        store: false,
        stream: true,
      },
    },
  ])
})

test('generate_image uses a completed result and normalizes the Claude base path', async (t) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64')
  let requestedURL = ''
  const api = await startApi(t, (request, response) => {
    requestedURL = request.url ?? ''
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        'event: response.image_generation_call.completed\ndata: {}\n\n' +
          `event: response.completed\ndata: ${JSON.stringify({ response: { output: [{ type: 'image_generation_call', result: png.toString('base64') }] } })}\n\n`,
      )
    })
  })
  const { rpc } = startMcp(t, 'claude', {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}/anthropic`,
    ANTHROPIC_API_KEY: 'vk-claude-image-key',
  })
  await initialize(rpc)

  const called = await callImage(rpc, { prompt: 'Draw a moon.', model: 'custom-image-model' })

  assert.equal(called.result.isError, undefined)
  assert.equal(called.result.structuredContent.model, 'custom-image-model')
  assert.equal(requestedURL, '/v1/responses')
})

test('generate_image validates arguments before contacting Zentrola', async (t) => {
  let requestCount = 0
  const api = await startApi(t, (_request, response) => {
    requestCount += 1
    respondJson(response, {}, 500)
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-image-key',
  })
  await initialize(rpc)

  const cases = [
    [{}, /prompt must be a non-empty string/],
    [{ prompt: '  ' }, /prompt must be a non-empty string/],
    [{ prompt: 'image', model: '' }, /model must be a non-empty string/],
    [{ prompt: 'image', unexpected: true }, /accepts only prompt and model/],
  ]
  for (const [argumentsValue, expectedError] of cases) {
    const called = await callImage(rpc, argumentsValue)
    assert.equal(called.result.isError, true)
    assert.match(called.result.content[0].text, expectedError)
  }
  assert.equal(requestCount, 0)
})

test('generate_image reports Zentrola HTTP and SSE errors without exposing the key', async (t) => {
  const httpErrorApi = await startApi(t, (_request, response) => {
    respondJson(response, { code: 'IMAGE_GENERATION_DENIED' }, 403)
  })
  const { rpc: httpErrorRpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${httpErrorApi.address().port}/v1`,
    OPENAI_API_KEY: 'vk-secret-image-key',
  })
  await initialize(httpErrorRpc)
  const httpError = await callImage(httpErrorRpc)
  assert.equal(httpError.result.isError, true)
  assert.match(httpError.result.content[0].text, /HTTP 403, error code IMAGE_GENERATION_DENIED/)
  assert.doesNotMatch(httpError.result.content[0].text, /vk-secret-image-key/)

  const sseErrorApi = await startApi(t, (request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        'event: response.failed\ndata: {"error":{"message":"generation unavailable for vk-image-key"}}\n\n',
      )
    })
  })
  const { rpc: sseErrorRpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${sseErrorApi.address().port}/v1`,
    OPENAI_API_KEY: 'vk-image-key',
  })
  await initialize(sseErrorRpc)
  const sseError = await callImage(sseErrorRpc)
  assert.equal(sseError.result.isError, true)
  assert.match(sseError.result.content[0].text, /generation unavailable/)
  assert.match(sseError.result.content[0].text, /\[redacted\]/)
  assert.doesNotMatch(sseError.result.content[0].text, /vk-image-key/)
})

test('generate_image rejects non-PNG image data', async (t) => {
  const api = await startApi(t, (request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        `event: response.image_generation_call.completed\ndata: ${JSON.stringify({ result: Buffer.from('not a png').toString('base64') })}\n\n` +
          'event: response.completed\ndata: {}\n\n',
      )
    })
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-image-key',
  })
  await initialize(rpc)
  const called = await callImage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /not a PNG/)
})

test('generate_image rejects an incomplete SSE stream', async (t) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64')
  const api = await startApi(t, (request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        `event: response.image_generation_call.partial_image\ndata: ${JSON.stringify({ partial_image_b64: png.toString('base64') })}\n\n`,
      )
    })
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-image-key',
  })
  await initialize(rpc)
  const called = await callImage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /ended before response\.completed/)
})

test('get_usage defaults to the current calendar month in the device time zone', async (t) => {
  const cases = [
    {
      name: 'mid-month east of UTC',
      timezone: 'Asia/Shanghai',
      now: '2026-12-23T07:30:15.250Z',
      from: '2026-11-30T16:00:00.000Z',
      fromLocal: '2026-12-01T00:00:00+08:00',
    },
    {
      name: 'new local month while UTC is still in the previous month',
      timezone: 'Asia/Shanghai',
      now: '2026-11-30T23:59:59.000Z',
      from: '2026-11-30T16:00:00.000Z',
      fromLocal: '2026-12-01T00:00:00+08:00',
    },
    {
      name: 'last instant of the previous local month',
      timezone: 'Asia/Shanghai',
      now: '2026-11-30T15:59:59.999Z',
      from: '2026-10-31T16:00:00.000Z',
      fromLocal: '2026-11-01T00:00:00+08:00',
    },
    {
      name: 'exact local month boundary keeps a non-empty range',
      timezone: 'Asia/Shanghai',
      now: '2026-11-30T16:00:00.000Z',
      from: '2026-11-30T16:00:00.000Z',
      to: '2026-11-30T16:00:00.001Z',
      fromLocal: '2026-12-01T00:00:00+08:00',
    },
    {
      name: 'January while UTC is still in the previous year',
      timezone: 'Asia/Shanghai',
      now: '2026-12-31T20:00:00.000Z',
      from: '2026-12-31T16:00:00.000Z',
      fromLocal: '2027-01-01T00:00:00+08:00',
    },
    {
      name: 'previous local month west of UTC while UTC is already in the next month',
      timezone: 'America/New_York',
      now: '2027-01-01T03:00:00.000Z',
      from: '2026-12-01T05:00:00.000Z',
      fromLocal: '2026-12-01T00:00:00-05:00',
    },
    {
      name: 'offset at the month start rather than the current offset',
      timezone: 'America/New_York',
      now: '2026-11-15T12:00:00.000Z',
      from: '2026-11-01T04:00:00.000Z',
      fromLocal: '2026-11-01T00:00:00-04:00',
    },
    {
      name: 'UTC device',
      timezone: 'UTC',
      now: '2026-12-23T07:30:00.000Z',
      from: '2026-12-01T00:00:00.000Z',
      fromLocal: '2026-12-01T00:00:00Z',
    },
  ]
  for (const { name, timezone, now, from, to = now, fromLocal } of cases) {
    await t.test(name, async (t) => {
      let query
      const api = await startApi(t, (request, response) => {
        query = Object.fromEntries(new URL(request.url, 'http://127.0.0.1').searchParams)
        respondJson(response, { code: 'OK', data: { tokens: 42000, ...query } })
      })
      const { rpc } = startMcp(t, 'codex', {
        TZ: timezone,
        OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
        OPENAI_API_KEY: 'vk-test-key',
      }, now)
      await initialize(rpc)

      const called = await callUsage(rpc)

      assert.deepEqual(query, { from, to })
      assert.equal(called.result.structuredContent.timezone, timezone)
      // Node.js versions differ in rendering a zero offset as Z or +00:00.
      assert.equal(called.result.structuredContent.fromLocal.replace('+00:00', 'Z'), fromLocal)
      assert.match(called.result.content[0].text, /^Current-month token usage: 42,000/)
    })
  }
})

test('get_usage passes an explicit RFC3339 range to Zentrola', async (t) => {
  const from = '2026-09-01T00:00:00Z'
  const to = '2026-09-15T00:00:00Z'
  let requestedURL
  const api = await startApi(t, (request, response) => {
    requestedURL = new URL(request.url, 'http://127.0.0.1')
    respondJson(response, {
      code: 'OK',
      data: { tokens: 42000, from, to },
    })
  })
  const { rpc } = startMcp(t, 'codex', {
    TZ: 'Asia/Shanghai',
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)

  const called = await callUsage(rpc, { from, to })

  assert.equal(requestedURL.pathname, '/api/v1/me/usage')
  assert.equal(requestedURL.searchParams.get('from'), from)
  assert.equal(requestedURL.searchParams.get('to'), to)
  assert.deepEqual(called.result.structuredContent, {
    tokens: 42000,
    from,
    to,
    timezone: 'Asia/Shanghai',
    fromLocal: '2026-09-01T08:00:00+08:00',
    toLocal: '2026-09-15T08:00:00+08:00',
  })
  assert.match(called.result.content[0].text, /^Token usage: 42,000/m)
})

test('get_usage validates custom ranges before contacting Zentrola', async (t) => {
  let requestCount = 0
  const api = await startApi(t, (_request, response) => {
    requestCount += 1
    respondJson(response, successBody())
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)

  const cases = [
    [{ from: '2026-09-01T00:00:00Z' }, /must be provided together/],
    [{ from: '2026-09-01', to: '2026-09-02' }, /UTC RFC3339 timestamp ending in Z/],
    [
      { from: '2026-09-01T08:00:00+08:00', to: '2026-09-02T08:00:00+08:00' },
      /UTC RFC3339 timestamp ending in Z/,
    ],
    [
      { from: '2026-09-02T00:00:00Z', to: '2026-09-01T00:00:00Z' },
      /to must be later than from/,
    ],
    [
      { from: '2025-01-01T00:00:00Z', to: '2026-09-01T00:00:00Z' },
      /must not exceed 366 days/,
    ],
    [
      { from: '2026-09-01T00:00:00Z', to: '2026-09-02T00:00:00Z', timezone: 'UTC' },
      /accepts only from and to/,
    ],
  ]
  for (const [argumentsValue, expectedError] of cases) {
    const called = await callUsage(rpc, argumentsValue)
    assert.equal(called.result.isError, true)
    assert.match(called.result.content[0].text, expectedError)
  }
  assert.equal(requestCount, 0)
})

test('get_usage dynamically rereads Codex config.toml and auth.json for every call', async (t) => {
  const codexHome = await mkdtemp(join(tmpdir(), 'zusage-codex-'))
  t.after(() => rm(codexHome, { recursive: true, force: true }))

  const requests = []
  const firstApi = await startApi(t, (request, response) => {
    requests.push({ server: 'first', authorization: request.headers.authorization })
    respondJson(response, successBody())
  })
  const secondApi = await startApi(t, (request, response) => {
    requests.push({ server: 'second', authorization: request.headers.authorization })
    respondJson(response, successBody())
  })

  const writeCodexCredentials = async (port, apiKey) => {
    await writeFile(
      join(codexHome, 'config.toml'),
      `model_provider = "custom"\n\n[model_providers.custom]\nrequires_openai_auth = true\nbase_url = "http://127.0.0.1:${port}/v1"\n`,
    )
    await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: apiKey }))
  }

  await writeCodexCredentials(firstApi.address().port, 'vk-first-key')
  const { rpc } = startMcp(t, 'codex', { CODEX_HOME: codexHome })
  await initialize(rpc)
  assert.equal((await callUsage(rpc)).result.isError, undefined)

  await writeCodexCredentials(secondApi.address().port, 'vk-second-key')
  assert.equal((await callUsage(rpc)).result.isError, undefined)
  assert.deepEqual(requests, [
    { server: 'first', authorization: 'Bearer vk-first-key' },
    { server: 'second', authorization: 'Bearer vk-second-key' },
  ])
})

test('get_usage reuses the active Codex provider experimental bearer token', async (t) => {
  const codexHome = await mkdtemp(join(tmpdir(), 'zusage-codex-bearer-'))
  t.after(() => rm(codexHome, { recursive: true, force: true }))

  let authorization = ''
  const api = await startApi(t, (request, response) => {
    authorization = request.headers.authorization ?? ''
    respondJson(response, successBody())
  })
  await writeFile(
    join(codexHome, 'config.toml'),
    `model_provider = "custom"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:${api.address().port}/v1"\nexperimental_bearer_token = "vk-inline-key"\n`,
  )

  const { rpc } = startMcp(t, 'codex', { CODEX_HOME: codexHome })
  await initialize(rpc)
  const called = await callUsage(rpc)

  assert.equal(called.result.isError, undefined)
  assert.equal(authorization, 'Bearer vk-inline-key')
})

test('get_provider passes model and returns data.name from /api/v1/me/provider', async (t) => {
  const requests = []
  const api = await startApi(t, (request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization })
    respondJson(response, {
      code: 'OK',
      data: { name: 'Zentrola China' },
      requestId: 'request-1',
    })
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)

  const called = await callProvider(rpc, { model: 'gpt-5.6-sol' })

  assert.deepEqual(called.result.structuredContent, { name: 'Zentrola China' })
  assert.match(called.result.content[0].text, /Current service provider: Zentrola China/)
  assert.deepEqual(requests, [
    {
      url: '/api/v1/me/provider?model=gpt-5.6-sol',
      authorization: 'Bearer vk-test-key',
    },
  ])
})

test('get_provider reports HTTP status and service error code', async (t) => {
  const api = await startApi(t, (_request, response) => {
    respondJson(response, { code: 'INVALID_ACCESS_KEY', requestId: 'request-1' }, 401)
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)

  const called = await callProvider(rpc)

  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /HTTP 401, error code INVALID_ACCESS_KEY/)
})

test('get_provider rejects invalid provider data', async (t) => {
  const api = await startApi(t, (_request, response) => {
    respondJson(response, { code: 'OK', data: { name: '   ' }, requestId: 'request-1' })
  })
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${api.address().port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)

  const called = await callProvider(rpc)

  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /invalid provider data/)
})

test('get_provider validates model before contacting Zentrola', async (t) => {
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: 'https://unused.invalid/v1',
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)

  const cases = [
    [{}, /model must be a non-empty string/],
    [{ model: '' }, /model must be a non-empty string/],
    [{ model: 123 }, /model must be a non-empty string/],
    [{ model: 'gpt-5.6-sol', unexpected: true }, /accepts only model/],
  ]
  for (const [argumentsValue, expectedError] of cases) {
    const called = await callProvider(rpc, argumentsValue)
    assert.equal(called.result.isError, true)
    assert.match(called.result.content[0].text, expectedError)
  }
})

test('get_usage reads the existing Claude Code settings.json', async (t) => {
  const claudeHome = await mkdtemp(join(tmpdir(), 'zusage-claude-'))
  t.after(() => rm(claudeHome, { recursive: true, force: true }))
  let authorization = ''
  const api = await startApi(t, (request, response) => {
    authorization = request.headers.authorization ?? ''
    respondJson(response, successBody())
  })
  await writeFile(
    join(claudeHome, 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}/anthropic`,
        ANTHROPIC_AUTH_TOKEN: 'vk-claude-key',
      },
    }),
  )
  const { rpc } = startMcp(t, 'claude', {
    CLAUDE_CONFIG_DIR: claudeHome,
  })
  await initialize(rpc)
  assert.equal((await callUsage(rpc)).result.isError, undefined)
  assert.equal(authorization, 'Bearer vk-claude-key')
})

test('initialize reports the supported protocol version instead of echoing an unknown version', async (t) => {
  const { rpc } = startMcp(t)
  const initialized = await initialize(rpc, '2099-01-01')
  assert.equal(initialized.result.protocolVersion, protocolVersion)
})

test('get_usage reports a missing client configuration', async (t) => {
  const { rpc } = startMcp(t, 'codex')
  await initialize(rpc)
  const called = await callUsage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /No complete Zentrola Codex configuration/)
})

test('get_usage rejects an invalid base URL without exposing the key', async (t) => {
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: 'not-a-url',
    OPENAI_API_KEY: 'vk-secret-value',
  })
  await initialize(rpc)
  const called = await callUsage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /Base URL is invalid/)
  assert.doesNotMatch(called.result.content[0].text, /vk-secret-value/)
})

test('get_usage reports HTTP status and service error code', async (t) => {
  const api = await startApi(t, (_request, response) => {
    respondJson(response, { code: 'INVALID_ACCESS_KEY' }, 401)
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)
  const called = await callUsage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /HTTP 401, error code INVALID_ACCESS_KEY/)
})

test('get_usage rejects an unreadable response', async (t) => {
  const api = await startApi(t, (_request, response) => {
    response.setHeader('Content-Type', 'text/plain')
    response.end('not-json')
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)
  const called = await callUsage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /unreadable response \(HTTP 200\)/)
})

test('get_usage rejects invalid usage data', async (t) => {
  const api = await startApi(t, (_request, response) => {
    respondJson(response, {
      code: 'OK',
      data: { tokens: '156000', from: '2026-09-01T00:00:00Z', to: 'invalid' },
    })
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', {
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)
  const called = await callUsage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /invalid usage data/)
})

test('get_usage keeps Codex and Claude Code credentials isolated', async (t) => {
  let openAiCalls = 0
  let anthropicCalls = 0
  const openAiApi = await startApi(t, (_request, response) => {
    openAiCalls += 1
    respondJson(response, successBody())
  })
  const anthropicApi = await startApi(t, (_request, response) => {
    anthropicCalls += 1
    respondJson(response, successBody())
  })
  const sharedEnvironment = {
    OPENAI_BASE_URL: `http://127.0.0.1:${openAiApi.address().port}/v1`,
    OPENAI_API_KEY: 'vk-test-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropicApi.address().port}/anthropic`,
    ANTHROPIC_API_KEY: 'vk-other-key',
  }

  const { rpc: codexRpc } = startMcp(t, 'codex', {
    ...sharedEnvironment,
  })
  await initialize(codexRpc)
  assert.equal((await callUsage(codexRpc)).result.isError, undefined)
  assert.equal(openAiCalls, 1)
  assert.equal(anthropicCalls, 0)

  const { rpc: claudeRpc } = startMcp(t, 'claude', {
    ...sharedEnvironment,
  })
  await initialize(claudeRpc)
  assert.equal((await callUsage(claudeRpc)).result.isError, undefined)
  assert.equal(openAiCalls, 1)
  assert.equal(anthropicCalls, 1)
})

test('get_usage requires an explicit client argument', async (t) => {
  const { rpc } = startMcp(t, undefined, {
    OPENAI_BASE_URL: 'https://example.invalid/v1',
    OPENAI_API_KEY: 'vk-test-key',
  })
  await initialize(rpc)
  const called = await callUsage(rpc)
  assert.equal(called.result.isError, true)
  assert.match(called.result.content[0].text, /must provide exactly one --client/)
})

test('client-specific MCP manifests pass explicit launch arguments', async () => {
  const portablePlugin = JSON.parse(await readFile(join(pluginRoot, 'plugin.json'), 'utf8'))
  const codexCompatibilityPlugin = JSON.parse(
    await readFile(join(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf8'),
  )
  const claudePlugin = JSON.parse(
    await readFile(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'),
  )
  const codexManifest = JSON.parse(await readFile(join(pluginRoot, 'mcp.json'), 'utf8'))
  const claudeManifest = JSON.parse(await readFile(join(pluginRoot, '.mcp.json'), 'utf8'))

  assert.equal(
    portablePlugin.version,
    codexCompatibilityPlugin.version,
    'Codex portable and compatibility manifest versions must stay in sync',
  )
  assert.equal(portablePlugin.name, 'zentrola')
  assert.equal(codexCompatibilityPlugin.name, 'zentrola')
  assert.equal(claudePlugin.name, 'zentrola')
  assert.deepEqual(codexCompatibilityPlugin.mcpServers.zentrola, {
    type: 'stdio',
    command: 'node',
    args: ['./scripts/zentrola-mcp.mjs', '--client=codex'],
    cwd: './',
  })
  assert.equal(
    portablePlugin.$schema,
    'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  )
  assert.deepEqual(codexManifest.mcpServers.zentrola, {
    type: 'stdio',
    command: 'node',
    args: ['./scripts/zentrola-mcp.mjs', '--client=codex'],
    cwd: './',
  })
  assert.deepEqual(claudeManifest.mcpServers.zentrola.args, [
    '${CLAUDE_PLUGIN_ROOT}/scripts/zentrola-mcp.mjs',
    '--client=claude',
  ])
})

async function callTool(rpc, id, name, argumentsValue = {}) {
  return rpc(id, 'tools/call', { name, arguments: argumentsValue })
}

test('knowledge base tools list, browse categories, and search with the active key', async (t) => {
  const requests = []
  const api = await startApi(t, (request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body: raw ? JSON.parse(raw) : undefined })
      if (request.method === 'GET' && request.url === '/api/v1/me/knowledge-bases') {
        respondJson(response, { code: 'OK', data: [
          { id: '9', name: '员工手册', description: '人事制度', status: 'READY' },
          { id: '8', name: '产品资料', description: '', status: 'REINDEXING' },
        ] })
      } else if (request.method === 'GET' && request.url === '/api/v1/me/knowledge-bases/9/categories') {
        respondJson(response, { code: 'OK', data: [
          { id: '3', parentId: null, depth: 1, name: '制度' },
          { id: '4', parentId: '3', depth: 2, name: '考勤' },
        ] })
      } else if (request.method === 'POST' && request.url === '/api/v1/me/knowledge-bases/9/search') {
        respondJson(response, { code: 'OK', data: {
          mode: 'KEYWORD_ONLY', reindexing: true, progress: { done: 3, total: 4 }, rerankApplied: false,
          results: [{
            chunkId: '70', sourceType: 'FILE', sourceId: '5', title: '考勤制度', fileName: 'attendance.pdf',
            categoryId: '4', categoryPath: ['制度', '考勤'], headingPath: '请假 > 年假', pageStart: 2, pageEnd: 3,
            content: '年假 5 天', score: 0.0325,
          }],
        } })
      } else {
        respondJson(response, { code: 'NOT_FOUND' }, 404)
      }
    })
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'claude', { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-kb-key' })
  await initialize(rpc)

  const bases = await callTool(rpc, 31, 'list_knowledge_bases')
  assert.equal(bases.result.structuredContent.knowledgeBases.length, 2)
  assert.match(bases.result.content[0].text, /员工手册 \(ID 9\): 人事制度/)
  assert.match(bases.result.content[0].text, /产品资料 \(ID 8, reprocessing: results may be incomplete\)/)

  const categories = await callTool(rpc, 32, 'list_knowledge_categories', { knowledgeBaseId: '9' })
  assert.equal(categories.result.content[0].text, '- 制度 (ID 3)\n  - 考勤 (ID 4)')

  const search = await callTool(rpc, 33, 'search_knowledge_base', { knowledgeBaseId: '9', query: '  年假有几天  ', categoryId: '3', topK: 3 })
  const text = search.result.content[0].text
  assert.match(text, /only keyword search was used/)
  assert.match(text, /being reprocessed \(3\/4 processed\)/)
  assert.match(text, /\[1\] 考勤制度 \(file attendance\.pdf, source ID 5, score 0\.0325\)/)
  assert.match(text, /Location: 制度 \/ 考勤 > 请假 > 年假 > pages 2-3/)
  assert.match(text, /年假 5 天/)
  assert.equal(search.result.structuredContent.results[0].chunkId, '70')

  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [
    'GET /api/v1/me/knowledge-bases',
    'GET /api/v1/me/knowledge-bases/9/categories',
    'POST /api/v1/me/knowledge-bases/9/search',
  ])
  assert.deepEqual(requests[2].body, { query: '年假有几天', categoryId: '3', topK: 3 })
  assert.ok(requests.every((request) => request.authorization === 'Bearer vk-kb-key'))
})

test('knowledge base tools validate arguments before contacting Zentrola', async (t) => {
  let requests = 0
  const api = await startApi(t, (_request, response) => {
    requests++
    respondJson(response, { code: 'OK', data: [] })
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-kb-key' })
  await initialize(rpc)
  const invalid = [
    ['list_knowledge_bases', { limit: 5 }],
    ['list_knowledge_categories', {}],
    ['list_knowledge_categories', { knowledgeBaseId: '0' }],
    ['search_knowledge_base', { knowledgeBaseId: '9' }],
    ['search_knowledge_base', { knowledgeBaseId: '9', query: '   ' }],
    ['search_knowledge_base', { knowledgeBaseId: '9', query: '字'.repeat(667) }],
    ['search_knowledge_base', { knowledgeBaseId: '9', query: 'a\u0000b' }],
    ['search_knowledge_base', { knowledgeBaseId: '9', query: 'x', topK: 21 }],
    ['search_knowledge_base', { knowledgeBaseId: '9', query: 'x', categoryId: 'abc' }],
    ['search_knowledge_base', { knowledgeBaseId: 9, query: 'x' }],
    ['search_knowledge_base', { knowledgeBaseId: '9', query: 'x', model: 'gpt' }],
  ]
  for (const [index, [name, argumentsValue]] of invalid.entries()) {
    const result = await callTool(rpc, 40 + index, name, argumentsValue)
    assert.equal(result.result.isError, true, `${name} ${JSON.stringify(argumentsValue)}`)
  }
  assert.equal(requests, 0)
})

test('knowledge base tools explain missing access and exhausted quota without exposing the key', async (t) => {
  const api = await startApi(t, (request, response) => {
    request.resume()
    request.on('end', () => {
      if (request.url.endsWith('/categories')) respondJson(response, { code: 'NOT_FOUND', message: 'Object not found.' }, 404)
      else respondJson(response, { code: 'BUDGET_EXCEEDED', message: 'quota' }, 429)
    })
  })
  const { port } = api.address()
  const { rpc } = startMcp(t, 'codex', { ZENTROLA_BASE_URL: `http://127.0.0.1:${port}/v1`, ZENTROLA_VIRTUAL_KEY: 'vk-secret-kb' })
  await initialize(rpc)
  const missing = await callTool(rpc, 61, 'list_knowledge_categories', { knowledgeBaseId: '10' })
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.content[0].text, /HTTP 404, error code NOT_FOUND\).*no access/)
  const exhausted = await callTool(rpc, 62, 'search_knowledge_base', { knowledgeBaseId: '9', query: '年假' })
  assert.match(exhausted.result.content[0].text, /HTTP 429, error code BUDGET_EXCEEDED\).*quota/)
  assert.doesNotMatch(missing.result.content[0].text + exhausted.result.content[0].text, /vk-secret-kb/)
})
