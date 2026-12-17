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
import type { PromptExample } from './prompt-example.js'
import { estimateDigestTokens, type ScannedSession, sessionDigestText } from './scan.js'
import { rankSearchRows } from './search.js'
import { RecallSidecarIndex, type SyncOptions, type SyncResult } from './sidecar.js'
import {
  type ResolvedSource,
  resolveSources,
  type SourceOptions,
  sourceAvailable,
} from './sources.js'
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

  public async promptExamples(
    prefix: string,
    sessionID: string,
    provider: EmbeddingProvider,
    context: {
      readonly directory?: string | undefined
      readonly situation?: string | undefined
    } = {},
  ): Promise<PromptExample[]> {
    const trimmedPrefix = prefix.trim()
    const situationTail = (context.situation ?? '').replaceAll(/\s+/gu, ' ').trim().slice(-256)
    const hasSituation = situationTail.length >= 24
    const available = trimmedPrefix || hasSituation ? this.#available() : []
    if (available.length === 0) return []
    const { prefixVector, situationVector } = await embedPromptInputs(
      trimmedPrefix,
      hasSituation ? situationTail : '',
      provider,
    )
    const now = Date.now()
    const baseOptions: SearchOptions = {
      limit: 40,
      excludeSubagents: true,
      excludeSessionIds: [sessionID],
      before: now - 30_000,
      keywordBoost: false,
    }
    const score = makeExampleScorer(trimmedPrefix.toLowerCase(), context.directory, now)
    const prefixScored = new Map<string, number>()
    const situationScored = new Map<string, number>()
    for (const entry of available) {
      const scoped = searchScope(entry, baseOptions, true)
      if (scoped === undefined) continue
      const index = this.#index(entry)
      if (trimmedPrefix) {
        collectPrefixExamples(
          entry,
          index,
          trimmedPrefix,
          scoped,
          provider.model,
          prefixVector,
          score,
          prefixScored,
        )
      }
      if (situationVector !== undefined) {
        collectSituationExamples(
          entry,
          index,
          situationTail,
          scoped,
          provider.model,
          situationVector,
          score,
          situationScored,
        )
      }
    }
    return mergePromptExamples(prefixScored, situationScored)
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
        rankSearchRows(query, lists[position] ?? [], options.limit),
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
      rows:
        options.matchAll === true
          ? rows.slice(0, options.limit)
          : rankSearchRows(query, rows, options.limit),
      ...(features.sync && (features.lexical || features.semantic)
        ? { sync: combineSync(syncResults) }
        : {}),
    }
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
    const parts = this.#index(entry).sessionParts(cursor.sessionId, maxPartChars)
    if (parts.length === 0) return undefined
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

type ExampleScorer = (
  prompt: string,
  base: number,
  directory: string,
  timeCreated: number,
) => number

function makeExampleScorer(
  prefixLow: string,
  targetDirectory: string | undefined,
  now: number,
): ExampleScorer {
  return (prompt, base, directory, timeCreated) => {
    const exactPrefix = prefixLow.length > 0 && prompt.toLowerCase().startsWith(prefixLow) ? 0.3 : 0
    const sameDir = targetDirectory !== undefined && directory === targetDirectory ? 0.08 : 0
    const ageDays = Math.max(0, (now - timeCreated) / 86_400_000)
    return base + exactPrefix + sameDir + 0.06 * Math.exp(-ageDays / 30)
  }
}

function recordExample(map: Map<string, number>, prompt: string, score: number): void {
  const existing = map.get(prompt)
  if (existing === undefined || score > existing) map.set(prompt, score)
}

async function embedPromptInputs(
  prefix: string,
  situationTail: string,
  provider: EmbeddingProvider,
): Promise<{
  readonly prefixVector: Float32Array | undefined
  readonly situationVector: Float32Array | undefined
}> {
  const texts = [...(prefix ? [prefix] : []), ...(situationTail ? [situationTail] : [])]
  const vectors = await provider.embed(texts).catch((error: unknown) => {
    throw new Error(LEXICAL_FALLBACK_NOTICE, { cause: error })
  })
  return {
    prefixVector: prefix ? vectors[0] : undefined,
    situationVector: situationTail ? vectors[prefix ? 1 : 0] : undefined,
  }
}

const SITUATION_WINDOW_MS = 90 * 86_400_000

function collectPrefixExamples(
  entry: OpenSource,
  index: RecallSidecarIndex,
  prefix: string,
  scoped: SearchOptions,
  model: string,
  vector: Float32Array | undefined,
  score: ExampleScorer,
  target: Map<string, number>,
): void {
  const vecRows =
    vector === undefined
      ? []
      : index.searchWithEmbedding(prefix, { ...scoped, role: 'user' }, model, vector).slice(0, 25)
  const lexRows = index.lexicalUserPrefix(prefix, { ...scoped, limit: 15 })
  for (const row of [...vecRows, ...lexRows]) {
    if (
      row.role !== 'user' ||
      row.source === 'session-title' ||
      automationDirectory.test(`${row.directory}/`)
    )
      continue
    const prompt = entry.history.humanPrompt(row.messageId)
    if (prompt)
      recordExample(target, prompt, score(prompt, row.score ?? 0.5, row.directory, row.timeCreated))
  }
}

function collectSituationExamples(
  entry: OpenSource,
  index: RecallSidecarIndex,
  situationTail: string,
  scoped: SearchOptions,
  model: string,
  vector: Float32Array,
  score: ExampleScorer,
  target: Map<string, number>,
): void {
  const after = (scoped.before ?? Date.now()) - SITUATION_WINDOW_MS
  if ((index.newestActivity(undefined) ?? 0) < after) return
  const rows = index
    .searchWithEmbedding(
      situationTail,
      { ...scoped, after, limit: 20, role: 'assistant' },
      model,
      vector,
    )
    .slice(0, 15)
  let collected = 0
  for (const row of rows) {
    if (
      (row.score ?? 0) < 0.45 ||
      row.source === 'session-title' ||
      automationDirectory.test(`${row.directory}/`)
    )
      continue
    const prompt = entry.history.followingHumanPrompt(row.sessionId, row.messageId)
    if (!prompt) continue
    recordExample(target, prompt, score(prompt, row.score ?? 0, row.directory, row.timeCreated))
    collected += 1
    if (collected >= 8) break
  }
}

function mergePromptExamples(
  prefixScored: ReadonlyMap<string, number>,
  situationScored: ReadonlyMap<string, number>,
): PromptExample[] {
  const topPrefix = [...prefixScored.entries()].sort((left, right) => right[1] - left[1])
  const topSituation = [...situationScored.entries()].sort((left, right) => right[1] - left[1])
  const ordered = [
    ...topPrefix.slice(0, 7).map(([prompt]) => prompt),
    ...topSituation.map(([prompt]) => prompt),
    ...topPrefix.slice(7).map(([prompt]) => prompt),
  ]
  const seen = new Set<string>()
  const examples: PromptExample[] = []
  for (const prompt of ordered) {
    if (examples.length >= 10) break
    if (seen.has(prompt)) continue
    seen.add(prompt)
    examples.push({ prompt: prompt.slice(0, 400) })
  }
  return examples
}
