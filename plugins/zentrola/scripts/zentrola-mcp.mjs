#!/usr/bin/env node

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const protocolVersion = '2025-06-18'
const serverInfo = { name: 'zentrola', version: '0.5.0' }
const usageTool = {
  name: 'get_usage',
  title: 'Get Zentrola usage',
  description:
    'Query token usage for the user associated with the active Zentrola Access Key. Omit both inputs for the current calendar month in the device time zone through now, or provide both UTC RFC3339 timestamps ending in Z for a custom half-open range [from, to). get_quota counts by UTC calendar month, so its current-month usage can differ slightly.',
  inputSchema: {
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
  },
  outputSchema: {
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
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const quotaTool = {
  name: 'get_quota',
  title: 'Get my Zentrola token quota',
  description: 'Get current UTC-month token usage and personal quota. Optionally provide a model to calculate the minimum remaining quota across the user and applicable groups.',
  inputSchema: {
    type: 'object',
    properties: { model: { type: 'string', minLength: 1, description: 'Optional model identifier.' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const upstreamQuotaTool = {
  name: 'get_upstream_quota',
  title: 'Get provider subscription quotas',
  description: 'Get the quota of every provider subscription account this Access Key can be routed to, one entry per account. Snapshots younger than 5 minutes are returned as is; older accounts are refreshed from the upstream on demand, and a failed refresh returns the previous snapshot as STALE. Optionally filter by provider name, for example OpenAI. Requires per-key authorization.',
  inputSchema: {
    type: 'object',
    properties: { provider: { type: 'string', minLength: 1, description: 'Optional provider name filter, matched case-insensitively as a substring, for example OpenAI.' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const listGroupsTool = {
  name: 'list_groups',
  title: 'List Zentrola groups for new members',
  description: 'List active Zentrola groups that can be assigned when creating a member, newest first. Pass nextCursor as after to read the next page. Requires per-Key member management authorization.',
  inputSchema: {
    type: 'object',
    properties: {
      after: { type: 'string', pattern: '^[1-9][0-9]*$', description: 'nextCursor from the previous page.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size; defaults to 50.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const createMemberTool = {
  name: 'create_member',
  title: 'Create an ordinary Zentrola member and active Key',
  description: 'Create an ordinary member in at least one active group with an active first Virtual Key. Get group IDs from list_groups. Requires per-Key member management authorization. The new Key has no management or upstream quota permission and is returned only once.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 128, description: 'Member name; at most 128 UTF-8 bytes (about 42 CJK characters), no control characters.' },
      remark: { type: 'string', maxLength: 2000, description: 'At most 2000 UTF-8 bytes, no control characters.' },
      groupIds: { type: 'array', items: { type: 'string', pattern: '^[1-9][0-9]*$' }, minItems: 1, uniqueItems: true },
      keyName: { type: 'string', minLength: 1, maxLength: 128, description: 'At most 128 UTF-8 bytes, no control characters.' },
    },
    required: ['name', 'groupIds', 'keyName'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

const issueMemberKeyTool = {
  name: 'issue_member_key',
  title: 'Issue an ordinary Zentrola member Key',
  description: 'Issue an active ordinary Virtual Key for an existing ordinary member. Does not change member status: a disabled member is rejected with MEMBER_DISABLED and must be enabled with set_member_status first. Cannot target the caller or members holding management permission. Requires per-Key member management authorization. The new Key is returned only once.',
  inputSchema: {
    type: 'object',
    properties: {
      memberId: { type: 'string', pattern: '^[1-9][0-9]*$' },
      name: { type: 'string', minLength: 1, maxLength: 128, description: 'Key name; at most 128 UTF-8 bytes, no control characters.' },
    },
    required: ['memberId', 'name'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

const setMemberStatusTool = {
  name: 'set_member_status',
  title: 'Enable or disable an ordinary Zentrola member',
  description: 'Enable or disable an existing ordinary member. Disabling immediately blocks all of that member’s Keys without revoking them; enabling restores them and requires at least one valid Key. Cannot target the caller or members holding management permission. Requires per-Key member management authorization.',
  inputSchema: {
    type: 'object',
    properties: {
      memberId: { type: 'string', pattern: '^[1-9][0-9]*$' },
      status: { type: 'string', enum: ['ACTIVE', 'DISABLED'] },
    },
    required: ['memberId', 'status'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
}

const providerTool = {
  name: 'get_provider',
  title: 'Get Zentrola provider',
  description:
    'Query the current service provider name for a model using the active Zentrola Access Key.',
  inputSchema: {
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
  },
  outputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const imageGenerationTool = {
  name: 'generate_image',
  title: 'Generate an image with Zentrola',
  description:
    'Generate a PNG image through Zentrola. The prompt should fully describe the desired image, including style, composition, dimensions, and background requirements.',
  inputSchema: {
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
  },
  outputSchema: {
    type: 'object',
    properties: {
      model: { type: 'string' },
      mimeType: { type: 'string', const: 'image/png' },
      bytes: { type: 'integer', minimum: 1 },
    },
    required: ['model', 'mimeType', 'bytes'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}

const knowledgeBaseIdProperty = {
  type: 'string',
  pattern: '^[1-9][0-9]*$',
  description: 'Knowledge base ID returned by list_knowledge_bases.',
}

const listKnowledgeBasesTool = {
  name: 'list_knowledge_bases',
  title: 'List searchable Zentrola knowledge bases',
  description:
    'List the knowledge bases this Access Key can search, newest first, with ID, name, description, and status. Access comes from the knowledge bases granted to the enabled groups of the Key owner (member or application).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const listKnowledgeCategoriesTool = {
  name: 'list_knowledge_categories',
  title: 'List categories of a Zentrola knowledge base',
  description:
    'List the categories (up to 3 levels) of a searchable knowledge base. Use a returned category ID to restrict search_knowledge_base to that category and all its subcategories.',
  inputSchema: {
    type: 'object',
    properties: { knowledgeBaseId: knowledgeBaseIdProperty },
    required: ['knowledgeBaseId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const searchKnowledgeBaseTool = {
  name: 'search_knowledge_base',
  title: 'Search a Zentrola knowledge base',
  description:
    'Search a knowledge base with hybrid vector and keyword retrieval and return the most relevant chunks with their source title, heading path, category path, and PDF page range. Embedding and rerank tokens count toward the caller\'s monthly quota.',
  inputSchema: {
    type: 'object',
    properties: {
      knowledgeBaseId: knowledgeBaseIdProperty,
      query: {
        type: 'string',
        minLength: 1,
        description: 'The question or keywords to search for; at most 2000 UTF-8 bytes.',
      },
      categoryId: {
        type: 'string',
        pattern: '^[1-9][0-9]*$',
        description: 'Optional category ID from list_knowledge_categories; searches that category and its subcategories.',
      },
      topK: { type: 'integer', minimum: 1, maximum: 20, description: 'Number of chunks to return; defaults to 5.' },
    },
    required: ['knowledgeBaseId', 'query'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

const tools = [usageTool, quotaTool, upstreamQuotaTool, listGroupsTool, createMemberTool, issueMemberKeyTool, setMemberStatusTool, providerTool, listKnowledgeBasesTool, listKnowledgeCategoriesTool, searchKnowledgeBaseTool, imageGenerationTool]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function readText(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function readJSON(filePath) {
  const text = await readText(filePath)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Unable to parse client configuration at ${filePath}.`)
  }
}

function stripTomlComment(value) {
  let quote = ''
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote === '"' && character === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (character === quote) quote = ''
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '#') return value.slice(0, index).trim()
  }
  return value.trim()
}

function parseTomlValue(value) {
  const raw = stripTomlComment(value)
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1)
  if (raw === 'true') return true
  if (raw === 'false') return false
  return raw
}

function parseCodexProvider(config) {
  let section = ''
  let activeProvider
  const providers = new Map()
  for (const line of config.split(/\r?\n/)) {
    const sectionMatch = line.match(/^\s*\[\s*model_providers\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*\]\s*(?:#.*)?$/)
    if (sectionMatch) {
      section = `model_providers.${sectionMatch[1] ?? sectionMatch[2] ?? sectionMatch[3]}`
      continue
    }
    if (/^\s*\[/.test(line)) {
      section = ''
      continue
    }
    const assignment = line.match(/^\s*([\w-]+)\s*=\s*(.+)$/)
    if (!assignment) continue
    const [, key, rawValue] = assignment
    const value = parseTomlValue(rawValue)
    if (!section && key === 'model_provider' && typeof value === 'string') {
      activeProvider = value
      continue
    }
    if (!section.startsWith('model_providers.')) continue
    const providerName = section.slice('model_providers.'.length)
    const provider = providers.get(providerName) ?? {}
    provider[key] = value
    providers.set(providerName, provider)
  }
  return activeProvider ? providers.get(activeProvider) : undefined
}

function completePair(baseURL, apiKey, suffix, source) {
  if (typeof baseURL !== 'string' || typeof apiKey !== 'string') return undefined
  if (!baseURL.trim() || !apiKey.trim()) return undefined
  return { baseURL: baseURL.trim(), apiKey: apiKey.trim(), suffix, source }
}

function firstNonBlank(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())
}

async function pairFromCodex() {
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const config = await readText(join(codexHome, 'config.toml'))
  if (!config) return undefined
  const provider = parseCodexProvider(config)
  if (!provider || typeof provider.base_url !== 'string') return undefined

  if (typeof provider.env_key === 'string') {
    const pair = completePair(
      provider.base_url,
      process.env[provider.env_key],
      '/v1',
      'Codex provider environment',
    )
    if (pair) return pair
  }

  if (typeof provider.experimental_bearer_token === 'string') {
    const pair = completePair(
      provider.base_url,
      provider.experimental_bearer_token,
      '/v1',
      'Codex config.toml experimental bearer token',
    )
    if (pair) return pair
  }

  if (provider.requires_openai_auth === true) {
    const auth = await readJSON(join(codexHome, 'auth.json'))
    const pair = completePair(
      provider.base_url,
      auth?.OPENAI_API_KEY,
      '/v1',
      'Codex config.toml and auth.json',
    )
    if (pair) return pair
  }
  return undefined
}

function pairFromOpenAIEnvironment() {
  return completePair(
    process.env.OPENAI_BASE_URL,
    process.env.OPENAI_API_KEY,
    '/v1',
    'OpenAI environment',
  )
}

function pairFromZentrolaEnvironment() {
  const apiKey = process.env.ZENTROLA_VIRTUAL_KEY
  if (typeof apiKey !== 'string' || !apiKey.trim()) return undefined
  return completePair(
    process.env.ZENTROLA_BASE_URL?.trim() || 'http://127.0.0.1:9527/v1',
    apiKey,
    '/v1',
    'Zentrola environment',
  )
}

async function pairFromClaude() {
  const environmentPair = completePair(
    process.env.ANTHROPIC_BASE_URL,
    firstNonBlank(process.env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_API_KEY),
    '/anthropic',
    'Claude Code environment',
  )
  if (environmentPair) return environmentPair

  const claudeHome = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude')
  const settings = await readJSON(join(claudeHome, 'settings.json'))
  const configuredEnvironment = settings?.env && typeof settings.env === 'object' ? settings.env : {}
  return completePair(
    configuredEnvironment.ANTHROPIC_BASE_URL,
    firstNonBlank(
      configuredEnvironment.ANTHROPIC_AUTH_TOKEN,
      configuredEnvironment.ANTHROPIC_API_KEY,
    ),
    '/anthropic',
    'Claude Code settings.json',
  )
}

function clientFromArguments() {
  const clientArguments = process.argv
    .slice(2)
    .filter((argument) => argument.startsWith('--client='))
  if (clientArguments.length !== 1) {
    throw new Error(
      'The MCP launcher must provide exactly one --client=codex or --client=claude argument.',
    )
  }
  const client = clientArguments[0].slice('--client='.length)
  if (client === 'codex' || client === 'claude') return client
  throw new Error(
    'The MCP launcher provided an invalid client. Expected --client=codex or --client=claude.',
  )
}

async function pairFromCurrentClient() {
  // Resolve credentials afresh for every tool call so rotations are picked up without plugin changes.
  const client = clientFromArguments()
  const directPair = pairFromZentrolaEnvironment()
  if (directPair) return directPair
  const pair =
    client === 'codex'
      ? (await pairFromCodex()) ?? pairFromOpenAIEnvironment()
      : await pairFromClaude()
  if (pair) return pair
  throw new Error(
    `No complete Zentrola ${client === 'codex' ? 'Codex' : 'Claude Code'} configuration was detected. Update the active client gateway credentials, then retry.`,
  )
}

function parseUsageTimestamp(value, field) {
  if (typeof value !== 'string') {
    throw new Error(`get_usage ${field} must be an RFC3339 timestamp string.`)
  }
  const timestamp = value.trim()
  const match = timestamp.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/,
  )
  if (!match) {
    throw new Error(`get_usage ${field} must be a UTC RFC3339 timestamp ending in Z.`)
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText)
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new Error(`get_usage ${field} is not a valid RFC3339 timestamp.`)
  }
  const epochMilliseconds = Date.parse(timestamp)
  if (!Number.isFinite(epochMilliseconds)) {
    throw new Error(`get_usage ${field} is not a valid RFC3339 timestamp.`)
  }
  return { timestamp, epochMilliseconds }
}

function formatDeviceTimestamp(value, timeZone) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw new Error('Zentrola returned invalid usage data.')
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  })
  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter(({ type }) => type !== 'literal')
      .map(({ type, value: partValue }) => [type, partValue]),
  )
  const offsetMatch = parts.timeZoneName?.match(/^(?:GMT|UTC)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/)
  if (!offsetMatch) {
    throw new Error('Unable to format the Zentrola reporting period in the device time zone.')
  }
  const offset = offsetMatch[1]
    ? `${offsetMatch[1]}${offsetMatch[2].padStart(2, '0')}:${offsetMatch[3] ?? '00'}`
    : 'Z'
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`
}

function normalizeUsageRange(argumentsValue) {
  if (
    argumentsValue === null ||
    typeof argumentsValue !== 'object' ||
    Array.isArray(argumentsValue)
  ) {
    throw new Error('get_usage arguments must be an object.')
  }
  const unknown = Object.keys(argumentsValue).filter((key) => key !== 'from' && key !== 'to')
  if (unknown.length > 0) {
    throw new Error('get_usage accepts only from and to.')
  }
  const hasFrom = Object.hasOwn(argumentsValue, 'from')
  const hasTo = Object.hasOwn(argumentsValue, 'to')
  if (!hasFrom && !hasTo) return undefined
  if (!hasFrom || !hasTo) {
    throw new Error('get_usage from and to must be provided together.')
  }
  const from = parseUsageTimestamp(argumentsValue.from, 'from')
  const to = parseUsageTimestamp(argumentsValue.to, 'to')
  if (to.epochMilliseconds <= from.epochMilliseconds) {
    throw new Error('get_usage to must be later than from.')
  }
  if (to.epochMilliseconds - from.epochMilliseconds > 366 * 24 * 60 * 60 * 1000) {
    throw new Error('get_usage range must not exceed 366 days.')
  }
  return { from: from.timestamp, to: to.timestamp }
}

function currentLocalMonthRange() {
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  // The service rejects empty ranges, which would otherwise occur exactly at the month boundary.
  const end = new Date(Math.max(now.getTime(), monthStart.getTime() + 1))
  return { from: monthStart.toISOString(), to: end.toISOString() }
}

function meEndpoint(baseURL, suffix, resource) {
  let url
  try {
    url = new URL(baseURL)
  } catch {
    throw new Error('The Zentrola Base URL is invalid.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('The Zentrola Base URL must be an HTTP(S) URL without embedded credentials.')
  }
  url.search = ''
  url.hash = ''
  let path = url.pathname.replace(/\/+$/, '')
  if (path.toLowerCase().endsWith(suffix)) {
    path = path.slice(0, -suffix.length)
  }
  url.pathname = `${path}/api/v1/me/${resource}`.replace(/\/{2,}/g, '/')
  return url
}

function usageEndpoint(baseURL, suffix, range) {
  const url = meEndpoint(baseURL, suffix, 'usage')
  url.searchParams.set('from', range.from)
  url.searchParams.set('to', range.to)
  return url
}

function responsesEndpoint(baseURL, suffix) {
  let url
  try {
    url = new URL(baseURL)
  } catch {
    throw new Error('The Zentrola Base URL is invalid.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('The Zentrola Base URL must be an HTTP(S) URL without embedded credentials.')
  }
  url.search = ''
  url.hash = ''
  let path = url.pathname.replace(/\/+$/, '')
  if (path.toLowerCase().endsWith(suffix)) {
    path = path.slice(0, -suffix.length)
  }
  url.pathname = `${path}/v1/responses`.replace(/\/{2,}/g, '/')
  return url
}

function normalizeImageArguments(argumentsValue) {
  if (
    argumentsValue === null ||
    typeof argumentsValue !== 'object' ||
    Array.isArray(argumentsValue)
  ) {
    throw new Error('generate_image arguments must be an object.')
  }
  const unknown = Object.keys(argumentsValue).filter(
    (key) => key !== 'prompt' && key !== 'model',
  )
  if (unknown.length > 0) {
    throw new Error('generate_image accepts only prompt and model.')
  }
  if (typeof argumentsValue.prompt !== 'string' || !argumentsValue.prompt.trim()) {
    throw new Error('generate_image prompt must be a non-empty string.')
  }
  if (
    Object.hasOwn(argumentsValue, 'model') &&
    (typeof argumentsValue.model !== 'string' || !argumentsValue.model.trim())
  ) {
    throw new Error('generate_image model must be a non-empty string when provided.')
  }
  return {
    prompt: argumentsValue.prompt.trim(),
    model: argumentsValue.model?.trim() || 'gpt-5.6-sol',
  }
}

function updateImageData(value, state) {
  if (!value || typeof value !== 'object') return
  if (typeof value.partial_image_b64 === 'string' && value.partial_image_b64) {
    state.imageBase64 = value.partial_image_b64
  }
  if (typeof value.result === 'string' && value.result) {
    state.imageBase64 = value.result
  }
  for (const key of ['item', 'response', 'output', 'content']) {
    const nested = value[key]
    if (Array.isArray(nested)) {
      for (const entry of nested) updateImageData(entry, state)
    } else {
      updateImageData(nested, state)
    }
  }
}

function imageDataFromEvent(eventName, eventData, state) {
  if (
    eventName.startsWith('response.image_generation_call.') ||
    eventName === 'response.output_item.done' ||
    eventName === 'response.completed'
  ) {
    updateImageData(eventData, state)
  }
  if (eventName === 'response.failed' || eventName === 'error') {
    const message =
      eventData?.error?.message ?? eventData?.response?.error?.message ?? eventData?.message
    throw new Error(
      typeof message === 'string' && message.trim()
        ? `Zentrola image generation failed: ${message.trim()}`
        : 'Zentrola image generation failed.',
    )
  }
  if (eventName === 'response.completed') {
    state.responseCompleted = true
    return true
  }
  return false
}

function processSseBlock(block, state) {
  let eventName = ''
  const dataLines = []
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const separator = line.indexOf(':')
    const field = separator < 0 ? line : line.slice(0, separator)
    let value = separator < 0 ? '' : line.slice(separator + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value
    if (field === 'data') dataLines.push(value)
  }
  if (dataLines.length === 0) return false
  const dataText = dataLines.join('\n')
  if (dataText === '[DONE]') {
    state.responseCompleted = true
    return true
  }
  let eventData
  try {
    eventData = JSON.parse(dataText)
  } catch {
    throw new Error('Zentrola returned an unreadable SSE event.')
  }
  return imageDataFromEvent(eventName || eventData?.type || '', eventData, state)
}

async function readImageSse(response) {
  if (!response.body) throw new Error('Zentrola returned an empty SSE response.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const state = { imageBase64: '', responseCompleted: false }
  let buffer = ''
  let completed = false

  try {
    while (!completed) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match) break
        const block = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        if (block && processSseBlock(block, state)) {
          completed = true
          break
        }
      }
    }
    buffer += decoder.decode()
    if (!completed && buffer.trim()) processSseBlock(buffer, state)
  } finally {
    await reader.cancel().catch(() => {})
  }

  if (!state.responseCompleted) {
    throw new Error('The Zentrola SSE stream ended before response.completed.')
  }
  if (!state.imageBase64) {
    throw new Error('Zentrola completed the response without returning image data.')
  }
  return state.imageBase64
}

function decodePng(imageBase64) {
  const withoutDataUrl = imageBase64.replace(/^data:image\/png;base64,/i, '')
  const normalized = withoutDataUrl.replace(/\s/g, '')
  if (
    !normalized ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) ||
    normalized.length % 4 === 1
  ) {
    throw new Error('Zentrola returned invalid base64 image data.')
  }
  const image = Buffer.from(normalized, 'base64')
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (image.length <= pngSignature.length || !image.subarray(0, 8).equals(pngSignature)) {
    throw new Error('Zentrola returned image data that is not a PNG.')
  }
  return image
}

function redactSecret(value, secret) {
  if (typeof value !== 'string' || typeof secret !== 'string' || !secret) return value
  return value.split(secret).join('[redacted]')
}

async function getUsage(argumentsValue) {
  const customRange = normalizeUsageRange(argumentsValue)
  const range = customRange ?? currentLocalMonthRange()
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = usageEndpoint(baseURL, suffix, range)
  let response
  try {
    response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error('The connection to Zentrola timed out.')
    }
    throw new Error('Unable to connect to the Zentrola service.')
  }

  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`Zentrola returned an unreadable response (HTTP ${response.status}).`)
  }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? `, error code ${body.code}` : ''
    throw new Error(`The Zentrola query failed (HTTP ${response.status}${code}).`)
  }
  const data = body?.data
  if (
    !Number.isSafeInteger(data?.tokens) ||
    data.tokens < 0 ||
    typeof data?.from !== 'string' ||
    typeof data?.to !== 'string'
  ) {
    throw new Error('Zentrola returned invalid usage data.')
  }

  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const fromLocal = formatDeviceTimestamp(data.from, timezone)
  const toLocal = formatDeviceTimestamp(data.to, timezone)

  const text = [
    `${customRange ? 'Token usage' : 'Current-month token usage'}: ${data.tokens.toLocaleString('en-US')}`,
    `Reporting period start: ${fromLocal} (${timezone})`,
    `Reporting cutoff: ${toLocal} (${timezone})`,
  ].join('\n')
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      tokens: data.tokens,
      from: data.from,
      to: data.to,
      timezone,
      fromLocal,
      toLocal,
    },
  }
}

function quotaModel(argumentsValue, required, toolName) {
  if (argumentsValue === null || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    throw new Error(`${toolName} arguments must be an object.`)
  }
  if (Object.keys(argumentsValue).some((key) => key !== 'model')) {
    throw new Error(`${toolName} accepts only model.`)
  }
  if (argumentsValue.model === undefined && !required) return undefined
  if (typeof argumentsValue.model !== 'string' || !argumentsValue.model.trim()) {
    throw new Error(`${toolName} model must be a non-empty string.`)
  }
  return argumentsValue.model.trim()
}

async function queryQuota(resource, model) {
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = meEndpoint(baseURL, suffix, resource)
  if (model) endpoint.searchParams.set('model', model)
  let response
  try {
    response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error('The connection to Zentrola timed out.')
    throw new Error('Unable to connect to the Zentrola service.')
  }
  let body
  try { body = await response.json() }
  catch { throw new Error(`Zentrola returned an unreadable response (HTTP ${response.status}).`) }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? `, error code ${body.code}` : ''
    throw new Error(`The Zentrola query failed (HTTP ${response.status}${code}).`)
  }
  if (!body?.data || typeof body.data !== 'object') {
    throw new Error('Zentrola returned invalid quota data.')
  }
  return body.data
}

async function getQuota(argumentsValue) {
  const model = quotaModel(argumentsValue, false, 'get_quota')
  const data = await queryQuota('quota', model)
  if (typeof data.usedTokens !== 'string' || typeof data.periodStart !== 'string' || typeof data.periodEnd !== 'string') {
    throw new Error('Zentrola returned invalid quota data.')
  }
  const lines = [`Current-month token usage: ${data.usedTokens}`, `Period: ${data.periodStart} to ${data.periodEnd}`]
  lines.push(`Personal quota: ${data.personalLimit ?? 'unlimited'}`)
  lines.push(`Personal remaining: ${data.personalRemaining ?? 'unlimited'}`)
  if (model) lines.push(`Remaining for ${model}: ${data.effectiveRemaining ?? 'unlimited'}`)
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: data }
}

function upstreamQuotaProvider(argumentsValue) {
  if (argumentsValue === null || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    throw new Error('get_upstream_quota arguments must be an object.')
  }
  if (Object.keys(argumentsValue).some((key) => key !== 'provider')) {
    throw new Error('get_upstream_quota accepts only provider.')
  }
  if (argumentsValue.provider === undefined) return undefined
  if (typeof argumentsValue.provider !== 'string' || !argumentsValue.provider.trim()) {
    throw new Error('get_upstream_quota provider must be a non-empty string.')
  }
  return argumentsValue.provider.trim()
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function validUpstreamAccount(account) {
  return account !== null && typeof account === 'object' &&
    typeof account.providerName === 'string' && typeof account.subscriptionName === 'string' &&
    ['KNOWN', 'STALE', 'UNKNOWN'].includes(account.status) && Array.isArray(account.quotas) &&
    (account.checkedAt === null || validTimestamp(account.checkedAt)) &&
    (account.refreshError == null || typeof account.refreshError === 'string') &&
    account.quotas.every((item) => item !== null && typeof item === 'object' && typeof item.code === 'string' &&
      (item.usedPercent == null || Number.isFinite(item.usedPercent)) &&
      (item.windowDurationSeconds == null || Number.isSafeInteger(item.windowDurationSeconds)) &&
      (item.resetsAt == null || validTimestamp(item.resetsAt)))
}

function formatWindow(seconds) {
  if (seconds % 86400 === 0) return `${seconds / 86400}-day window`
  if (seconds % 3600 === 0) return `${seconds / 3600}-hour window`
  return `${Math.round(seconds / 60)}-minute window`
}

function formatUpstreamItem(item, timezone) {
  const label = item.name ?? (item.windowDurationSeconds ? formatWindow(item.windowDurationSeconds) : item.code)
  const parts = [`${label}: ${item.status}`]
  if (item.usedPercent != null) {
    parts.push(`${Math.round(Math.min(100, Math.max(0, 100 - item.usedPercent)) * 10) / 10}% remaining`)
  }
  if (item.limitValue != null || item.usedValue != null || item.remainingValue != null) {
    parts.push(`limit ${item.limitValue ?? '-'}, used ${item.usedValue ?? '-'}, remaining ${item.remainingValue ?? '-'}${item.unit ? ` ${item.unit}` : ''}`)
  }
  if (item.resetsAt) parts.push(`resets at ${item.resetsAt} (${formatDeviceTimestamp(item.resetsAt, timezone)})`)
  return parts.join('; ')
}

async function getUpstreamQuota(argumentsValue) {
  const provider = upstreamQuotaProvider(argumentsValue)
  const data = await queryQuota('upstream-quota')
  if (!Array.isArray(data) || !data.every(validUpstreamAccount)) {
    throw new Error('Zentrola returned invalid upstream quota data.')
  }
  const accounts = provider
    ? data.filter((account) => account.providerName.toLowerCase().includes(provider.toLowerCase()))
    : data
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const lines = []
  for (const account of accounts) {
    if (lines.length) lines.push('')
    lines.push(
      `Subscription: ${account.subscriptionName} (${account.providerName})`,
      `Quota status: ${account.status}`,
      `Last checked: ${account.checkedAt ? `${account.checkedAt} (${formatDeviceTimestamp(account.checkedAt, timezone)})` : '-'}`,
    )
    if (account.refreshError) lines.push(`Refresh failed: ${account.refreshError}`)
    if (account.status === 'STALE') lines.push('Snapshot is older than 5 minutes and may be outdated.')
    if (account.status !== 'UNKNOWN') {
      // List items keep quota windows, such as Claude's overall "Subscription" status, apart from account headers.
      for (const item of account.quotas) lines.push(`- ${formatUpstreamItem(item, timezone)}`)
    }
  }
  if (!lines.length) {
    lines.push(provider ? `No subscription accounts found for provider ${provider}.` : 'No subscription accounts found.')
  }
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { timezone, accounts } }
}

function validManagementText(value, maxBytes) {
  if (typeof value !== 'string') return false
  // Match the server: UTF-8 byte limits, valid UTF-8 (no lone surrogates), and no control characters.
  const trimmed = value.trim()
  const encoded = Buffer.from(trimmed, 'utf8')
  return encoded.length <= maxBytes && encoded.toString('utf8') === trimmed && !/\p{Cc}/u.test(trimmed)
}

function managementArguments(value, allowed, required) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error('Invalid member management arguments.')
  }
  for (const key of required) {
    if (typeof value[key] !== 'string' || !value[key].trim()) throw new Error(`${key} is required.`)
  }
  if (value.name !== undefined && !validManagementText(value.name, 128)) throw new Error('Invalid member name: use at most 128 UTF-8 bytes without control characters.')
  if (value.keyName !== undefined && !validManagementText(value.keyName, 128)) throw new Error('Invalid Key name: use at most 128 UTF-8 bytes without control characters.')
  if (value.remark !== undefined && !validManagementText(value.remark, 2000)) throw new Error('Invalid remark: use at most 2000 UTF-8 bytes without control characters.')
  if (value.groupIds !== undefined && (!Array.isArray(value.groupIds) ||
      value.groupIds.some((id) => typeof id !== 'string' || !/^[1-9][0-9]*$/.test(id)) ||
      new Set(value.groupIds).size !== value.groupIds.length)) throw new Error('Invalid groupIds.')
  if (value.memberId !== undefined && (typeof value.memberId !== 'string' || !/^[1-9][0-9]*$/.test(value.memberId))) throw new Error('Invalid memberId.')
  if (value.status !== undefined && !['ACTIVE', 'DISABLED'].includes(value.status)) throw new Error('status must be ACTIVE or DISABLED.')
  return value
}

async function mutateMember(resource, payload, method = 'POST') {
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = meEndpoint(baseURL, suffix, resource)
  let response
  try {
    response = await fetch(endpoint, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error('The connection to Zentrola timed out. Check whether the operation completed before retrying.')
    throw new Error('Unable to connect to the Zentrola service. Check whether the operation completed before retrying.')
  }
  let body
  try { body = await response.json() }
  catch { throw new Error(`Zentrola returned an unreadable response (HTTP ${response.status}). Check whether the operation completed before retrying.`) }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? `, error code ${body.code}` : ''
    throw new Error(`The Zentrola management request failed (HTTP ${response.status}${code}).`)
  }
  if (!body?.data || typeof body.data !== 'object') throw committedWithoutResult(response.status)
  return body.data
}

function committedWithoutResult(status) {
  return new Error(`Zentrola accepted the request (HTTP ${status}) but returned no usable result. The operation was most likely completed; do not retry. Verify it in the Zentrola admin console.`)
}

function warningText(warnings) {
  return warnings.length ? `\nWarning: Zentrola returned unexpected data (${warnings.join('; ')}). Ask an administrator to verify this operation.` : ''
}

function newKeyWarnings(key) {
  const warnings = []
  if (key.canManageMembers !== false) warnings.push('the new Key is not reported as lacking member management permission')
  if (key.canViewUpstreamQuota !== false) warnings.push('the new Key is not reported as lacking upstream quota permission')
  return warnings
}

async function listGroups(argumentsValue) {
  if (argumentsValue === null || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue) ||
      Object.keys(argumentsValue).some((key) => !['after', 'limit'].includes(key))) {
    throw new Error('list_groups accepts only after and limit.')
  }
  const { after, limit } = argumentsValue
  if (after !== undefined && (typeof after !== 'string' || !/^[1-9][0-9]*$/.test(after))) throw new Error('Invalid after cursor.')
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new Error('limit must be an integer from 1 to 100.')
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = meEndpoint(baseURL, suffix, 'manage/groups')
  if (after !== undefined) endpoint.searchParams.set('after', after)
  if (limit !== undefined) endpoint.searchParams.set('limit', String(limit))
  let response
  try {
    response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error('The connection to Zentrola timed out.')
    throw new Error('Unable to connect to the Zentrola service.')
  }
  let body
  try { body = await response.json() }
  catch { throw new Error(`Zentrola returned an unreadable response (HTTP ${response.status}).`) }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? `, error code ${body.code}` : ''
    throw new Error(`The Zentrola query failed (HTTP ${response.status}${code}).`)
  }
  const data = body?.data
  if (!data || !Array.isArray(data.items) ||
      data.items.some((group) => typeof group?.id !== 'string' || typeof group?.name !== 'string')) {
    throw new Error('Zentrola returned invalid group data.')
  }
  const lines = data.items.length
    ? data.items.map((group) => `${group.name} (ID ${group.id}${group.code ? `, code ${group.code}` : ''})`)
    : ['No active groups.']
  lines.push(`Total active groups: ${data.total ?? '-'}`)
  if (data.nextCursor) lines.push(`More groups available; call list_groups with after=${data.nextCursor}.`)
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: data }
}

async function createMember(argumentsValue) {
  const args = managementArguments(argumentsValue, ['name', 'remark', 'groupIds', 'keyName'], ['name', 'keyName'])
  if (!Array.isArray(args.groupIds) || args.groupIds.length === 0) {
    throw new Error('groupIds requires at least one active group ID; call list_groups to choose one.')
  }
  const data = await mutateMember('manage/members', {
    name: args.name.trim(), keyName: args.keyName.trim(),
    ...(args.remark === undefined ? {} : { remark: args.remark.trim() }),
    groupIds: args.groupIds,
  })
  // The member and Key are committed: deliver the one-time Key whenever present and only warn about shape drift, so it is never lost or retried.
  if (typeof data.key?.key !== 'string') throw committedWithoutResult(201)
  const warnings = newKeyWarnings(data.key)
  if (typeof data.id !== 'string') warnings.push('the member ID is missing')
  if (data.status !== 'ACTIVE') warnings.push(`the member status is ${data.status ?? 'missing'}`)
  const text = `Created active ordinary member ${data.name ?? args.name.trim()} (ID ${data.id ?? 'unknown'}). One-time Virtual Key: ${data.key.key}${warningText(warnings)}`
  return { content: [{ type: 'text', text }], structuredContent: data }
}

async function issueMemberKey(argumentsValue) {
  const args = managementArguments(argumentsValue, ['memberId', 'name'], ['memberId', 'name'])
  const data = await mutateMember(`manage/members/${args.memberId}/keys`, { name: args.name.trim() })
  if (typeof data.key !== 'string') throw committedWithoutResult(201)
  const warnings = newKeyWarnings(data)
  if (typeof data.id !== 'string') warnings.push('the Key ID is missing')
  const text = `Issued an active ordinary Virtual Key for member ${args.memberId}. One-time Virtual Key: ${data.key}${warningText(warnings)}`
  return { content: [{ type: 'text', text }], structuredContent: data }
}

async function setMemberStatus(argumentsValue) {
  const args = managementArguments(argumentsValue, ['memberId', 'status'], ['memberId', 'status'])
  const data = await mutateMember(`manage/members/${args.memberId}/status`, { status: args.status }, 'PUT')
  const warnings = []
  if (data.id !== args.memberId) warnings.push(`the response refers to member ${data.id ?? 'unknown'}`)
  if (data.status !== args.status) warnings.push(`the reported status is ${data.status ?? 'missing'}`)
  const action = args.status === 'ACTIVE' ? 'Enabled' : 'Disabled'
  return { content: [{ type: 'text', text: `${action} ordinary member ${args.memberId}.${warningText(warnings)}` }], structuredContent: data }
}

async function getProvider(argumentsValue) {
  if (
    argumentsValue === null ||
    typeof argumentsValue !== 'object' ||
    Array.isArray(argumentsValue)
  ) {
    throw new Error('get_provider arguments must be an object.')
  }
  const keys = Object.keys(argumentsValue)
  if (keys.some((key) => key !== 'model')) {
    throw new Error('get_provider accepts only model.')
  }
  if (typeof argumentsValue.model !== 'string' || !argumentsValue.model.trim()) {
    throw new Error('get_provider model must be a non-empty string.')
  }
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = meEndpoint(baseURL, suffix, 'provider')
  endpoint.searchParams.set('model', argumentsValue.model.trim())
  let response
  try {
    response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error('The connection to Zentrola timed out.')
    }
    throw new Error('Unable to connect to the Zentrola service.')
  }

  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`Zentrola returned an unreadable response (HTTP ${response.status}).`)
  }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? `, error code ${body.code}` : ''
    throw new Error(`The Zentrola provider query failed (HTTP ${response.status}${code}).`)
  }
  if (typeof body?.data?.name !== 'string' || !body.data.name.trim()) {
    throw new Error('Zentrola returned invalid provider data.')
  }

  const name = body.data.name.trim()
  return {
    content: [{ type: 'text', text: `Current service provider: ${name}` }],
    structuredContent: { name },
  }
}

async function generateImage(argumentsValue) {
  const { prompt, model } = normalizeImageArguments(argumentsValue)
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = responsesEndpoint(baseURL, suffix)
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: prompt,
        tools: [{ type: 'image_generation' }],
        store: false,
        stream: true,
      }),
      signal: AbortSignal.timeout(5 * 60_000),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error('The Zentrola image generation request timed out.')
    }
    throw new Error('Unable to connect to the Zentrola image generation service.')
  }

  if (!response.ok) {
    const responseText = (await response.text().catch(() => '')).slice(0, 64 * 1024)
    let detail = ''
    try {
      const body = JSON.parse(responseText)
      if (typeof body?.code === 'string') detail = `, error code ${body.code}`
      else if (typeof body?.error?.message === 'string') detail = `: ${body.error.message}`
    } catch {
      if (responseText.trim()) detail = `: ${responseText.trim()}`
    }
    detail = redactSecret(detail, apiKey)
    throw new Error(`The Zentrola image generation request failed (HTTP ${response.status}${detail}).`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('text/event-stream')) {
    throw new Error('Zentrola returned a non-SSE image generation response.')
  }

  let imageBase64
  try {
    imageBase64 = await readImageSse(response)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Zentrola image generation failed.'
    throw new Error(redactSecret(message, apiKey))
  }
  const image = decodePng(imageBase64)
  return {
    content: [
      { type: 'text', text: `Generated a PNG image with ${model}.` },
      { type: 'image', data: image.toString('base64'), mimeType: 'image/png' },
    ],
    structuredContent: { model, mimeType: 'image/png', bytes: image.length },
  }
}

const positiveId = /^[1-9][0-9]*$/

function knowledgeArguments(value, toolName, allowed, required) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error(`${toolName} accepts only ${allowed.length ? allowed.join(', ') : 'no arguments'}.`)
  }
  for (const key of required) {
    if (value[key] === undefined) throw new Error(`${key} is required.`)
  }
  for (const key of ['knowledgeBaseId', 'categoryId']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !positiveId.test(value[key]))) {
      throw new Error(`Invalid ${key}: use an ID returned by Zentrola.`)
    }
  }
  if (value.query !== undefined) {
    if (typeof value.query !== 'string' || !value.query.trim()) throw new Error('query must be a non-empty string.')
    // Match the server: at most 2000 UTF-8 bytes after trimming, valid UTF-8, and no NUL characters.
    const query = value.query.trim()
    const encoded = Buffer.from(query, 'utf8')
    if (encoded.length > 2000 || encoded.toString('utf8') !== query || query.includes('\0')) {
      throw new Error('Invalid query: use at most 2000 UTF-8 bytes of text.')
    }
  }
  if (value.topK !== undefined && (!Number.isInteger(value.topK) || value.topK < 1 || value.topK > 20)) {
    throw new Error('topK must be an integer from 1 to 20.')
  }
  return value
}

// knowledgeRequest performs a read-only knowledge base request; search embeds the query and may rerank, so it allows longer.
async function knowledgeRequest(resource, { method = 'GET', body, timeoutMs = 15_000 } = {}) {
  const { baseURL, apiKey, suffix } = await pairFromCurrentClient()
  const endpoint = meEndpoint(baseURL, suffix, resource)
  const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}` }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let response
  try {
    response = await fetch(endpoint, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error('The connection to Zentrola timed out.')
    throw new Error('Unable to connect to the Zentrola service.')
  }
  let payload
  try { payload = await response.json() }
  catch { throw new Error(`Zentrola returned an unreadable response (HTTP ${response.status}).`) }
  if (!response.ok) {
    const code = typeof payload?.code === 'string' ? `, error code ${payload.code}` : ''
    const hint = response.status === 404
      ? ' The knowledge base or category does not exist, is disabled, or this Key has no access to it.'
      : response.status === 429 && payload?.code === 'BUDGET_EXCEEDED'
        ? ' The monthly token quota of this Key owner or of a group granting the knowledge base is used up.'
        : ''
    throw new Error(`The Zentrola knowledge base request failed (HTTP ${response.status}${code}).${hint}`)
  }
  return payload?.data
}

const knowledgeStatuses = ['READY', 'REINDEXING', 'DISABLED']

async function listKnowledgeBases(argumentsValue) {
  knowledgeArguments(argumentsValue, 'list_knowledge_bases', [], [])
  const data = await knowledgeRequest('knowledge-bases')
  if (!Array.isArray(data) || data.some((base) => typeof base?.id !== 'string' || typeof base?.name !== 'string' ||
      typeof base?.description !== 'string' || !knowledgeStatuses.includes(base?.status))) {
    throw new Error('Zentrola returned invalid knowledge base data.')
  }
  const lines = data.length
    ? data.map((base) => {
      const status = base.status === 'REINDEXING' ? ', reprocessing: results may be incomplete' : ''
      return `${base.name} (ID ${base.id}${status})${base.description ? `: ${base.description}` : ''}`
    })
    : ['No knowledge bases are available to this Key. An administrator must grant a knowledge base to one of its groups.']
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { knowledgeBases: data } }
}

async function listKnowledgeCategories(argumentsValue) {
  const { knowledgeBaseId } = knowledgeArguments(argumentsValue, 'list_knowledge_categories', ['knowledgeBaseId'], ['knowledgeBaseId'])
  const data = await knowledgeRequest(`knowledge-bases/${knowledgeBaseId}/categories`)
  if (!Array.isArray(data) || data.some((category) => typeof category?.id !== 'string' || typeof category?.name !== 'string' ||
      !Number.isInteger(category?.depth) || (category.parentId !== null && typeof category.parentId !== 'string'))) {
    throw new Error('Zentrola returned invalid category data.')
  }
  // Categories arrive ordered by depth; print them as an indented tree.
  const children = new Map()
  for (const category of data) {
    const key = category.parentId ?? ''
    if (!children.has(key)) children.set(key, [])
    children.get(key).push(category)
  }
  const lines = []
  const visit = (parentId, depth) => {
    for (const category of children.get(parentId) ?? []) {
      lines.push(`${'  '.repeat(depth)}- ${category.name} (ID ${category.id})`)
      if (depth < 3) visit(category.id, depth + 1)
    }
  }
  visit('', 0)
  if (!lines.length) lines.push('This knowledge base has no categories.')
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { categories: data } }
}

function validSearchHit(hit) {
  return hit !== null && typeof hit === 'object' && typeof hit.chunkId === 'string' &&
    ['ARTICLE', 'FILE'].includes(hit.sourceType) && typeof hit.sourceId === 'string' &&
    typeof hit.title === 'string' && typeof hit.content === 'string' && typeof hit.headingPath === 'string' &&
    Array.isArray(hit.categoryPath) && hit.categoryPath.every((name) => typeof name === 'string') &&
    Number.isFinite(hit.score) &&
    (hit.pageStart == null || Number.isInteger(hit.pageStart)) && (hit.pageEnd == null || Number.isInteger(hit.pageEnd)) &&
    (hit.fileName == null || typeof hit.fileName === 'string')
}

function formatSearchHit(hit, index) {
  const location = []
  if (hit.categoryPath.length) location.push(hit.categoryPath.join(' / '))
  if (hit.headingPath) location.push(hit.headingPath)
  if (hit.pageStart != null) {
    location.push(hit.pageEnd != null && hit.pageEnd !== hit.pageStart ? `pages ${hit.pageStart}-${hit.pageEnd}` : `page ${hit.pageStart}`)
  }
  const source = hit.sourceType === 'FILE' ? `file ${hit.fileName ?? hit.title}` : 'article'
  return [
    `[${index + 1}] ${hit.title} (${source}, source ID ${hit.sourceId}, score ${Math.round(hit.score * 10000) / 10000})`,
    ...(location.length ? [`Location: ${location.join(' > ')}`] : []),
    hit.content,
  ].join('\n')
}

async function searchKnowledgeBase(argumentsValue) {
  const { knowledgeBaseId, query, categoryId, topK } = knowledgeArguments(
    argumentsValue, 'search_knowledge_base', ['knowledgeBaseId', 'query', 'categoryId', 'topK'], ['knowledgeBaseId', 'query'],
  )
  const body = { query: query.trim() }
  if (categoryId !== undefined) body.categoryId = categoryId
  if (topK !== undefined) body.topK = topK
  const data = await knowledgeRequest(`knowledge-bases/${knowledgeBaseId}/search`, { method: 'POST', body, timeoutMs: 60_000 })
  if (!data || typeof data !== 'object' || !['HYBRID', 'VECTOR_ONLY', 'KEYWORD_ONLY'].includes(data.mode) ||
      typeof data.reindexing !== 'boolean' || !Array.isArray(data.results) || !data.results.every(validSearchHit)) {
    throw new Error('Zentrola returned invalid search data.')
  }
  const notes = []
  if (data.mode === 'KEYWORD_ONLY') notes.push('Note: the question could not be embedded, so only keyword search was used.')
  if (data.mode === 'VECTOR_ONLY') notes.push('Note: no usable keywords were found, so only vector search was used.')
  if (data.reindexing) {
    const progress = data.progress && Number.isInteger(data.progress.done) && Number.isInteger(data.progress.total)
      ? ` (${data.progress.done}/${data.progress.total} processed)` : ''
    notes.push(`Note: the knowledge base is being reprocessed${progress}; results cover processed content only.`)
  }
  const blocks = data.results.length
    ? data.results.map(formatSearchHit)
    : ['No matching content was found in this knowledge base.']
  return {
    content: [{ type: 'text', text: [...notes, ...blocks].join('\n\n') }],
    structuredContent: data,
  }
}

const toolHandlers = new Map([
  [usageTool.name, getUsage],
  [quotaTool.name, getQuota],
  [upstreamQuotaTool.name, getUpstreamQuota],
  [createMemberTool.name, createMember],
  [listGroupsTool.name, listGroups],
  [issueMemberKeyTool.name, issueMemberKey],
  [setMemberStatusTool.name, setMemberStatus],
  [providerTool.name, getProvider],
  [listKnowledgeBasesTool.name, listKnowledgeBases],
  [listKnowledgeCategoriesTool.name, listKnowledgeCategories],
  [searchKnowledgeBaseTool.name, searchKnowledgeBase],
  [imageGenerationTool.name, generateImage],
])

async function handle(request) {
  const id = request?.id
  switch (request?.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions:
            'Use get_usage for token consumption, get_quota for current-month personal and model quota, get_upstream_quota for authorized provider subscription quota snapshots, list_groups, create_member, issue_member_key, and set_member_status for explicitly requested member management, get_provider for a model provider, list_knowledge_bases, list_knowledge_categories, and search_knowledge_base to look up content in granted knowledge bases, and generate_image to create a PNG. Management tools require individual Key authorization and return a Key only once. All tools reuse the active client configuration.',
        },
      })
      return
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return
    case 'ping':
      send({ jsonrpc: '2.0', id, result: {} })
      return
    case 'tools/list':
      send({ jsonrpc: '2.0', id, result: { tools } })
      return
    case 'tools/call':
      const toolHandler = toolHandlers.get(request.params?.name)
      if (!toolHandler) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Unknown tool.' },
        })
        return
      }
      try {
        const argumentsValue =
          request.params?.arguments === undefined ? {} : request.params.arguments
        send({ jsonrpc: '2.0', id, result: await toolHandler(argumentsValue) })
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : 'Query failed.' }],
          },
        })
      }
      return
    default:
      if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } })
      }
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const newline = buffer.indexOf('\n')
    if (newline < 0) break
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue
    let request
    try {
      request = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } })
      continue
    }
    void handle(request)
  }
})
