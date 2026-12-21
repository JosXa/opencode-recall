import { Buffer } from 'node:buffer'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import { ChatmlRenderer } from './chatml-renderer.js'
import { decodeCursor, encodeMessageCursor, qualifyCursor } from './cursor.js'
import type { SessionIndexRow, SessionScope } from './db.js'
import { OllamaEmbeddingProvider } from './embedding.js'
import { readFocusTranscripts } from './focus-transcript.js'
import { HistorySources, type PromptQueryEmbeddings } from './history-sources.js'
import { parseReadMode } from './read-mode.js'
import { formatSearchResult, formatSearchResults } from './search.js'
import { currentSessionCursor, type SourceOptions } from './sources.js'
import {
  DEFAULT_READ_LIMIT,
  DEFAULT_SEARCH_FRESHNESS_EXCLUSION_MS,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_SESSION_INDEX_LIMIT,
  MAX_READ_LIMIT,
  MAX_SEARCH_LIMIT,
  MAX_SESSION_INDEX_LIMIT,
} from './tool-defaults.js'
import type { TranscriptMessage, TranscriptPart, TranscriptWindow } from './transcript.js'
import type {
  CurrentSessionScope,
  HistoryWorkerRequest,
  SessionSaveWorkerArgs,
  SessionScopeContext,
} from './worker-protocol.js'

export interface PersistentWorkerCache {
  readonly sources: Map<string, HistorySources>
  provider?: OllamaEmbeddingProvider | undefined
}

export function createWorkerCache(): PersistentWorkerCache {
  return { sources: new Map() }
}

export function closeWorkerCache(cache: PersistentWorkerCache): void {
  for (const history of cache.sources.values()) history.close()
  cache.sources.clear()
  cache.provider = undefined
}

function sourceCacheKey(args: SourceOptions): string {
  return JSON.stringify({
    historyDbPath: args.historyDbPath,
    sidecarDbPath: args.sidecarDbPath,
    sources: args.sources,
  })
}

function acquireHistory(
  args: SourceOptions,
  cache: PersistentWorkerCache | undefined,
): { readonly history: HistorySources; readonly release: () => void } {
  if (cache === undefined) {
    const history = new HistorySources(args)
    return { history, release: () => history.close() }
  }
  const key = sourceCacheKey(args)
  const existing = cache.sources.get(key)
  if (existing !== undefined) return { history: existing, release: () => undefined }
  const history = new HistorySources(args)
  cache.sources.set(key, history)
  return { history, release: () => undefined }
}

function acquireProvider(cache: PersistentWorkerCache | undefined): {
  readonly provider: OllamaEmbeddingProvider
  readonly release: () => void
} {
  if (cache === undefined) {
    const provider = new OllamaEmbeddingProvider()
    return { provider, release: () => provider.close() }
  }
  cache.provider ??= new OllamaEmbeddingProvider()
  return { provider: cache.provider, release: () => undefined }
}

export async function executeWorkerRequest(
  request: HistoryWorkerRequest,
  cache?: PersistentWorkerCache,
): Promise<string> {
  switch (request.kind) {
    case 'prompt-examples':
      return executePromptExamples(request, cache)
    case 'search':
      return executeHistorySearch(request, cache)
    case 'session-index':
      return executeSessionIndex(request, cache)
    case 'session-save':
      return executeSessionSave(request, cache)
    case 'session-digest':
      return executeSessionDigest(request, cache)
    case 'scan-sessions':
      return executeSessionScan(request, cache)
    case 'sync-lexical':
      return withHistory(request.args, cache, (history) => JSON.stringify(history.syncLexical()))
    case 'warm':
      return executeWarm(request, cache)
    case 'warm-chunks':
      return withHistory(request.args, cache, (history) => {
        history.warmChunkPages()
        return 'ok'
      })
    case 'focus-transcripts':
      return withHistory(request.args, cache, (history) =>
        JSON.stringify(readFocusTranscripts(history, request.args.cursors, request.args)),
      )
    case 'read-window':
      return JSON.stringify(executeHistoryReadWindow(request, cache))
    case 'read':
      return new ChatmlRenderer().render(executeHistoryReadWindow(request, cache))
    default: {
      const exhaustive: never = request
      throw new Error(`Unsupported worker request: ${String(exhaustive)}`)
    }
  }
}

