import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

import { loadConfig } from './config.js'
import type {
  HistoryDatabase,
  HistoryEventCursor,
  IndexSourceRow,
  SearchOptions,
  SearchRow,
} from './db.js'
import type { EmbeddingProvider } from './embedding.js'
import {
  type DigestParts,
  type Filters,
  LexicalIndex,
  prepareSessionFilter,
  type SessionHeader,
} from './lexical-index.js'
import type { SessionPart } from './passages.js'
import { Database, type SqliteBindValue } from './sqlite.js'
import { ToolInputIndex } from './tool-input-index.js'

const INDEX_SCHEMA_VERSION = '3'

function eventCursorKey(
  lane: 'lexical' | 'semantic',
  field: 'rowid' | 'event_id' | 'updated_at',
): string {
  return `event_cursor_v${INDEX_SCHEMA_VERSION}_${lane}_${field}`
}
const SYNC_OVERLAP_MS = 30 * 60 * 1000
const SYNC_BATCH_SIZE = 64
const MAX_INDEX_TEXT_CHARS = 256
const SEMANTIC_CANDIDATE_LIMIT = 80
const LOCK_TTL_MS = 60_000
const TOOL_INPUT_SYNC_BUDGET_MS = 1_500
const TOOL_INPUTS_SEEDED_KEY = 'tool_inputs_seeded_v1'
const MAX_KEYWORD_BOOST = 0.2
const WHITESPACE_REGEX = /\s+/u

export interface SyncResult {
  readonly elapsedMs: number
  readonly indexedRows: number
  readonly deletedRows: number
  readonly lockAcquired: boolean
}

export interface SyncOptions {
  readonly onProgress?: (progress: {
    readonly processedRows: number
    readonly totalRows: number
    readonly indexedRows: number
  }) => void
}

function enableWal(db: Database): void {
  const deadline = Date.now() + 5000
  const wait = new Int32Array(new SharedArrayBuffer(4))
  // Concurrent first opens can fail this journal transition without invoking SQLite's busy handler.
  for (;;) {
    try {
      db.exec('pragma journal_mode = wal')
      return
    } catch (error) {
      if (
        !(error instanceof Error && 'errcode' in error) ||
        error.errcode !== 5 ||
        Date.now() >= deadline
      ) {
        throw error
      }
      Atomics.wait(wait, 0, 0, 10)
    }
  }
}

export class RecallSidecarIndex {
  readonly #db: Database
  readonly #owner = randomUUID()
  readonly #lexical: LexicalIndex
  readonly #toolInputs: ToolInputIndex
  #syncActive = false

