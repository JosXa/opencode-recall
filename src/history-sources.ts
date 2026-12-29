import { decodeCursor, encodeCursor, qualifyCursor } from './cursor.js'
import {
  HistoryDatabase,
  type ReadOptions,
  type SearchOptions,
  type SearchRow,
  type SessionIndexOptions,
  type SessionIndexRow,
  type SessionScope,
} from './db.js'
import type { EmbeddingProvider } from './embedding.js'
import { normalizeWindow } from './normalizer.js'
import { digestSession, type PassageSelection, type SessionDigest } from './passages.js'
import {
  anchoredDraftQuery,
  compactAssistantContext,
  distinctiveTerms,
  exampleText,
  type PromptExample,
  type PromptExampleCandidate,
  rankPromptExampleCandidates,
  situationWindows,
} from './prompt-example.js'
import { estimateDigestTokens, type ScannedSession, sessionDigestText } from './scan.js'
import { rankSearchRows } from './search.js'
import { RecallSidecarIndex, type SyncOptions, type SyncResult } from './sidecar.js'
import {
  type ResolvedSource,
  resolveSources,
  type SourceOptions,
  sourceAvailable,
} from './sources.js'
import { isToolMatch, showToolMatch, toolCallPart } from './tool-call-text.js'
import type { TranscriptWindow } from './transcript.js'

interface CachedMainSessionIds {
  readonly ids: readonly string[]
  readonly expiresAt: number
}

interface OpenSource {
  readonly source: ResolvedSource
  readonly history: HistoryDatabase
  sidecar?: RecallSidecarIndex
  mainIds?: CachedMainSessionIds | undefined
  mainIdsNoAutomations?: CachedMainSessionIds | undefined
}

const MAIN_SESSION_IDS_TTL_MS = 15_000
const TOOL_EXCERPT_LIMIT = 50

export interface PromptQueryEmbeddings {
  readonly model: string
  readonly userQueries: readonly string[]
  readonly userVectors: readonly Float32Array[]
  readonly situationQueries: readonly string[]
  readonly situationVectors: readonly Float32Array[]
}

export interface PromptExamplesContext {
  readonly directory?: string | undefined
  readonly situation?: string | undefined
  readonly at?: number
  readonly include?: (prompt: string) => boolean
  readonly embeddings?: PromptQueryEmbeddings
  readonly shard?: { readonly index: number; readonly count: number }
  readonly lanes?: readonly ('user' | 'assistant' | 'lexical')[]
}

export interface SessionScanOptions {
  readonly maxSessions: number
  readonly maxInputTokens: number
  readonly digestChars: number
  readonly promptSamples: number
  readonly sessionsPerDirectory: number
  readonly excludeDirectories: readonly string[]
  readonly after?: number | undefined
  readonly before?: number | undefined
  readonly directory?: string | undefined
  readonly excludeSessionIds?: readonly string[] | undefined
  readonly onlySessionId?: string | undefined
}

export interface SessionScanResult {
  readonly sessions: readonly ScannedSession[]
  readonly total: number
  readonly continueBefore?: number
}

export interface SearchShard {
  readonly index: number
  readonly count: number
}

interface SearchFeatures {
  readonly lexical: boolean
  readonly semantic: boolean
  readonly sync: boolean
  readonly syncOptions?: SyncOptions | undefined
  readonly excludeAutomations?: boolean
}

const LEXICAL_FALLBACK_NOTICE =
  'Semantic search unavailable; showing lexical results only. Install Ollama: https://ollama.com/download.'

const automationDirectory = /\/(?:shepherd\/topic-agent|oca\/jobs)\//u

class EmbeddingUnavailableError extends Error {}

/** Federation lives above the single-source index so event cursors and pruning never cross databases. */
export class HistorySources {
  readonly #sources: readonly ResolvedSource[]
  readonly #open = new Map<string, OpenSource>()

  public constructor(options: SourceOptions = {}) {
    // Validate the entire list before opening any writable sidecar.
    this.#sources = resolveSources(options)
  }

  public close(): void {
    for (const entry of this.#open.values()) {
      entry.sidecar?.close()
      entry.history.close()
    }
    this.#open.clear()
  }