function withHistory<T>(
  args: SourceOptions,
  cache: PersistentWorkerCache | undefined,
  run: (history: HistorySources) => T,
): T {
  const { history, release } = acquireHistory(args, cache)
  try {
    return run(history)
  } finally {
    release()
  }
}

function deserializePromptEmbeddings(
  raw: NonNullable<
    Extract<HistoryWorkerRequest, { readonly kind: 'prompt-examples' }>['args']['embeddings']
  >,
): PromptQueryEmbeddings {
  return {
    model: raw.model,
    userQueries: raw.userQueries,
    userVectors: raw.userVectors.map((values) => Float32Array.from(values)),
    situationQueries: raw.situationQueries,
    situationVectors: raw.situationVectors.map((values) => Float32Array.from(values)),
  }
}

async function executePromptExamples(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'prompt-examples' }>,
  cache?: PersistentWorkerCache,
): Promise<string> {
  const { history, release: releaseHistory } = acquireHistory(request.args, cache)
  const { provider, release: releaseProvider } = acquireProvider(cache)
  try {
    if (request.args.sync) await history.sync(provider)
    if (request.args.phase === 'embed') {
      const embedded = await history.embedPromptQueries(
        request.args.prefix,
        request.args.situation,
        provider,
        request.args.reuseSituation === undefined
          ? undefined
          : {
              queries: request.args.reuseSituation.queries,
              vectors: request.args.reuseSituation.vectors.map((values) =>
                Float32Array.from(values),
              ),
            },
      )
      return JSON.stringify({
        model: embedded.model,
        userQueries: embedded.userQueries,
        userVectors: embedded.userVectors.map((vector) => Array.from(vector)),
        situationQueries: embedded.situationQueries,
        situationVectors: embedded.situationVectors.map((vector) => Array.from(vector)),
      })
    }
    const session = currentSessionCursor(request.context.sessionID, request.args)
    const context = {
      directory: request.args.directory,
      situation: request.args.situation,
      ...(request.args.shard === undefined ? {} : { shard: request.args.shard }),
      ...(request.args.lanes === undefined ? {} : { lanes: request.args.lanes }),
      ...(request.args.embeddings === undefined
        ? {}
        : { embeddings: deserializePromptEmbeddings(request.args.embeddings) }),
    }
    if (request.args.phase === 'candidates') {
      return JSON.stringify(
        await history.promptExampleCandidates(request.args.prefix, session, provider, context),
      )
    }
    return JSON.stringify(
      await history.promptExamples(request.args.prefix, session, provider, context),
    )
  } finally {
    releaseHistory()
    releaseProvider()
  }
}

const DIGEST_PART_CHARS = 20_000

async function executeWarm(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'warm' }>,
  cache?: PersistentWorkerCache,
): Promise<string> {
  const { history, release: releaseHistory } = acquireHistory(request.args, cache)
  const { provider, release: releaseProvider } = acquireProvider(cache)
  try {
    const sync = history.syncLexical()
    history.warmMainSessions()
    await provider.embed(['warmup']).catch(() => undefined)
    return JSON.stringify(sync)
  } finally {
    releaseHistory()
    releaseProvider()
  }
}

function executeSessionDigest(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'session-digest' }>,
  cache?: PersistentWorkerCache,
): string {
  const { history, release } = acquireHistory(request.args, cache)
  try {
    return JSON.stringify(
      request.args.sessions.flatMap((session) => {
        const digest = history.sessionDigest(
          session.cursor,
          {
            queries: request.args.queries,
            hitPartIds: session.hitPartIds,
            limit: request.args.passagesPerSession,
            chars: request.args.passageChars,
          },
          DIGEST_PART_CHARS,
        )
        return digest === undefined ? [] : [digest]
      }),
    )
  } finally {
    release()
  }
}

function executeSessionScan(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'scan-sessions' }>,
  cache?: PersistentWorkerCache,
): string {
  const { args } = request
  const { history, release } = acquireHistory(args, cache)
  try {
    const scope = sessionScope(args, request.context)
    const window = resolveWindow(history, args, scope.before)
    return JSON.stringify({
      ...history.scanSessions({
        maxSessions: args.maxSessions,
        maxInputTokens: args.maxInputTokens,
        digestChars: args.digestChars,
        promptSamples: args.promptSamples,
        sessionsPerDirectory: args.sessionsPerDirectory,
        excludeDirectories: args.excludeDirectories,
        ...window,
        ...(args.directory === undefined || args.directory.length === 0
          ? {}
          : { directory: args.directory }),
        ...scope.filters,
      }),
      ...window,
    })
  } finally {
    release()
  }
}