  public constructor(path = defaultSidecarPath()) {
    ensureParentDirectory(path)
    this.#db = new Database(path, { vectors: true })
    enableWal(this.#db)
    this.#db.exec('pragma busy_timeout = 2500')
    this.#db.exec('pragma mmap_size = 536870912')
    this.#db.exec(`
      create table if not exists metadata (
        key text primary key,
        value text not null
      );
      create table if not exists sync_lock (
        name text primary key,
        owner text not null,
        expires_at integer not null
      );
      create table if not exists chunk (
        chunk_id text primary key,
        session_id text not null,
        session_title text not null,
        directory text not null,
        message_id text not null,
        part_id text not null unique,
        role text not null,
          time_created integer not null,
          source_updated integer not null,
          text text not null,
          source text not null default 'text',
          content_hash text not null,
        model text not null,
        dims integer not null,
        embedding blob not null
      );
      create index if not exists chunk_time_created_idx on chunk(time_created);
      create index if not exists chunk_source_updated_idx on chunk(source_updated);
      create index if not exists chunk_message_id_idx on chunk(message_id);
      create index if not exists chunk_session_id_idx on chunk(session_id);
      create index if not exists chunk_role_idx on chunk(role);
    `)
    this.#ensureSourceColumn()
    this.#setMetadata('schema_version', INDEX_SCHEMA_VERSION)
    this.#lexical = new LexicalIndex(this.#db)
    this.#toolInputs = new ToolInputIndex(this.#db)
  }

  public close(): void {
    this.#db.close()
  }

  /** One physical sidecar belongs to one source, including across independent host processes. */
  public bindSource(identity: string): void {
    this.#db.transaction(() => {
      const existing = this.#getMetadata('source_identity')
      if (existing !== undefined && existing !== identity) {
        throw new Error(
          `Recall sidecar belongs to a different source: ${existing}; requested ${identity}`,
        )
      }
      if (existing === undefined) {
        const active = this.#db
          .query('select owner from sync_lock where expires_at > ?')
          .get(Date.now())
        if (active !== null)
          throw new Error(
            'Recall sidecar is being synced by an older unbound worker; retry after it finishes',
          )
        // Old indexes have no trustworthy source identity and may contain mixed history.
        this.#lexical.sync([], [])
        this.#toolInputs.clear()
        this.#db.exec("delete from chunk; delete from metadata where key != 'schema_version'")
        this.#setMetadata('source_identity', identity)
      }
    }, true)()
  }

  public async sync(
    sourceRows: (since: number | undefined) => readonly IndexSourceRow[],
    provider: EmbeddingProvider,
    sourcePartIds?: () => readonly string[],
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    const start = performance.now()

    if (!this.#acquireLock()) {
      return {
        elapsedMs: performance.now() - start,
        indexedRows: 0,
        deletedRows: 0,
        lockAcquired: false,
      }
    }

    let indexedRows = 0
    let deletedRows = 0

    try {
      const lastSynced = this.#getNumberMetadata('last_source_updated')
      // Force a full lexical backfill when the FTS5 tables are empty on an
      // otherwise-populated sidecar. Happens once per DB after upgrading from
      // the legacy semantic-only schema.
      const needsLexicalBackfill = !this.#lexical.hasIndexedRows() && this.hasIndexedChunks()
      const since =
        lastSynced === undefined || needsLexicalBackfill
          ? undefined
          : Math.max(0, lastSynced - SYNC_OVERLAP_MS)
      const rows = sourceRows(since)
      let maxUpdated = lastSynced ?? 0

      for (let index = 0; index < rows.length; index += SYNC_BATCH_SIZE) {
        const batch = rows.slice(index, index + SYNC_BATCH_SIZE)
        indexedRows += await this.#syncBatch(batch, provider)
        maxUpdated = maxSourceUpdated(batch, maxUpdated)
        // A killed worker must resume after its last completed embedding batch,
        // rather than restarting the entire backlog on the next search.
        this.#setMetadata('last_source_updated', String(maxUpdated))
        options.onProgress?.({
          processedRows: Math.min(index + batch.length, rows.length),
          totalRows: rows.length,
          indexedRows,
        })
      }

      // Rebuilding a session-level FTS document per embedding batch becomes
      // quadratic for large sessions. Apply all lexical changes in one pass.
      this.#lexical.sync(rows, undefined)

      if (sourcePartIds !== undefined) {
        const ids = sourcePartIds()
        deletedRows = this.#deleteStaleChunks(ids)
        this.#lexical.sync([], ids)
      }

      this.#setMetadata('last_source_updated', String(maxUpdated))
      this.#setMetadata('embedding_model', provider.model)
      return { elapsedMs: performance.now() - start, indexedRows, deletedRows, lockAcquired: true }
    } finally {
      this.#releaseLock()
    }
  }

  public async syncHistory(
    history: HistoryDatabase,
    provider: EmbeddingProvider,
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    const start = performance.now()
    if (!this.#acquireLock()) {
      return emptySyncResult(start)
    }

    let indexedRows = 0
    let deletedRows = 0
    let lockLost = false
    const lockHeartbeat = setInterval(() => {
      try {
        lockLost ||= !this.#refreshLock()
      } catch {
        lockLost = true
      }
    }, LOCK_TTL_MS / 3)
    lockHeartbeat.unref()
    try {
      const modelChanged = this.#getMetadata('embedding_model') !== provider.model
      const cursor = modelChanged ? undefined : this.#getEventCursor('semantic')
      const changes = history.readIndexChanges(cursor)
      if (changes.mode === 'legacy') {
        const result = await this.#syncHistoryLegacy(
          history,
          provider,
          options,
          start,
          modelChanged,
          () => lockLost || !this.#refreshLock(),
        )
        return this.#withToolInputs(result, history, start, () => lockLost)
      }

      for (let index = 0; index < changes.rows.length; index += SYNC_BATCH_SIZE) {
        const batch = changes.rows.slice(index, index + SYNC_BATCH_SIZE)
        indexedRows += await this.#syncBatch(batch, provider, () => lockLost)
        if (lockLost || !this.#refreshLock()) {
          throw new Error('Recall sidecar synchronization lock expired')
        }
        options.onProgress?.({
          processedRows: Math.min(index + batch.length, changes.rows.length),
          totalRows: changes.rows.length,
          indexedRows,
        })
      }

      const sessionIds =
        changes.mode === 'full'
          ? changes.sessionIds
          : this.#includeDeletedSessionIds(history, changes.sessionIds)
      const partIds = indexablePartIds(changes.rows)
      this.#withOwnedLock(() => {
        deletedRows =
          changes.mode === 'full'
            ? this.#deleteStaleChunks(partIds)
            : this.#deleteStaleChunksForSessions(sessionIds, partIds)
        if (changes.mode === 'full') {
          this.#lexical.sync(changes.rows, partIds)
        } else {
          this.#lexical.reconcileSessions(changes.rows, sessionIds)
        }
        if (changes.cursor !== undefined) {
          this.#setEventCursors(changes.cursor)
        }
        this.#queueToolInputs(history, changes.rows, sessionIds)
        this.#setMetadata('embedding_model', provider.model)
      }, lockLost)
      return this.#withToolInputs({ indexedRows, deletedRows }, history, start, () => lockLost)
    } finally {
      clearInterval(lockHeartbeat)
      this.#releaseLock()
    }
  }

  // LexicalIndex owns nested transactions, so the semantic path keeps its sync
  // steps explicit instead of wrapping the whole method in another transaction.
  public syncLexicalOnly(
    sourceRows: (since: number | undefined) => readonly IndexSourceRow[],
    sourcePartIds?: () => readonly string[],
  ): { indexedRows: number; deletedRows: number; lockAcquired: boolean } {
    if (!this.#acquireLock()) {
      return { indexedRows: 0, deletedRows: 0, lockAcquired: false }
    }
    try {
      const lastSynced = this.#getNumberMetadata('last_lexical_synced')
      const needsBackfill = !this.#lexical.hasIndexedRows()
      const since =
        lastSynced === undefined || needsBackfill
          ? undefined
          : Math.max(0, lastSynced - SYNC_OVERLAP_MS)
      const rows = sourceRows(since)
      const { indexedRows } = this.#lexical.sync(rows, undefined)
      let deletedRows = 0
      if (sourcePartIds !== undefined) {
        const ids = sourcePartIds()
        const result = this.#lexical.sync([], ids)
        deletedRows = result.deletedRows
      }
      const maxUpdated = maxSourceUpdated(rows, lastSynced ?? 0)
      this.#setMetadata('last_lexical_synced', String(maxUpdated))
      return { indexedRows, deletedRows, lockAcquired: true }
    } finally {
      this.#releaseLock()
    }
  }

  public syncLexicalHistory(history: HistoryDatabase, sourcePath?: string): SyncResult {
    const start = performance.now()
    const fingerprint = sourcePath === undefined ? undefined : sourceFileFingerprint(sourcePath)
    if (
      fingerprint !== undefined &&
      this.#lexical.hasIndexedRows() &&
      this.#toolInputsCurrent() &&
      this.#getMetadata(LEXICAL_FINGERPRINT_KEY) === fingerprint
    ) {
      return {
        elapsedMs: performance.now() - start,
        indexedRows: 0,
        deletedRows: 0,
        lockAcquired: true,
      }
    }
    if (!this.#acquireLock()) {
      return emptySyncResult(start)
    }

    let lockLost = false
    const lockHeartbeat = setInterval(() => {
      try {
        lockLost ||= !this.#refreshLock()
      } catch {
        lockLost = true
      }
    }, LOCK_TTL_MS / 3)
    lockHeartbeat.unref()
    try {
      const changes = history.readIndexChanges(this.#getEventCursor('lexical'))
      if (changes.mode === 'legacy') {
        const result = this.#syncLexicalHistoryLegacy(
          history,
          () => lockLost || !this.#refreshLock(),
        )
        if (fingerprint !== undefined) this.#setMetadata(LEXICAL_FINGERPRINT_KEY, fingerprint)
        return this.#withToolInputs(result, history, start, () => lockLost)
      }

      const sessionIds =
        changes.mode === 'full'
          ? changes.sessionIds
          : this.#includeDeletedLexicalSessionIds(history, changes.sessionIds)
      const partIds = indexablePartIds(changes.rows)
      const result = this.#withOwnedLock(() => {
        const reconciled =
          changes.mode === 'full'
            ? this.#lexical.sync(changes.rows, partIds)
            : this.#lexical.reconcileSessions(changes.rows, sessionIds)
        if (changes.cursor !== undefined) {
          this.#setEventCursor('lexical', changes.cursor)
        }
        this.#queueToolInputs(history, changes.rows, sessionIds)
        if (fingerprint !== undefined) this.#setMetadata(LEXICAL_FINGERPRINT_KEY, fingerprint)
        return reconciled
      }, lockLost)
      return this.#withToolInputs(result, history, start, () => lockLost)
    } finally {
      clearInterval(lockHeartbeat)
      this.#releaseLock()
    }
  }

  #toolInputsCurrent(): boolean {
    return (
      this.#getMetadata(TOOL_INPUTS_SEEDED_KEY) !== undefined &&
      this.#toolInputs.nextQueued() === undefined
    )
  }

  #queueToolInputs(
    history: HistoryDatabase,
    rows: readonly IndexSourceRow[],
    sessionIds: readonly string[],
  ): void {
    const sourceSessionIds = new Set(history.readSessionIds())
    const removed = this.#toolInputs.indexedSessionIds().filter((id) => !sourceSessionIds.has(id))
    const seeded = this.#getMetadata(TOOL_INPUTS_SEEDED_KEY) !== undefined
    this.#toolInputs.enqueue(
      new Set([
        ...(seeded ? [] : sourceSessionIds),
        ...rows.map((row) => row.sessionId),
        ...sessionIds,
        ...removed,
      ]),
    )
    this.#setMetadata(TOOL_INPUTS_SEEDED_KEY, 'true')
  }

  /** Works through queued sessions for a bounded time, so the first backfill never blocks a search. */
  #withToolInputs(
    synced: { readonly indexedRows: number; readonly deletedRows: number },
    history: HistoryDatabase,
    start: number,
    lockWasLost: () => boolean,
  ): SyncResult {
    const deadline = performance.now() + TOOL_INPUT_SYNC_BUDGET_MS
    let { indexedRows, deletedRows } = synced
    for (
      let sessionId = this.#toolInputs.nextQueued();
      sessionId !== undefined && performance.now() < deadline;
      sessionId = this.#toolInputs.nextQueued()
    ) {
      const id = sessionId
      const calls = history.readToolCalls(id)
      const result = this.#withOwnedLock(
        () => this.#toolInputs.reconcileSession(id, calls),
        lockWasLost(),
      )
      indexedRows += result.indexedRows
      deletedRows += result.deletedRows
    }
    return { elapsedMs: performance.now() - start, indexedRows, deletedRows, lockAcquired: true }
  }

  public warmChunkPages(): void {
    this.#db
      .query<{ readonly total: number }, []>('select sum(length(embedding)) as total from chunk')
      .get()
  }

  public lexicalSearch(query: string, options: SearchOptions): SearchRow[] {
    return [...this.#lexical.search(query, options), ...this.#toolInputs.search(query, options)]
  }

  public lexicalUserPrefix(query: string, options: SearchOptions): SearchRow[] {
    return this.#lexical.searchUserPrefix(query, options)
  }

  public sessionParts(sessionId: string, maxChars: number): SessionPart[] {
    return this.#lexical.sessionParts(sessionId, maxChars)
  }

  public toolInputParts(partIds: readonly string[], maxChars: number): SessionPart[] {
    return this.#toolInputs.parts(partIds, maxChars)
  }

  public newestActivity(excludeSessionId: string | undefined): number | undefined {
    return this.#lexical.newestActivity(excludeSessionId)
  }

  public sessionHeaders(
    filters: Filters,
    excludeDirectories: readonly string[],
    perDirectory: number,
    limit: number,
  ): SessionHeader[] {
    return this.#lexical.sessionHeaders(filters, excludeDirectories, perDirectory, limit)
  }

  public digestParts(sessionId: string, samples: number, maxChars: number): DigestParts {
    return this.#lexical.digestParts(sessionId, samples, maxChars)
  }

  public hasLexicalIndex(): boolean {
    return this.#lexical.hasIndexedRows()
  }

  public async search(
    query: string,
    options: SearchOptions,
    provider: EmbeddingProvider,
  ): Promise<SearchRow[]> {
    const [queryEmbedding] = await provider.embed([query])

    return this.searchWithEmbedding(query, options, provider.model, queryEmbedding)
  }

  public searchWithEmbedding(
    query: string,
    options: SearchOptions,
    model: string,
    queryEmbedding: Float32Array | undefined,
  ): SearchRow[] {
    if (queryEmbedding === undefined) {
      return []
    }

    const useBoost = options.keywordBoost !== false
    if (useBoost) {
      const terms = tokenizeQuery(query)
      this.#db.scalar('recall_keyword_boost', (text) =>
        terms.length === 0 ? 0 : (matchedTermCount(text, terms) / terms.length) * MAX_KEYWORD_BOOST,
      )
    }
    const scoreExpr = useBoost
      ? 'coalesce(1 - vec_distance_cosine(embedding, ?), 0) + recall_keyword_boost(text)'
      : 'coalesce(1 - vec_distance_cosine(embedding, ?), 0)'
    const filter = chunkFilter(this.#db, options, model, queryEmbedding.length)
    return this.#db
      .query<SearchRow>(`
        with candidates as materialized (
          select rowid,
            ${scoreExpr} as score,
            time_created
          from chunk
          where ${filter.sql}
          order by score desc, time_created desc, rowid
          limit ?
        )
        select c.session_id as sessionId, c.session_title as sessionTitle,
          c.directory, c.message_id as messageId, c.part_id as partId,
          c.role, c.time_created as timeCreated, c.text,
          coalesce(c.source, 'text') as source, candidates.score
        from candidates join chunk c on c.rowid = candidates.rowid
        order by candidates.score desc, candidates.time_created desc, candidates.rowid
      `)
      .all(
        float32ToBlob(queryEmbedding),
        ...filter.params,
        Math.max(options.limit, SEMANTIC_CANDIDATE_LIMIT),
      )
  }

  public searchWithEmbeddings(
    queries: readonly string[],
    options: SearchOptions,
    model: string,
    embeddings: readonly Float32Array[],
  ): SearchRow[][] {
    const first = embeddings[0]
    if (first === undefined || embeddings.length !== queries.length) return queries.map(() => [])
    const filter = chunkFilter(this.#db, options, model, first.length)
    const columns = embeddings.map(
      (_, index) => `coalesce(1 - vec_distance_cosine(embedding, ?), 0) as s${index}`,
    )
    const best =
      embeddings.length === 1
        ? 's0'
        : `max(${embeddings.map((_, index) => `s${index}`).join(', ')})`
    const candidates = this.#db
      .query<SearchRow & { readonly [column: `s${number}`]: number }>(`
        with candidates as materialized (
          select rowid, time_created, ${columns.join(', ')}
          from chunk
          where ${filter.sql}
          order by ${best} desc, time_created desc, rowid
          limit ?
        )
        select c.session_id as sessionId, c.session_title as sessionTitle,
          c.directory, c.message_id as messageId, c.part_id as partId,
          c.role, c.time_created as timeCreated, c.text,
          coalesce(c.source, 'text') as source, candidates.*
        from candidates join chunk c on c.rowid = candidates.rowid
      `)
      .all(
        ...embeddings.map(float32ToBlob),
        ...filter.params,
        Math.max(options.limit, SEMANTIC_CANDIDATE_LIMIT) * embeddings.length,
      )
    const useBoost = options.keywordBoost !== false
    return queries.map((query, index) => {
      const terms = useBoost ? tokenizeQuery(query) : []
      return candidates
        .map((candidate) => ({
          sessionId: candidate.sessionId,
          sessionTitle: candidate.sessionTitle,
          directory: candidate.directory,
          messageId: candidate.messageId,
          partId: candidate.partId,
          role: candidate.role,
          timeCreated: candidate.timeCreated,
          text: candidate.text,
          ...(candidate.source === undefined ? {} : { source: candidate.source }),
          score:
            (candidate[`s${index}`] ?? 0) +
            (terms.length === 0
              ? 0
              : (matchedTermCount(candidate.text, terms) / terms.length) * MAX_KEYWORD_BOOST),
        }))
        .sort((a, b) => b.score - a.score || b.timeCreated - a.timeCreated)
        .slice(0, Math.max(options.limit, SEMANTIC_CANDIDATE_LIMIT))
    })
  }

  public lexicalRoleParts(
    terms: readonly string[],
    role: 'user' | 'assistant',
    options: SearchOptions,
  ): SearchRow[] {
    return this.#lexical.searchRoleParts(terms, role, options)
  }

  public maxEmbeddingSimilarity(
    model: string,
    messageId: string,
    vectors: readonly Float32Array[],
  ): number {
    const first = vectors[0]
    if (!(first && messageId)) return 0
    const rows = this.#db
      .query<{ readonly embedding: Uint8Array }, [string, number, string]>(
        'select embedding from chunk where model = ? and dims = ? and message_id = ?',
      )
      .all(model, first.length, messageId)
    let best = 0
    for (const row of rows) {
      const emb = new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        row.embedding.byteLength / 4,
      )
      for (const query of vectors) {
        let dot = 0
        for (let i = 0; i < query.length; i += 1) dot += (emb[i] ?? 0) * (query[i] ?? 0)
        if (dot > best) best = dot
      }
    }
    return best
  }

  public hasIndexedChunks(): boolean {
    const row = this.#db
      .query<{ readonly count: number }, []>('select count(*) as count from chunk')
      .get()
    return (row?.count ?? 0) > 0
  }

  async #syncBatch(
    batch: readonly IndexSourceRow[],
    provider: EmbeddingProvider,
    lockWasLost: () => boolean = () => false,
  ): Promise<number> {
    const candidates = batch
      .map((row) => {
        const text = normalizeIndexText(row.text)
        return { row, text, hash: contentHash(row, text, provider.model) }
      })
      .filter((item) => item.text.length > 0)
    const pending = candidates.filter((item) =>
      this.#needsEmbedding(item.row, item.hash, provider.model),
    )

    if (pending.length === 0) {
      this.#withOwnedLock(() => {
        for (const item of candidates) {
          this.#updateChunkMetadata(item.row, item.text)
        }
      }, lockWasLost())
      return 0
    }

    const embeddings = await provider.embed(pending.map((item) => item.text))
    if (embeddings.length !== pending.length) {
      throw new Error(
        `Embedding provider returned ${embeddings.length} vectors for ${pending.length} texts`,
      )
    }
    let indexedRows = 0

    this.#withOwnedLock(() => {
      for (const item of candidates) {
        if (!pending.includes(item)) {
          this.#updateChunkMetadata(item.row, item.text)
        }
      }
      for (const [pendingIndex, embedding] of embeddings.entries()) {
        const item = pending[pendingIndex]
        if (item === undefined) {
          continue
        }
        this.#upsertChunk(item.row, item.text, item.hash, provider.model, embedding)
        indexedRows += 1
      }
    }, lockWasLost())

    return indexedRows
  }

  #needsEmbedding(row: IndexSourceRow, hash: string, model: string): boolean {
    const existing = this.#db
      .query<{ readonly contentHash: string; readonly model: string }, [string]>(
        'select content_hash as contentHash, model from chunk where part_id = ?',
      )
      .get(row.partId)

    return existing === null || existing.contentHash !== hash || existing.model !== model
  }

  #deleteStaleChunks(sourcePartIds: readonly string[]): number {
    const sourceIds = new Set(sourcePartIds)
    const indexedIds = this.#db
      .query<{ readonly partId: string }, []>('select part_id as partId from chunk')
      .all()
    let deletedRows = 0

    for (const row of indexedIds) {
      if (sourceIds.has(row.partId)) {
        continue
      }

      this.#db.query<unknown, [string]>('delete from chunk where part_id = ?').run(row.partId)
      deletedRows += 1
    }

    return deletedRows
  }

  #deleteStaleChunksForSessions(
    sessionIds: readonly string[],
    sourcePartIds: readonly string[],
  ): number {
    if (sessionIds.length === 0) {
      return 0
    }

    const sourceIds = new Set(sourcePartIds)
    let deletedRows = 0
    for (const batch of batches(sessionIds)) {
      const placeholders = batch.map(() => '?').join(',')
      const indexedIds = this.#db
        .query<{ readonly partId: string }, string[]>(`
          select part_id as partId
          from chunk
          where session_id in (${placeholders})
        `)
        .all(...batch)
      for (const row of indexedIds) {
        if (sourceIds.has(row.partId)) {
          continue
        }
        this.#db.query<unknown, [string]>('delete from chunk where part_id = ?').run(row.partId)
        deletedRows += 1
      }
    }
    return deletedRows
  }

  #includeDeletedLexicalSessionIds(
    history: HistoryDatabase,
    changedSessionIds: readonly string[],
  ): string[] {
    const sourceSessionIds = new Set(history.readSessionIds())
    const sessionIds = new Set(changedSessionIds)
    for (const sessionId of this.#lexical.indexedSessionIds()) {
      if (!sourceSessionIds.has(sessionId)) {
        sessionIds.add(sessionId)
      }
    }
    return [...sessionIds]
  }

  #includeDeletedSessionIds(
    history: HistoryDatabase,
    changedSessionIds: readonly string[],
  ): string[] {
    const sourceSessionIds = new Set(history.readSessionIds())
    const indexedSessionIds = this.#db
      .query<{ readonly sessionId: string }, []>(
        'select distinct session_id as sessionId from chunk',
      )
      .all()
      .map((row) => row.sessionId)
    indexedSessionIds.push(...this.#lexical.indexedSessionIds())

    const sessionIds = new Set(changedSessionIds)
    for (const sessionId of indexedSessionIds) {
      if (!sourceSessionIds.has(sessionId)) {
        sessionIds.add(sessionId)
      }
    }
    return [...sessionIds]
  }

  #updateChunkMetadata(row: IndexSourceRow, text: string): void {
    this.#db
      .query<
        unknown,
        [string, string, string, string, string, number, number, string, string, string]
      >(`
        update chunk set
          session_id = ?,
          session_title = ?,
          directory = ?,
          message_id = ?,
          role = ?,
          time_created = ?,
          source_updated = ?,
          text = ?,
          source = ?
        where part_id = ?
      `)
      .run(
        row.sessionId,
        row.sessionTitle,
        row.directory,
        row.messageId,
        row.role,
        row.timeCreated,
        row.sourceUpdated,
        text,
        row.source ?? 'text',
        row.partId,
      )
  }

  #upsertChunk(
    row: IndexSourceRow,
    text: string,
    hash: string,
    model: string,
    embedding: Float32Array,
  ): void {
    this.#db
      .query<
        unknown,
        [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          number,
          number,
          string,
          string,
          string,
          string,
          number,
          Uint8Array,
        ]
      >(`
        insert into chunk (
          chunk_id, session_id, session_title, directory, message_id, part_id, role,
          time_created, source_updated, text, source, content_hash, model, dims, embedding
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(part_id) do update set
          chunk_id = excluded.chunk_id,
          session_id = excluded.session_id,
          session_title = excluded.session_title,
          directory = excluded.directory,
          message_id = excluded.message_id,
          role = excluded.role,
          time_created = excluded.time_created,
          source_updated = excluded.source_updated,
          text = excluded.text,
          source = excluded.source,
          content_hash = excluded.content_hash,
          model = excluded.model,
          dims = excluded.dims,
          embedding = excluded.embedding
      `)
      .run(
        hashId(row.partId, model),
        row.sessionId,
        row.sessionTitle,
        row.directory,
        row.messageId,
        row.partId,
        row.role,
        row.timeCreated,
        row.sourceUpdated,
        text,
        row.source ?? 'text',
        hash,
        model,
        embedding.length,
        float32ToBlob(embedding),
      )
  }

  #acquireLock(): boolean {
    if (this.#syncActive) {
      return false
    }
    this.#syncActive = true
    const now = Date.now()
    const expiresAt = now + LOCK_TTL_MS
    try {
      this.#db
        .query<unknown, [string, number, number]>(`
          insert into sync_lock (name, owner, expires_at) values ('sync', ?, ?)
          on conflict(name) do update set owner = excluded.owner, expires_at = excluded.expires_at
          where sync_lock.expires_at < ?
        `)
        .run(this.#owner, expiresAt, now)
      const row = this.#db
        .query<{ readonly owner: string }, []>("select owner from sync_lock where name = 'sync'")
        .get()
      const acquired = row?.owner === this.#owner
      this.#syncActive = acquired
      return acquired
    } catch (error) {
      this.#syncActive = false
      if (isSqliteContention(error)) {
        return false
      }
      throw error
    }
  }

  #releaseLock(): void {
    try {
      this.#db
        .query<unknown, [string]>("delete from sync_lock where name = 'sync' and owner = ?")
        .run(this.#owner)
    } finally {
      this.#syncActive = false
    }
  }

  #refreshLock(): boolean {
    const result = this.#db
      .query<unknown, [number, string]>(
        "update sync_lock set expires_at = ? where name = 'sync' and owner = ?",
      )
      .run(Date.now() + LOCK_TTL_MS, this.#owner)
    return Number(result.changes) === 1
  }

  #withOwnedLock<TResult>(callback: () => TResult, alreadyLost = false): TResult {
    return this.#db.transaction(() => {
      const row = this.#db
        .query<{ readonly owner: string }, []>("select owner from sync_lock where name = 'sync'")
        .get()
      if (alreadyLost || row?.owner !== this.#owner) {
        throw new Error('Recall sidecar synchronization lock expired')
      }
      this.#refreshLock()
      return callback()
    }, true)()
  }

  #ensureSourceColumn(): void {
    const rows = this.#db.query<{ readonly name: string }, []>('pragma table_info(chunk)').all()

    if (rows.some((row) => row.name === 'source')) {
      return
    }

    this.#db.exec("alter table chunk add column source text not null default 'text'")
  }

  #getNumberMetadata(key: string): number | undefined {
    const row = this.#db
      .query<{ readonly value: string }, [string]>(
        'select cast(value as text) as value from metadata where key = ?',
      )
      .get(key)

    if (row === null) {
      return undefined
    }

    const value = parseInt(row.value, 10)
    return Number.isFinite(value) ? value : undefined
  }

  #getMetadata(key: string): string | undefined {
    const row = this.#db
      .query<{ readonly value: string }, [string]>('select value from metadata where key = ?')
      .get(key)
    return row?.value
  }

  #getEventCursor(lane: 'lexical' | 'semantic'): HistoryEventCursor | undefined {
    const rowId = this.#getNumberMetadata(eventCursorKey(lane, 'rowid'))
    const eventId = this.#getMetadata(eventCursorKey(lane, 'event_id'))
    if (rowId === undefined || eventId === undefined || !Number.isSafeInteger(rowId) || rowId < 0) {
      return undefined
    }
    // Indexes built by the timestamp fallback already hold a projection watermark.
    const updatedAt =
      this.#getNumberMetadata(eventCursorKey(lane, 'updated_at')) ??
      this.#getNumberMetadata(lane === 'semantic' ? 'last_source_updated' : 'last_lexical_synced')
    return updatedAt === undefined ? { rowId, eventId } : { rowId, eventId, updatedAt }
  }

  #setEventCursor(lane: 'lexical' | 'semantic', cursor: HistoryEventCursor): void {
    this.#setMetadata(eventCursorKey(lane, 'rowid'), String(cursor.rowId))
    this.#setMetadata(eventCursorKey(lane, 'event_id'), cursor.eventId)
    if (cursor.updatedAt !== undefined) {
      this.#setMetadata(eventCursorKey(lane, 'updated_at'), String(cursor.updatedAt))
    }
  }

  #setEventCursors(cursor: HistoryEventCursor): void {
    this.#db.transaction(() => {
      this.#setEventCursor('lexical', cursor)
      this.#setEventCursor('semantic', cursor)
    })()
  }

  async #syncHistoryLegacy(
    history: HistoryDatabase,
    provider: EmbeddingProvider,
    options: SyncOptions,
    start: number,
    forceFull: boolean,
    lockWasLost: () => boolean,
  ): Promise<SyncResult> {
    const lastSynced = this.#getNumberMetadata('last_source_updated')
    const needsLexicalBackfill = !this.#lexical.hasIndexedRows() && this.hasIndexedChunks()
    const since =
      forceFull || lastSynced === undefined || needsLexicalBackfill
        ? undefined
        : Math.max(0, lastSynced - SYNC_OVERLAP_MS)
    const rows = history.readTextPartsForIndex(since)
    let indexedRows = 0
    let maxUpdated = lastSynced ?? 0
    for (let index = 0; index < rows.length; index += SYNC_BATCH_SIZE) {
      const batch = rows.slice(index, index + SYNC_BATCH_SIZE)
      indexedRows += await this.#syncBatch(batch, provider, lockWasLost)
      this.#withOwnedLock(() => this.#lexical.sync(batch, undefined), lockWasLost())
      maxUpdated = maxSourceUpdated(batch, maxUpdated)
      options.onProgress?.({
        processedRows: Math.min(index + batch.length, rows.length),
        totalRows: rows.length,
        indexedRows,
      })
    }
    const partIds = history.readTextPartIds()
    const deletedRows = this.#withOwnedLock(() => {
      const deleted = this.#deleteStaleChunks(partIds)
      this.#lexical.sync([], partIds)
      this.#queueToolInputs(history, rows, [])
      this.#setMetadata('last_source_updated', String(maxUpdated))
      this.#setMetadata('embedding_model', provider.model)
      return deleted
    }, lockWasLost())
    return { elapsedMs: performance.now() - start, indexedRows, deletedRows, lockAcquired: true }
  }

  #syncLexicalHistoryLegacy(
    history: HistoryDatabase,
    lockWasLost: () => boolean,
  ): {
    indexedRows: number
    deletedRows: number
    lockAcquired: true
  } {
    const lastSynced = this.#getNumberMetadata('last_lexical_synced')
    const since = lastSynced === undefined ? undefined : Math.max(0, lastSynced - SYNC_OVERLAP_MS)
    const rows = history.readTextPartsForIndex(since)
    const ids = history.readTextPartIds()
    const { indexedRows, deletedRows } = this.#withOwnedLock(() => {
      const indexed = this.#lexical.sync(rows, undefined).indexedRows
      const deleted = this.#lexical.sync([], ids).deletedRows
      this.#queueToolInputs(history, rows, [])
      this.#setMetadata('last_lexical_synced', String(maxSourceUpdated(rows, lastSynced ?? 0)))
      return { indexedRows: indexed, deletedRows: deleted }
    }, lockWasLost())
    return { indexedRows, deletedRows, lockAcquired: true }
  }

  #setMetadata(key: string, value: string): void {
    this.#db
      .query<unknown, [string, string]>(`
        insert into metadata (key, value) values (?, ?)
        on conflict(key) do update set value = excluded.value
      `)
      .run(key, value)
  }
}

const LEXICAL_FINGERPRINT_KEY = `source_fingerprint_v${INDEX_SCHEMA_VERSION}_lexical`

const QUIET_SOURCE_MS = 5_000

function fileStamp(path: string, now: number): string | undefined {
  try {
    const info = statSync(path)
    if (now - info.mtimeMs < QUIET_SOURCE_MS) return undefined
    return `${info.size}:${Math.trunc(info.mtimeMs)}`
  } catch {
    return 'none'
  }
}

function sourceFileFingerprint(path: string): string | undefined {
  const now = Date.now()
  const main = fileStamp(path, now)
  const wal = fileStamp(`${path}-wal`, now)
  if (main === undefined || wal === undefined) return undefined
  return `${main}|${wal}`
}

function chunkFilter(
  db: Database,
  options: SearchOptions,
  model: string,
  dims: number,
): { readonly sql: string; readonly params: SqliteBindValue[] } {
  const clauses: string[] = ['model = ?', 'dims = ?']
  const params: SqliteBindValue[] = [model, dims]
  if (options.after !== undefined) {
    clauses.push('time_created >= ?')
    params.push(options.after)
  }
  if (options.before !== undefined) {
    clauses.push('time_created <= ?')
    params.push(options.before)
  }
  if (options.directory !== undefined) {
    clauses.push('directory = ?')
    params.push(options.directory)
  }
  if (options.excludeSessionIds !== undefined && options.excludeSessionIds.length > 0) {
    clauses.push('session_id not in (select value from json_each(?))')
    params.push(JSON.stringify(options.excludeSessionIds))
  }
  if (options.onlySessionId !== undefined) {
    clauses.push('session_id = ?')
    params.push(options.onlySessionId)
  }
  if (options.sessionIds !== undefined) {
    prepareSessionFilter(db, options.sessionIds)
    clauses.push('session_id in (select id from recall_session_filter)')
  }
  if (options.role !== undefined) {
    clauses.push('role = ?')
    params.push(options.role)
  }
  if (options.shard !== undefined && options.shard.count > 1) {
    clauses.push('rowid % ? = ?')
    params.push(options.shard.count, options.shard.index)
  }
  return { sql: clauses.join(' and '), params }
}

function normalizeIndexText(text: string): string {
  const normalized = text.replaceAll(/\s+/gu, ' ').trim()
  return normalized.length > MAX_INDEX_TEXT_CHARS
    ? normalized.slice(0, MAX_INDEX_TEXT_CHARS)
    : normalized
}

function emptySyncResult(start: number): SyncResult {
  return {
    elapsedMs: performance.now() - start,
    indexedRows: 0,
    deletedRows: 0,
    lockAcquired: false,
  }
}

function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const code = 'code' in error ? String(error.code) : ''
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
}

function indexablePartIds(rows: readonly IndexSourceRow[]): string[] {
  return rows.filter((row) => normalizeIndexText(row.text).length > 0).map((row) => row.partId)
}

const SQLITE_BATCH_SIZE = 500

function batches(values: readonly string[]): readonly string[][] {
  const output: string[][] = []
  for (let index = 0; index < values.length; index += SQLITE_BATCH_SIZE) {
    output.push(values.slice(index, index + SQLITE_BATCH_SIZE))
  }
  return output
}

function contentHash(row: IndexSourceRow, text: string, model: string): string {
  return hashId('chunk-v1', row.partId, row.messageId, model, text)
}

function maxSourceUpdated(rows: readonly IndexSourceRow[], fallback: number): number {
  return rows.reduce((max, row) => Math.max(max, row.sourceUpdated), fallback)
}

function hashId(...parts: readonly string[]): string {
  const hash = createHash('sha256')

  for (const part of parts) {
    hash.update(part)
    hash.update('\0')
  }

  return hash.digest('hex')
}

function float32ToBlob(value: Float32Array): Uint8Array {
  return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(WHITESPACE_REGEX)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .slice(0, 8)
}

function matchedTermCount(text: string, terms: readonly string[]): number {
  const normalized = text.toLowerCase()
  return terms.filter((term) => normalized.includes(term)).length
}

function defaultSidecarPath(): string {
  return loadConfig().database.indexPath
}

function ensureParentDirectory(path: string): void {
  const parent = dirname(path)
  if (!parent || parent === '.') {
    return
  }

  mkdirSync(parent, { recursive: true })
}