  public async sync(provider: EmbeddingProvider, options: SyncOptions = {}): Promise<SyncResult> {
    const results: SyncResult[] = []
    for (const entry of this.#available()) {
      entry.mainIds = undefined
      entry.mainIdsNoAutomations = undefined
      results.push(await this.#index(entry).syncHistory(entry.history, provider, options))
    }
    return combineSync(results)
  }

  public syncLexical(): SyncResult {
    return combineSync(
      this.#available().map((entry) => {
        entry.mainIds = undefined
        entry.mainIdsNoAutomations = undefined
        return this.#index(entry).syncLexicalHistory(entry.history, entry.source.path)
      }),
    )
  }

  public warmChunkPages(): void {
    for (const entry of this.#available()) {
      this.#index(entry).warmChunkPages()
    }
  }

  public async embedPromptQueries(
    prefix: string,
    situation: string | undefined,
    provider: EmbeddingProvider,
    reuseSituation?: {
      readonly queries: readonly string[]
      readonly vectors: readonly Float32Array[]
    },
  ): Promise<PromptQueryEmbeddings> {
    const trimmedPrefix = prefix.trim()
    const sitQueries = situationWindows(situation, trimmedPrefix)
    const anchored = anchoredDraftQuery(trimmedPrefix, sitQueries)
    const userQueries = [...(trimmedPrefix ? [trimmedPrefix] : []), ...(anchored ? [anchored] : [])]
    const canReuseSituation =
      reuseSituation !== undefined &&
      reuseSituation.queries.length === sitQueries.length &&
      reuseSituation.queries.every((query, index) => query === sitQueries[index])
    const toEmbed = canReuseSituation ? userQueries : [...userQueries, ...sitQueries]
    const vectors =
      toEmbed.length === 0
        ? []
        : await provider.embed(toEmbed).catch((error: unknown) => {
            throw new Error(LEXICAL_FALLBACK_NOTICE, { cause: error })
          })
    return {
      model: provider.model,
      userQueries,
      userVectors: vectors.slice(0, userQueries.length),
      situationQueries: sitQueries,
      situationVectors: canReuseSituation
        ? reuseSituation.vectors
        : vectors.slice(userQueries.length),
    }
  }

  public async promptExampleCandidates(
    prefix: string,
    sessionID: string,
    provider: EmbeddingProvider,
    context: PromptExamplesContext = {},
  ): Promise<PromptExampleCandidate[]> {
    const trimmedPrefix = prefix.trim()
    const sitQueries =
      context.embeddings?.situationQueries ?? situationWindows(context.situation, trimmedPrefix)
    const available = trimmedPrefix || sitQueries.length > 0 ? this.#available() : []
    if (available.length === 0) return []
    const embeddings =
      context.embeddings ??
      (await this.embedPromptQueries(trimmedPrefix, context.situation, provider))
    const baseOptions: SearchOptions = {
      limit: 30,
      excludeSubagents: true,
      excludeSessionIds: [sessionID],
      before: (context.at ?? Date.now()) - 30_000,
      keywordBoost: false,
      ...(context.shard === undefined ? {} : { shard: context.shard }),
    }
    const lanes = context.lanes ?? ['user', 'assistant', 'lexical']
    const runUser = lanes.includes('user') && embeddings.userVectors.length > 0
    const runAssistant = lanes.includes('assistant') && embeddings.situationVectors.length > 0
    const runLexical =
      trimmedPrefix.length > 0 &&
      lanes.includes('lexical') &&
      (context.lanes !== undefined || context.shard === undefined || context.shard.index === 0)
    const candidates = new Map<string, CandidateRecord>()
    for (const entry of available) {
      this.#collectSourceCandidates(
        entry,
        trimmedPrefix,
        embeddings,
        baseOptions,
        { runUser, runAssistant, runLexical, include: context.include },
        candidates,
      )
    }
    return finalizeCandidates(candidates, embeddings)
  }

  #collectSourceCandidates(
    entry: OpenSource,
    prefix: string,
    embeddings: PromptQueryEmbeddings,
    baseOptions: SearchOptions,
    flags: {
      readonly runUser: boolean
      readonly runAssistant: boolean
      readonly runLexical: boolean
      readonly include?: ((prompt: string) => boolean) | undefined
    },
    candidates: Map<string, CandidateRecord>,
  ): void {
    const scoped = searchScope(entry, baseOptions, true)
    if (scoped === undefined) return
    const index = this.#index(entry)
    if (flags.runUser) {
      collectUserCandidates(entry, index, prefix, embeddings, scoped, flags.include, candidates)
    }
    if (flags.runLexical) {
      collectLexicalCandidates(entry, index, prefix, scoped, flags.include, candidates)
    }
    if (flags.runAssistant) {
      collectSituationCandidates(entry, index, embeddings, scoped, flags.include, candidates)
    }
  }

  public async promptExamples(
    prefix: string,
    sessionID: string,
    provider: EmbeddingProvider,
    context: PromptExamplesContext = {},
  ): Promise<PromptExample[]> {
    const trimmedPrefix = prefix.trim()
    const sitQueries =
      context.embeddings?.situationQueries ?? situationWindows(context.situation, trimmedPrefix)
    const candidates = await this.promptExampleCandidates(prefix, sessionID, provider, context)
    return rankPromptExampleCandidates(candidates, {
      ...(context.directory === undefined ? {} : { directory: context.directory }),
      ...(context.at === undefined ? {} : { at: context.at }),
      hasDraft: trimmedPrefix.length > 0,
      hasSituation: sitQueries.length > 0,
    })
  }

  public async search(
    query: string,
    options: SearchOptions,
    features: SearchFeatures,
    provider?: EmbeddingProvider,
  ): Promise<{ rows: SearchRow[]; sync?: SyncResult; notice?: string }> {
    if (query.trim() === '') return { rows: this.recent(options) }
    const guardedProvider =
      features.semantic && provider !== undefined
        ? {
            model: provider.model,
            async embed(texts: readonly string[]) {
              try {
                return await provider.embed(texts)
              } catch (error) {
                throw new EmbeddingUnavailableError('Embedding provider failed', { cause: error })
              }
            },
          }
        : undefined
    try {
      return await this.#search(query, options, features, guardedProvider)
    } catch (error) {
      if (!(error instanceof EmbeddingUnavailableError)) throw error
      const result = await this.#search(query, options, {
        ...features,
        lexical: true,
        semantic: false,
      })
      return { ...result, notice: LEXICAL_FALLBACK_NOTICE }
    }
  }

  public async searchMany(
    queries: readonly string[],
    options: SearchOptions,
    features: Pick<SearchFeatures, 'semantic' | 'excludeAutomations'> & {
      readonly shard?: SearchShard | undefined
    },
    provider?: EmbeddingProvider,
  ): Promise<{ lists: SearchRow[][]; notice?: string }> {
    const shard = features.shard
    const available = this.#available().filter(
      (_, position) => shard === undefined || position % shard.count === shard.index,
    )
    const embeddings =
      features.semantic && provider !== undefined && available.length > 0
        ? await provider.embed(queries).catch(() => undefined)
        : undefined
    const lists = queries.map((): SearchRow[] => [])
    for (const entry of available) {
      const index = this.#index(entry)
      if (options.after !== undefined && (index.newestActivity(undefined) ?? 0) < options.after)
        continue
      const scoped = searchScope(entry, options, features.excludeAutomations)
      if (scoped === undefined) continue
      const semantic =
        embeddings === undefined || provider === undefined
          ? []
          : index.searchWithEmbeddings(queries, scoped, provider.model, embeddings)
      queries.forEach((query, position) => {
        const rows = [...index.lexicalSearch(query, scoped), ...(semantic[position] ?? [])]
        lists[position]?.push(...rows.map((row) => this.#provenance(row, entry.source)))
      })
    }
    return {
      lists: queries.map((query, position) =>
        this.#showToolMatches(query, rankSearchRows(query, lists[position] ?? [], options.limit)),
      ),
      ...(features.semantic && embeddings === undefined ? { notice: LEXICAL_FALLBACK_NOTICE } : {}),
    }
  }

  async #search(
    query: string,
    options: SearchOptions,
    features: SearchFeatures,
    provider?: EmbeddingProvider,
  ): Promise<{ rows: SearchRow[]; sync?: SyncResult }> {
    const rows: SearchRow[] = []
    const syncResults: SyncResult[] = []
    const available = this.#available()
    // Every source uses the same provider model, so embed the query only once.
    const queryEmbedding = await embedQuery(query, features.semantic, provider, available.length)
    for (const entry of available) {
      if (!(features.lexical || features.semantic)) continue
      const index = this.#index(entry)
      if (features.sync) {
        syncResults.push(
          features.semantic && provider !== undefined
            ? await index.syncHistory(entry.history, provider, features.syncOptions)
            : index.syncLexicalHistory(entry.history),
        )
      }
      rows.push(...this.#searchSource(entry, query, options, features, provider, queryEmbedding))
    }
    return {
      // Session-level all-terms matches need not contain every term in their
      // representative row, so the term-score filter would drop them.
      rows: this.#showToolMatches(
        query,
        options.matchAll === true
          ? rows.slice(0, options.limit)
          : rankSearchRows(query, rows, options.limit),
      ),
      ...(features.sync && (features.lexical || features.semantic)
        ? { sync: combineSync(syncResults) }
        : {}),
    }
  }

  /** Tool text lives only in the history database. Long lists show it for the leading rows. */
  #showToolMatches(query: string, rows: readonly SearchRow[]): SearchRow[] {
    const shown = new Set(rows.filter(isToolMatch).slice(0, TOOL_EXCERPT_LIMIT))
    if (shown.size === 0) return [...rows]
    const calls = new Map(
      this.#available().flatMap((entry) => {
        const own = [...shown].filter(
          (row) => row.sourceId === undefined || row.sourceId === entry.source.id,
        )
        return entry.history
          .readToolCalls([...new Set(own.map((row) => row.messageId))])
          .map((call) => [call.partId, call] as const)
      }),
    )
    return rows.map((row) => {
      const call = shown.has(row) ? calls.get(row.partId) : undefined
      return call === undefined ? row : showToolMatch(row, call, query)
    })
  }

  public recent(options: SearchOptions): SearchRow[] {
    return this.#scopedSources(options)
      .flatMap(({ entry, scoped }) =>
        entry.history.recent(scoped).map((row) => this.#provenance(row, entry.source)),
      )
      .sort((a, b) => b.timeCreated - a.timeCreated || a.sessionId.localeCompare(b.sessionId))
      .slice(0, options.limit)
  }

  #searchSource(
    entry: OpenSource,
    query: string,
    options: SearchOptions,
    features: SearchFeatures,
    provider: EmbeddingProvider | undefined,
    queryEmbedding: Float32Array | undefined,
  ): SearchRow[] {
    const scoped = searchScope(entry, options, features.excludeAutomations)
    if (scoped === undefined) return []
    const index = this.#index(entry)
    const lexical = features.lexical ? index.lexicalSearch(query, scoped) : []
    const semantic =
      features.semantic && provider !== undefined
        ? index.searchWithEmbedding(query, scoped, provider.model, queryEmbedding)
        : []
    return [...lexical, ...semantic].map((row) => this.#provenance(row, entry.source))
  }

  public sessionIndex(options: SessionIndexOptions): SessionIndexRow[] {
    return this.#scopedSources(options)
      .flatMap(({ entry, scoped }) =>
        entry.history.sessionIndex(scoped).map((row) => this.#provenance(row, entry.source)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
      .slice(0, options.limit)
  }

  public read(value: string, options: ReadOptions): TranscriptWindow {
    const { entry, cursor } = this.#route(value)
    const rows =
      cursor.messageId === undefined
        ? entry.history.readWindowForSession(cursor.sessionId ?? '', options)
        : entry.history.readWindow(cursor.messageId, options)
    return this.#window(normalizeWindow(rows), entry.source)
  }

  public sessionDigest(
    value: string,
    selection: PassageSelection,
    maxPartChars: number,
  ): SessionDigest | undefined {
    const { entry, cursor } = this.#route(value)
    if (cursor.sessionId === undefined) throw new Error('session digest requires a session cursor')
    const index = this.#index(entry)
    const chat = index.sessionParts(cursor.sessionId, maxPartChars)
    if (chat.length === 0) return undefined
    const hits = new Set(selection.hitPartIds)
    const toolHits = entry.history
      .readToolCalls(index.toolCallMessageIds(selection.hitPartIds))
      .filter((call) => hits.has(call.partId))
      .map(toolCallPart)
    const parts = [...chat, ...toolHits].sort((left, right) => left.timeCreated - right.timeCreated)
    return digestSession(
      value,
      this.#sources.length > 1 ? entry.source.id : undefined,
      parts,
      selection,
    )
  }

  public newestActivity(): number | undefined {
    const times = this.#available().flatMap(
      (entry) => this.#index(entry).newestActivity(undefined) ?? [],
    )
    return times.length === 0 ? undefined : Math.max(...times)
  }

  public scanSessions(options: SessionScanOptions): SessionScanResult {
    const headers = this.#scopedSources(scanFilters(options))
      .flatMap(({ entry, scoped: local }) => {
        const filters = { ...local, sessionIds: cachedMainSessionIds(entry, true) }
        const scoped = options.directory !== undefined
        return this.#index(entry)
          .sessionHeaders(
            filters,
            scoped ? [] : options.excludeDirectories,
            scoped ? options.maxSessions : options.sessionsPerDirectory,
            options.maxSessions,
          )
          .map((header) => ({ entry, header }))
      })
      .sort((left, right) => right.header.updatedAt - left.header.updatedAt)
    const sessions: ScannedSession[] = []
    let tokens = 0
    for (const { entry, header } of headers.slice(0, options.maxSessions)) {
      const parts = this.#index(entry).digestParts(
        header.sessionId,
        options.promptSamples,
        options.digestChars,
      )
      const text = sessionDigestText(header, parts, options.digestChars)
      if (text === undefined) continue
      const cost = estimateDigestTokens(text)
      if (tokens + cost > options.maxInputTokens) {
        return { sessions, total: headers.length, continueBefore: header.updatedAt + 1 }
      }
      tokens += cost
      sessions.push({
        cursor: encodeCursor({
          version: 1,
          sessionId: header.sessionId,
          ...(this.#sources.length > 1 ? { sourceId: entry.source.id } : {}),
        }),
        title: header.title,
        directory: header.directory,
        updatedAt: header.updatedAt,
        text,
      })
    }
    return {
      sessions,
      total: headers.length,
      ...(headers.length > options.maxSessions
        ? { continueBefore: (headers[options.maxSessions - 1]?.header.updatedAt ?? 0) + 1 }
        : {}),
    }
  }

  public readContainingSession(value: string): TranscriptWindow {
    const { entry, cursor } = this.#route(value)
    if (cursor.messageId === undefined) return this.readSession(value)
    const anchor = this.read(value, { mode: 'around', limit: 1 })
    const session = this.#window(
      normalizeWindow(entry.history.readSession(anchor.sessionId)),
      entry.source,
    )
    const anchored = session.messages.find((message) => message.id === cursor.messageId)
    return anchored === undefined
      ? session
      : { ...session, anchorIndex: anchored.index, anchorCursor: anchor.anchorCursor }
  }

  public readSession(value: string): TranscriptWindow {
    const { entry, cursor } = this.#route(value)
    if (cursor.sessionId === undefined || cursor.messageId !== undefined)
      throw new Error('session_save requires a session cursor')
    return this.#window(normalizeWindow(entry.history.readSession(cursor.sessionId)), entry.source)
  }

  public warmMainSessions(): void {
    for (const entry of this.#available()) {
      cachedMainSessionIds(entry, false)
    }
  }

  #route(value: string) {
    const cursor = decodeCursor(value)
    if (cursor.sourceId !== undefined) {
      const source = this.#sources.find((item) => item.id === cursor.sourceId)
      if (source === undefined) throw new Error(`Unknown Recall source: ${cursor.sourceId}`)
      if (!sourceAvailable(source))
        throw new Error(`Recall source ${source.id} is unavailable: ${source.path}`)
      const entry = this.#entry(source)
      if (entry.history.containsCursor(cursor)) return { entry, cursor }
      const fallback = this.#available().filter(
        (candidate) =>
          candidate.source.id !== source.id && candidate.history.containsCursor(cursor),
      )
      if (fallback.length === 1 && fallback[0] !== undefined) {
        return { entry: fallback[0], cursor: { ...cursor, sourceId: fallback[0].source.id } }
      }
      return { entry, cursor }
    }
    const matches = this.#available().filter((entry) => entry.history.containsCursor(cursor))
    if (matches.length > 1)
      throw new Error(
        `Ambiguous history cursor ${value}. Use one of: ${matches.map((entry) => encodeCursor({ ...cursor, sourceId: entry.source.id })).join(', ')}`,
      )
    const matched = matches[0]
    if (matched === undefined)
      throw new Error(`History cursor not found in available sources: ${value}`)
    return { entry: matched, cursor }
  }

  #available(): OpenSource[] {
    // An offline source is not an empty source: never open or prune its sidecar.
    return this.#sources.filter(sourceAvailable).map((source) => this.#entry(source))
  }

  #scopedSources<T extends SessionScope>(options: T): { entry: OpenSource; scoped: T }[] {
    return this.#available().flatMap((entry) => {
      const scoped = scopedOptions(options, entry.source.id)
      return scoped === undefined ? [] : [{ entry, scoped }]
    })
  }

  #entry(source: ResolvedSource): OpenSource {
    const existing = this.#open.get(source.id)
    if (existing !== undefined) return existing
    const entry = { source, history: new HistoryDatabase(source.path) }
    this.#open.set(source.id, entry)
    return entry
  }

  #index(entry: OpenSource): RecallSidecarIndex {
    if (entry.sidecar !== undefined) return entry.sidecar
    const index = new RecallSidecarIndex(entry.source.indexPath)
    try {
      index.bindSource(entry.source.path)
    } catch (error) {
      index.close()
      throw error
    }
    entry.sidecar = index
    return index
  }

  #provenance<T extends { readonly sourceId?: string }>(row: T, source: ResolvedSource): T {
    return this.#sources.length > 1 ? { ...row, sourceId: source.id } : row
  }

  #window(window: TranscriptWindow, source: ResolvedSource): TranscriptWindow {
    if (this.#sources.length === 1) return window
    return {
      ...window,
      sourceId: source.id,
      anchorCursor: qualifyCursor(window.anchorCursor, source.id),
      ...(window.previousCursor === undefined
        ? {}
        : { previousCursor: qualifyCursor(window.previousCursor, source.id) }),
      ...(window.nextCursor === undefined
        ? {}
        : { nextCursor: qualifyCursor(window.nextCursor, source.id) }),
      messages: window.messages.map((message) => ({ ...message, sourceId: source.id })),
    }
  }
}