const DAY_MS = 86_400_000

function resolveWindow(
  history: HistorySources,
  args: {
    readonly after?: string | undefined
    readonly before?: string | undefined
    readonly withinDays?: number | undefined
  },
  before: number | undefined,
): { after?: number; before?: number } {
  const after = optionalDateFilterValue('after', args.after)
  const anchor = Math.min(before ?? Date.now(), history.newestActivity() ?? Date.now())
  const windowStart =
    args.withinDays === undefined || args.withinDays <= 0
      ? undefined
      : anchor - args.withinDays * DAY_MS
  const effectiveAfter =
    after === undefined
      ? windowStart
      : windowStart === undefined
        ? after
        : Math.max(after, windowStart)
  return {
    ...(effectiveAfter === undefined ? {} : { after: effectiveAfter }),
    ...(before === undefined ? {} : { before }),
  }
}

async function executeSessionSave(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'session-save' }>,
  cache?: PersistentWorkerCache,
): Promise<string> {
  const cursorValue = request.args.cursor

  if (cursorValue === undefined || cursorValue.length === 0) {
    throw new Error('session_save requires cursor')
  }

  const cursor = decodeCursor(cursorValue)

  if (cursor.sessionId === undefined || cursor.messageId !== undefined) {
    throw new Error('session_save requires a ses_* cursor')
  }

  const destination = resolveWorkspacePath(request.context.directory, request.args.path)
  const format = parseSessionSaveFormat(request.args.format)
  const { history: db, release } = acquireHistory(request.args, cache)

  try {
    const window = db.readSession(cursorValue)
    const content = renderSavedSession(window, format)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, content, 'utf-8')

    return JSON.stringify({
      path: relative(resolve(request.context.directory), destination),
      bytes: Buffer.byteLength(content, 'utf-8'),
      messages: window.messages.length,
    })
  } finally {
    release()
  }
}

function executeSessionIndex(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'session-index' }>,
  cache?: PersistentWorkerCache,
): string {
  const scope = sessionScope(request.args, request.context)
  const options = {
    limit: clampNumber(request.args.n, DEFAULT_SESSION_INDEX_LIMIT, 1, MAX_SESSION_INDEX_LIMIT),
    excludeSubagents: excludeSubagentsInScope(request.args.excludeSubagents, scope),
    ...optionalStringFilter('directory', request.args.directory),
    ...optionalStringFilter('title', request.args.title),
    ...scope.filters,
    ...optionalDateFilter('after', request.args.after),
    ...(scope.before === undefined ? {} : { before: scope.before }),
  }
  const { history: db, release } = acquireHistory(request.args, cache)

  try {
    return formatSessionIndexResponse(request, db.sessionIndex(options))
  } finally {
    release()
  }
}

async function executeHistorySearch(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'search' }>,
  cache?: PersistentWorkerCache,
): Promise<string> {
  const query = request.args.q ?? ''
  const semanticEnabled = request.args.semantic !== false
  const lexicalEnabled = request.args.lexical !== false
  const shouldSync = (semanticEnabled || lexicalEnabled) && request.args.sync !== false
  const scope = sessionScope(request.args, request.context)
  const maxSearchLimit = request.args.maxSearchLimit ?? MAX_SEARCH_LIMIT
  const { history: db, release: releaseHistory } = acquireHistory(request.args, cache)
  const providerLease = semanticEnabled ? acquireProvider(cache) : undefined
  const options = {
    limit: clampNumber(request.args.n, DEFAULT_SEARCH_LIMIT, 1, maxSearchLimit),
    excludeSubagents: excludeSubagentsInScope(request.args.excludeSubagents, scope),
    ...optionalStringFilter('directory', request.args.directory),
    ...scope.filters,
    ...(request.args.withinDays === undefined
      ? {
          ...optionalDateFilter('after', request.args.after),
          ...(scope.before === undefined ? {} : { before: scope.before }),
        }
      : resolveWindow(db, request.args, scope.before)),
  }

  try {
    if (request.args.queries !== undefined) {
      const result = await db.searchMany(
        request.args.queries,
        options,
        { semantic: semanticEnabled, shard: request.args.shard },
        providerLease?.provider,
      )
      return JSON.stringify({
        lists: result.lists.map((rows) => rows.map(formatSearchResult)),
        ...(result.notice === undefined ? {} : { notice: result.notice }),
      })
    }
    if (query.trim().length === 0) {
      const rows = db.recent(options)
      return formatSearchResponse(request, rows)
    }

    const result = await db.search(
      query,
      options,
      { semantic: semanticEnabled, lexical: lexicalEnabled, sync: shouldSync },
      providerLease?.provider,
    )
    return formatSearchResponse(request, result.rows, result.sync, result.notice)
  } finally {
    releaseHistory()
    providerLease?.release()
  }
}