async function embedQuery(
  query: string,
  semantic: boolean,
  provider: EmbeddingProvider | undefined,
  sourceCount: number,
): Promise<Float32Array | undefined> {
  if (!semantic || provider === undefined || sourceCount === 0) return undefined
  const [embedding] = await provider.embed([query])
  return embedding
}

function scopedOptions<T extends SessionScope>(options: T, sourceId: string): T | undefined {
  const only =
    options.onlySessionId === undefined
      ? undefined
      : sourceLocalSessionId(options.onlySessionId, sourceId)
  if (options.onlySessionId !== undefined && only === undefined) return undefined
  return {
    ...options,
    ...(options.excludeSessionIds === undefined
      ? {}
      : {
          excludeSessionIds: options.excludeSessionIds.flatMap(
            (value) => sourceLocalSessionId(value, sourceId) ?? [],
          ),
        }),
    ...(only === undefined ? {} : { onlySessionId: only }),
  }
}

function cachedMainSessionIds(
  entry: OpenSource,
  excludeAutomations: boolean | undefined,
): readonly string[] {
  const now = Date.now()
  const key = excludeAutomations ? 'mainIdsNoAutomations' : 'mainIds'
  const cached = entry[key]
  if (cached !== undefined && cached.expiresAt > now) return cached.ids
  const ids = entry.history.mainSessionIds(excludeAutomations)
  entry[key] = { ids, expiresAt: now + MAIN_SESSION_IDS_TTL_MS }
  return ids
}

function searchScope(
  entry: OpenSource,
  options: SearchOptions,
  excludeAutomations: boolean | undefined,
): SearchOptions | undefined {
  const scoped = scopedOptions(options, entry.source.id)
  if (scoped === undefined || !options.excludeSubagents) return scoped
  return { ...scoped, sessionIds: cachedMainSessionIds(entry, excludeAutomations) }
}

function scanFilters(options: SessionScanOptions): SearchOptions {
  return {
    limit: options.maxSessions,
    ...(options.after === undefined ? {} : { after: options.after }),
    ...(options.before === undefined ? {} : { before: options.before }),
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    ...(options.excludeSessionIds === undefined
      ? {}
      : { excludeSessionIds: options.excludeSessionIds }),
    ...(options.onlySessionId === undefined ? {} : { onlySessionId: options.onlySessionId }),
  }
}

function sourceLocalSessionId(value: string, sourceId: string): string | undefined {
  if (!value.includes('::')) return value
  const cursor = decodeCursor(value)
  return cursor.sourceId === sourceId ? cursor.sessionId : undefined
}

function combineSync(results: readonly SyncResult[]): SyncResult {
  return {
    elapsedMs: results.reduce((total, result) => total + result.elapsedMs, 0),
    indexedRows: results.reduce((total, result) => total + result.indexedRows, 0),
    deletedRows: results.reduce((total, result) => total + result.deletedRows, 0),
    lockAcquired: results.every((result) => result.lockAcquired),
  }
}