function executeHistoryReadWindow(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'read' | 'read-window' }>,
  cache?: PersistentWorkerCache,
): TranscriptWindow {
  const cursorValue = request.args.cursor

  if (cursorValue === undefined || cursorValue.length === 0) {
    throw new Error('history_read requires cursor')
  }

  const mode = parseReadMode(request.args.mode)
  const limit = clampNumber(request.args.n, DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT)
  const { history: db, release } = acquireHistory(request.args, cache)

  try {
    const readOptions = { mode, limit }
    return db.read(cursorValue, readOptions)
  } finally {
    release()
  }
}

function optionalDateFilter(name: 'after', value: string | undefined) {
  const timestamp = optionalDateFilterValue(name, value)

  if (timestamp === undefined) {
    return {}
  }

  return { [name]: timestamp }
}

function optionalDateFilterValue(name: 'after' | 'before', value: string | undefined) {
  if (value === undefined || value.length === 0) {
    return undefined
  }

  const timestamp = optionalTimestamp(value)

  if (timestamp === undefined) {
    throw new Error(`Invalid ${name} date filter: ${value}`)
  }

  return timestamp
}

function optionalTimestamp(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) {
    return undefined
  }

  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : undefined
}

function optionalStringFilter<TName extends string>(name: TName, value: string | undefined) {
  if (value === undefined || value.length === 0) {
    return {}
  }

  return { [name]: value }
}

interface SessionScopeResult {
  readonly filters: SessionScope
  readonly before: number | undefined
}

function sessionScope(
  args: SourceOptions & {
    readonly currentSession?: CurrentSessionScope | undefined
    readonly excludeSessionId?: string | undefined
    readonly before?: string | undefined
  },
  context: SessionScopeContext,
): SessionScopeResult {
  const mode = args.currentSession ?? 'exclude'
  const current = currentSessionCursor(context.sessionID, args)
  const recall =
    context.recallSessionID === undefined || context.recallSessionID === context.sessionID
      ? ''
      : currentSessionCursor(context.recallSessionID, args)
  const explicitBefore = optionalDateFilterValue('before', args.before)
  const excluded = [
    mode === 'exclude' ? (args.excludeSessionId ?? current) : (args.excludeSessionId ?? ''),
    mode === 'only' ? '' : recall,
  ].filter((id) => id.length > 0)
  return {
    filters: {
      ...(excluded.length === 0 ? {} : { excludeSessionIds: excluded }),
      ...(mode === 'only' ? { onlySessionId: current } : {}),
    },
    before:
      explicitBefore ??
      (mode === 'exclude' && current.length > 0
        ? Date.now() - DEFAULT_SEARCH_FRESHNESS_EXCLUSION_MS
        : undefined),
  }
}

function excludeSubagentsInScope(
  excludeSubagents: boolean | undefined,
  scope: SessionScopeResult,
): boolean {
  return excludeSubagents === true && scope.filters.onlySessionId === undefined
}

function formatSearchResponse(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'search' }>,
  rows: readonly Parameters<typeof formatSearchResult>[0][],
  syncResult?: Parameters<typeof formatSearchResults>[1],
  notice?: string,
): string {
  if (request.args.format === 'json') {
    return JSON.stringify({
      hits: rows.map(formatSearchResult),
      ...(syncResult === undefined ? {} : { sync: syncResult }),
      ...(notice === undefined ? {} : { notice }),
    })
  }

  const results = formatSearchResults(rows, syncResult)
  return notice === undefined ? results : `${notice}\n${results}`
}

function formatSessionIndexResponse(
  request: Extract<HistoryWorkerRequest, { readonly kind: 'session-index' }>,
  rows: readonly SessionIndexRow[],
): string {
  const results = rows.map(formatSessionIndexRow)

  if (request.args.format === 'json') {
    return JSON.stringify({ sessions: results })
  }

  if (results.length === 0) {
    return 'No OpenCode history sessions found.'
  }

  return JSON.stringify(results, null, 2)
}