interface CandidateRecord {
  readonly index: RecallSidecarIndex
  readonly sessionId: string
  readonly userId: string
  readonly directory: string
  readonly time: number
  readonly prompt: string
  assistantId?: string
  assistant?: string
  uSem: number
  aSem: number
  uLex: number
  aLex: number
}

const SITUATION_WINDOW_MS = 180 * 86_400_000

function finalizeCandidates(
  candidates: ReadonlyMap<string, CandidateRecord>,
  embeddings: PromptQueryEmbeddings,
): PromptExampleCandidate[] {
  const result: PromptExampleCandidate[] = []
  for (const [key, item] of candidates) {
    const uSem =
      item.uSem > 0 || embeddings.userVectors.length === 0
        ? item.uSem
        : item.index.maxEmbeddingSimilarity(embeddings.model, item.userId, embeddings.userVectors)
    const aSem =
      item.aSem > 0 || !item.assistantId || embeddings.situationVectors.length === 0
        ? item.aSem
        : item.index.maxEmbeddingSimilarity(
            embeddings.model,
            item.assistantId,
            embeddings.situationVectors,
          )
    result.push({
      key,
      sessionId: item.sessionId,
      directory: item.directory,
      time: item.time,
      prompt: item.prompt,
      ...(item.assistant ? { assistant: item.assistant } : {}),
      uSem,
      aSem,
      uLex: item.uLex,
      aLex: item.aLex,
    })
  }
  return result
}

function recordCandidate(
  map: Map<string, CandidateRecord>,
  key: string,
  entry: Omit<CandidateRecord, 'uSem' | 'aSem' | 'uLex' | 'aLex'>,
  scores: {
    readonly uSem?: number
    readonly aSem?: number
    readonly uLex?: number
    readonly aLex?: number
  },
): void {
  const existing = map.get(key)
  if (!existing) {
    map.set(key, {
      ...entry,
      uSem: scores.uSem ?? 0,
      aSem: scores.aSem ?? 0,
      uLex: scores.uLex ?? 0,
      aLex: scores.aLex ?? 0,
    })
    return
  }
  if (existing.assistantId === undefined && entry.assistantId !== undefined) {
    existing.assistantId = entry.assistantId
  }
  if (existing.assistant === undefined && entry.assistant !== undefined) {
    existing.assistant = entry.assistant
  }
  existing.uSem = Math.max(existing.uSem, scores.uSem ?? 0)
  existing.aSem = Math.max(existing.aSem, scores.aSem ?? 0)
  existing.uLex = Math.max(existing.uLex, scores.uLex ?? 0)
  existing.aLex = Math.max(existing.aLex, scores.aLex ?? 0)
}

function isSkippableCandidateRow(row: SearchRow): boolean {
  return row.source === 'session-title' || automationDirectory.test(`${row.directory}/`)
}