function formatSessionIndexRow(row: SessionIndexRow): {
  readonly sourceId?: string
  readonly cursor: string
  readonly sid: string
  readonly title: string
  readonly directory: string
  readonly updated: string
  readonly firstMessage?: string
  readonly lastMessage?: string
  readonly messages: number
  readonly turns: number
  readonly assistantMessages: number
  readonly toolMessages: number
  readonly textParts: number
  readonly approxContextChars: number
} {
  return {
    cursor: qualifyCursor(row.sessionId, row.sourceId),
    ...(row.sourceId === undefined ? {} : { sourceId: row.sourceId }),
    sid: row.sessionId,
    title: row.title,
    directory: row.directory,
    updated: new Date(row.updatedAt).toISOString(),
    ...(row.firstMessageAt === null
      ? {}
      : { firstMessage: new Date(row.firstMessageAt).toISOString() }),
    ...(row.lastMessageAt === null
      ? {}
      : { lastMessage: new Date(row.lastMessageAt).toISOString() }),
    messages: row.messageCount,
    turns: row.turns,
    assistantMessages: row.assistantMessages,
    toolMessages: row.toolMessages,
    textParts: row.textPartCount,
    approxContextChars: row.approxContextChars,
  }
}

function parseSessionSaveFormat(
  format: SessionSaveWorkerArgs['format'],
): 'chatml' | 'markdown' | 'jsonl' {
  if (format === undefined) {
    return 'chatml'
  }

  if (format === 'chatml' || format === 'markdown' || format === 'jsonl') {
    return format
  }

  throw new Error(`Unsupported session_save format: ${String(format)}`)
}

function resolveWorkspacePath(directory: string, path: string | undefined): string {
  if (path === undefined || path.length === 0) {
    throw new Error('session_save requires path')
  }

  if (isAbsolute(path)) {
    throw new Error('session_save path must be workspace-relative')
  }

  const root = resolve(directory)
  const destination = resolve(root, path)
  const relativePath = relative(root, destination)

  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error('session_save path must stay inside workspace')
  }

  return destination
}

function renderSavedSession(
  window: TranscriptWindow,
  format: 'chatml' | 'markdown' | 'jsonl',
): string {
  if (format === 'chatml') {
    return new ChatmlRenderer().render(window)
  }

  if (format === 'jsonl') {
    return `${window.messages.map((message) => JSON.stringify(message)).join('\n')}\n`
  }

  return renderMarkdownSession(window)
}

function renderMarkdownSession(window: TranscriptWindow): string {
  const lines = [
    `# ${window.title ?? window.sessionId}`,
    '',
    `Session: \`${qualifyCursor(window.sessionId, window.sourceId)}\``,
    `Directory: \`${window.directory}\``,
    `Messages: ${window.messages.length}`,
  ]

  for (const message of window.messages) {
    lines.push('', renderMarkdownMessage(message))
  }

  return `${lines.join('\n')}\n`
}

function renderMarkdownMessage(message: TranscriptMessage): string {
  const lines = [
    `## ${message.index}. ${message.role}`,
    '',
    `id: \`${encodeMessageCursor(message.id, message.sourceId)}\`  `,
    `time: \`${new Date(message.timeCreated).toISOString()}\``,
  ]

  for (const part of message.parts) {
    lines.push('', renderMarkdownPart(part))
  }

  return lines.join('\n')
}

function renderMarkdownPart(part: TranscriptPart): string {
  switch (part.type) {
    case 'file':
      return `[file omitted: ${part.filename ?? 'unnamed'}, ${part.chars} chars]`
    case 'patch':
      return ['```text', ...part.files, '```'].join('\n')
    case 'text':
      return part.text
    case 'tool':
      return [
        `tool: \`${part.toolName}\` (${part.status})`,
        '',
        '```json',
        part.input,
        '```',
        ...(part.output === undefined ? [] : ['', '```text', part.output, '```']),
      ].join('\n')
    default: {
      const exhaustive: never = part
      throw new Error(`Unsupported transcript part: ${String(exhaustive)}`)
    }
  }
}

function clampNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback
  }

  return Math.min(max, Math.max(min, Math.trunc(value)))
}