function addUserCandidateRow(
  entry: OpenSource,
  index: RecallSidecarIndex,
  row: SearchRow,
  isLex: boolean,
  prefixLow: string,
  include: ((prompt: string) => boolean) | undefined,
  target: Map<string, CandidateRecord>,
): void {
  if (row.role !== 'user' || isSkippableCandidateRow(row)) return
  const raw = entry.history.humanPrompt(row.messageId)
  if (!raw || (include && !include(raw))) return
  const prompt = exampleText(raw)
  if (!prompt) return
  const key = `${entry.source.id}:${row.sessionId}:${row.messageId}`
  const exactPrefix = prefixLow.length > 0 && prompt.toLowerCase().startsWith(prefixLow) ? 0.25 : 0
  const scores = isLex ? { uLex: row.score ?? 0.5 } : { uSem: (row.score ?? 0) + exactPrefix }
  const existing = target.get(key)
  if (existing) {
    recordCandidate(target, key, existing, scores)
    return
  }
  const prev = entry.history.precedingAssistant(row.sessionId, row.messageId)
  const assistant = prev ? compactAssistantContext(prev.text) : undefined
  recordCandidate(
    target,
    key,
    {
      index,
      sessionId: `${entry.source.id}:${row.sessionId}`,
      userId: row.messageId,
      directory: row.directory,
      time: row.timeCreated,
      prompt,
      ...(prev ? { assistantId: prev.id } : {}),
      ...(assistant ? { assistant } : {}),
    },
    scores,
  )
}

function collectUserCandidates(
  entry: OpenSource,
  index: RecallSidecarIndex,
  prefix: string,
  embeddings: PromptQueryEmbeddings,
  scoped: SearchOptions,
  include: ((prompt: string) => boolean) | undefined,
  target: Map<string, CandidateRecord>,
): void {
  const semHits = index
    .searchWithEmbeddings(
      embeddings.userQueries,
      { ...scoped, limit: 30, role: 'user' },
      embeddings.model,
      embeddings.userVectors,
    )
    .flatMap((rows) => rows.slice(0, 25))
  const prefixLow = prefix.toLowerCase()
  for (const row of semHits)
    addUserCandidateRow(entry, index, row, false, prefixLow, include, target)
}

function collectLexicalCandidates(
  entry: OpenSource,
  index: RecallSidecarIndex,
  prefix: string,
  scoped: SearchOptions,
  include: ((prompt: string) => boolean) | undefined,
  target: Map<string, CandidateRecord>,
): void {
  const lexHits = [
    ...index.lexicalUserPrefix(prefix, { ...scoped, limit: 15 }),
    ...index.lexicalRoleParts(distinctiveTerms(prefix, 5), 'user', { ...scoped, limit: 15 }),
  ]
  const prefixLow = prefix.toLowerCase()
  for (const row of lexHits)
    addUserCandidateRow(entry, index, row, true, prefixLow, include, target)
}

function addSituationCandidateRow(
  entry: OpenSource,
  index: RecallSidecarIndex,
  row: SearchRow,
  seenAssistant: Set<string>,
  include: ((prompt: string) => boolean) | undefined,
  target: Map<string, CandidateRecord>,
): boolean {
  if ((row.score ?? 0) < 0.42 || isSkippableCandidateRow(row)) return false
  const messageKey = `${row.sessionId}:${row.messageId}`
  if (seenAssistant.has(messageKey)) return false
  seenAssistant.add(messageKey)
  const pair = entry.history.followingTurnPair(row.sessionId, row.messageId)
  if (!pair || (include && !include(pair.prompt))) return false
  const prompt = exampleText(pair.prompt)
  if (!prompt) return false
  const assistant = compactAssistantContext(pair.assistantText)
  const key = `${entry.source.id}:${row.sessionId}:${pair.userId}`
  recordCandidate(
    target,
    key,
    {
      index,
      sessionId: `${entry.source.id}:${row.sessionId}`,
      userId: pair.userId,
      directory: row.directory,
      time: row.timeCreated,
      prompt,
      ...(pair.assistantId ? { assistantId: pair.assistantId } : {}),
      ...(assistant ? { assistant } : {}),
    },
    { aSem: (row.score ?? 0) * (pair.isFinal ? 1 : 0.85) },
  )
  return true
}

function collectSituationCandidates(
  entry: OpenSource,
  index: RecallSidecarIndex,
  embeddings: PromptQueryEmbeddings,
  scoped: SearchOptions,
  include: ((prompt: string) => boolean) | undefined,
  target: Map<string, CandidateRecord>,
): void {
  const after = (scoped.before ?? Date.now()) - SITUATION_WINDOW_MS
  if ((index.newestActivity(undefined) ?? 0) < after) return
  const lists = index.searchWithEmbeddings(
    embeddings.situationQueries,
    { ...scoped, after, limit: 30, role: 'assistant' },
    embeddings.model,
    embeddings.situationVectors,
  )
  const seenAssistant = new Set<string>()
  let collected = 0
  for (const row of lists.flatMap((rows) => rows.slice(0, 20))) {
    if (!addSituationCandidateRow(entry, index, row, seenAssistant, include, target)) continue
    collected += 1
    if (collected >= 24) return
  }
}
