import { loadConfig } from './config.js'
import { installHistorySchema } from './history-schema.js'
import { isHumanPrompt, submittedPrompt } from './prompt-example.js'
import { Database } from './sqlite.js'

function buildTurnPair(
  userId: string,
  prompt: string,
  assistantMessageId: string,
  selfText: string,
  later: readonly { readonly id: string; readonly text: string }[],
  allowMidTurn: boolean,
): TurnPair | undefined {
  const nonEmptyLater = later.filter((item) => item.text.length > 0)
  if (!allowMidTurn && nonEmptyLater.length > 1) return undefined
  const chosen =
    nonEmptyLater[0] ?? (selfText ? { id: assistantMessageId, text: selfText } : undefined)
  return {
    userId,
    prompt,
    ...(chosen ? { assistantId: chosen.id } : {}),
    assistantText: chosen?.text ?? '',
    isFinal: nonEmptyLater.length === 0,
  }
}

const WHITESPACE_REGEX = /\s+/u

export interface SearchOptions {
  readonly limit: number
  readonly excludeSubagents?: boolean
  /** Source-local session allowlist, resolved before candidate limits. */
  readonly sessionIds?: readonly string[]
  readonly after?: number
  readonly before?: number
  readonly directory?: string
  readonly excludeSessionIds?: readonly string[]
  readonly onlySessionId?: string
  /** Semantic only: filter roles before the candidate limit. */
  readonly role?: 'user' | 'assistant'
  readonly keywordBoost?: boolean
  readonly shard?: { readonly index: number; readonly count: number }
  /** Lexical only: every term must occur in the session, as a word prefix. */
  readonly matchAll?: boolean
}

export interface TurnPair {
  readonly userId: string
  readonly prompt: string
  readonly assistantId?: string
  readonly assistantText: string
  readonly isFinal: boolean
}

export interface SessionIndexOptions {
  readonly limit: number
  readonly excludeSubagents?: boolean
  readonly after?: number
  readonly before?: number
  readonly directory?: string
  readonly title?: string
  readonly excludeSessionIds?: readonly string[]
  readonly onlySessionId?: string
}

export type SessionScope = Pick<SearchOptions, 'excludeSessionIds' | 'onlySessionId'>

export interface SessionIndexRow {
  readonly sourceId?: string
  readonly sessionId: string
  readonly title: string
  readonly directory: string
  readonly updatedAt: number
  readonly firstMessageAt: number | null
  readonly lastMessageAt: number | null
  readonly messageCount: number
  readonly turns: number
  readonly assistantMessages: number
  readonly toolMessages: number
  readonly textPartCount: number
  readonly approxContextChars: number
}

export type ReadMode = 'around' | 'head' | 'next' | 'prev' | 'tail'

export interface ReadOptions {
  readonly mode: ReadMode
  readonly limit: number
}

export interface SearchRow {
  readonly sourceId?: string
  readonly sessionId: string
  readonly sessionTitle: string
  readonly directory: string
  readonly messageId: string
  readonly partId: string
  readonly role: string
  readonly score?: number
  readonly timeCreated: number
  readonly text: string
  readonly source?: SearchSource
  /** Text around the match, for display. */
  readonly excerpt?: string
  /** The query words occur in this order without gaps. */
  readonly phraseMatch?: boolean
  /** The index already proved that every query word occurs, so ranking needs no text. */
  readonly allTermsMatch?: boolean
}

export type SearchSource =
  | 'semantic-rescue'
  | 'session-title'
  | 'text'
  | 'tool-input'
  | 'tool-output'

export interface ToolCallVersion {
  readonly partId: string
  readonly messageId: string
  readonly sourceUpdated: number
}

export interface ToolCallRow extends ToolCallVersion {
  readonly tool: string
  readonly input: string | null
  readonly output: string | null
  readonly timeCreated: number
}

export interface IndexSourceRow extends SearchRow {
  readonly sourceUpdated: number
}

export interface HistoryEventCursor {
  readonly rowId: number
  readonly eventId: string
  // OpenCode V2 persists bus events only on request, so its projection
  // timestamps are the change log. This is the newest timestamp already read.
  readonly updatedAt?: number
}

// V2 stamps time_updated before its write transaction commits. Re-read this
// window so a slow commit with an older stamp is never skipped.
const PROJECTION_OVERLAP_MS = 60 * 1000

export interface HistoryIndexChanges {
  readonly mode: 'full' | 'incremental' | 'legacy'
  readonly cursor?: HistoryEventCursor
  readonly sessionIds: readonly string[]
  readonly rows: readonly IndexSourceRow[]
}

export interface MessageRow {
  readonly messageId: string
  readonly role: string
  readonly timeCreated: number
  readonly messageIndex: number
}

export interface PartRow {
  readonly id: string
  readonly messageId: string
  readonly data: string
}

export interface WindowRows {
  readonly sessionId: string
  readonly title: string
  readonly directory: string
  readonly mode: ReadMode
  readonly anchorMessageId: string
  readonly anchorTimeCreated: number
  readonly anchorIndex: number
  readonly messages: readonly MessageRow[]
  readonly parts: readonly PartRow[]
  readonly hasPrevious: boolean
  readonly hasNext: boolean
  readonly totalMessages: number
}

export class HistoryDatabase {
  readonly #db: Database
  readonly #legacyPath: string | undefined

  public constructor(path?: string, legacyPath?: string) {
    const config = path === undefined ? loadConfig().database : undefined
    this.#legacyPath = legacyPath ?? config?.legacyPath
    this.#db = new Database(path ?? config?.path ?? defaultOpenCodeDbPath(), { readonly: true })
    installHistorySchema(this.#db, this.#legacyPath)
  }

  public close(): void {
    this.#db.close()
  }

  public containsCursor(cursor: {
    readonly messageId?: string
    readonly sessionId?: string
  }): boolean {
    return cursor.messageId === undefined
      ? this.#db.query('select id from session where id = ?').get(cursor.sessionId ?? '') !== null
      : this.#db.query('select id from message where id = ?').get(cursor.messageId) !== null
  }

  public search(query: string, options: SearchOptions): SearchRow[] {
    const terms = tokenizeQuery(query)

    if (terms.length === 0) {
      return []
    }

    const conditions = [
      ...terms.map(() => "lower(json_extract(p.data, '$.text')) like ?"),
      ...(options.after === undefined ? [] : ['m.time_created >= ?']),
      ...(options.before === undefined ? [] : ['m.time_created <= ?']),
      ...(options.directory === undefined ? [] : ['s.directory = ?']),
      ...sessionScopeConditions(options),
    ].join(' and ')
    const params = [
      ...terms.map((term) => `%${escapeLikeTerm(term)}%`),
      ...(options.after === undefined ? [] : [options.after]),
      ...(options.before === undefined ? [] : [options.before]),
      ...(options.directory === undefined ? [] : [options.directory]),
      ...sessionScopeParams(options),
      options.limit,
    ]
    const rows = this.#db
      .query<SearchRow, (string | number)[]>(`
        select
          s.id as sessionId,
          s.title as sessionTitle,
          s.directory as directory,
          m.id as messageId,
          p.id as partId,
          json_extract(m.data, '$.role') as role,
          m.time_created as timeCreated,
          json_extract(p.data, '$.text') as text
        from part p
        join message m on m.id = p.message_id
        join session s on s.id = p.session_id
        where json_extract(p.data, '$.type') = 'text'
          and ${conditions}
        order by m.time_created desc, p.id desc
        limit ?
      `)
      .all(...params)

    return rows
  }

  public lexicalSearch(query: string, options: SearchOptions): SearchRow[] {
    const terms = tokenizeQuery(query)

    if (terms.length === 0) {
      return []
    }

    const candidateLimit = Math.max(options.limit * 6_250, 50_000)
    const termConditions = terms.map(
      () =>
        `(lower(coalesce(s.title, '')) like ? escape '\\' or lower(coalesce(s.directory, '')) like ? escape '\\' or lower(json_extract(p.data, '$.text')) like ? escape '\\')`,
    )
    const conditions = [
      `(${termConditions.join(' or ')})`,
      ...(options.after === undefined ? [] : ['m.time_created >= ?']),
      ...(options.before === undefined ? [] : ['m.time_created <= ?']),
      ...(options.directory === undefined ? [] : ['s.directory = ?']),
      ...sessionScopeConditions(options),
    ].join(' and ')
    const termParams = terms.flatMap((term) => {
      const pattern = `%${escapeLikeTerm(term)}%`
      return [pattern, pattern, pattern]
    })
    const params = [
      ...termParams,
      ...(options.after === undefined ? [] : [options.after]),
      ...(options.before === undefined ? [] : [options.before]),
      ...(options.directory === undefined ? [] : [options.directory]),
      ...sessionScopeParams(options),
      candidateLimit,
    ]
    const rows = this.#db
      .query<SearchRow, (string | number)[]>(`
        select
          s.id as sessionId,
          s.title as sessionTitle,
          s.directory as directory,
          m.id as messageId,
          p.id as partId,
          json_extract(m.data, '$.role') as role,
          m.time_created as timeCreated,
          json_extract(p.data, '$.text') as text,
          'text' as source
        from part p
        join message m on m.id = p.message_id
        join session s on s.id = p.session_id
        where json_extract(p.data, '$.type') = 'text'
          and json_extract(p.data, '$.text') is not null
          and ${conditions}
        order by m.time_created desc, p.id desc
        limit ?
      `)
      .all(...params)

    return rows
  }

  public mainSessionIds(excludeAutomations = false): string[] {
    return this.#db
      .query<{ id: string }>(`select id from session where parent_id is null
        ${excludeAutomations ? "and instr(directory || '/', '/shepherd/topic-agent/') = 0 and instr(directory || '/', '/oca/jobs/') = 0" : ''}`)
      .all()
      .map((row) => row.id)
  }

  public recent(options: SearchOptions): SearchRow[] {
    const conditions = [
      "json_extract(p.data, '$.type') = 'text'",
      "json_extract(p.data, '$.text') is not null",
      ...(options.excludeSubagents ? ['s.parent_id is null'] : []),
      ...(options.after === undefined ? [] : ['m.time_created >= ?']),
      ...(options.before === undefined ? [] : ['m.time_created <= ?']),
      ...(options.directory === undefined ? [] : ['s.directory = ?']),
      ...sessionScopeConditions(options),
    ].join(' and ')
    const params = [
      ...(options.after === undefined ? [] : [options.after]),
      ...(options.before === undefined ? [] : [options.before]),
      ...(options.directory === undefined ? [] : [options.directory]),
      ...sessionScopeParams(options),
      options.limit,
    ]

    return this.#db
      .query<SearchRow, (string | number)[]>(`
        select
          s.id as sessionId,
          s.title as sessionTitle,
          s.directory as directory,
          m.id as messageId,
          p.id as partId,
          json_extract(m.data, '$.role') as role,
          m.time_created as timeCreated,
          json_extract(p.data, '$.text') as text,
          'text' as source
        from part p
        join message m on m.id = p.message_id
        join session s on s.id = p.session_id
        where ${conditions}
        order by m.time_created desc, p.id desc
        limit ?
      `)
      .all(...params)
  }

  public sessionIndex(options: SessionIndexOptions): SessionIndexRow[] {
    return this.#db.transaction(() => this.#sessionIndex(options))()
  }

  #sessionIndex(options: SessionIndexOptions): SessionIndexRow[] {
    const conditions = [
      ...(options.excludeSubagents ? ['s.parent_id is null'] : []),
      ...(options.after === undefined ? [] : ['coalesce(s.time_updated, 0) >= ?']),
      ...(options.before === undefined ? [] : ['coalesce(s.time_updated, 0) <= ?']),
      ...(options.directory === undefined ? [] : ['s.directory = ?']),
      ...(options.title === undefined ? [] : ["lower(coalesce(s.title, '')) like ? escape '\\'"]),
      ...sessionScopeConditions(options),
    ]
    const where = conditions.length === 0 ? '' : `where ${conditions.join(' and ')}`
    const params = [
      ...(options.after === undefined ? [] : [options.after]),
      ...(options.before === undefined ? [] : [options.before]),
      ...(options.directory === undefined ? [] : [options.directory]),
      ...(options.title === undefined ? [] : [`%${escapeLikeTerm(options.title.toLowerCase())}%`]),
      ...sessionScopeParams(options),
      options.limit,
    ]

    const sessions = this.#db
      .query<
        Pick<SessionIndexRow, 'sessionId' | 'title' | 'directory' | 'updatedAt'>,
        (string | number)[]
      >(`
          select s.id as sessionId, coalesce(s.title, '') as title, coalesce(s.directory, '') as directory,
            coalesce(s.time_updated,
              (select max(m.time_created) from message m where m.session_id = s.id),
              0) as updatedAt
          from session s
          ${where}
          order by updatedAt desc, s.id desc
          limit ?
      `)
      .all(...params)

    // A join against a UNION view can materialize the entire history before
    // filtering. Bind each selected ID so SQLite pushes it into both schemas.
    const metrics = this.#db.query<
      Omit<SessionIndexRow, 'sessionId' | 'title' | 'directory' | 'updatedAt'>,
      [string, string]
    >(`
        select ms.*, ps.* from (
          select
            min(m.time_created) as firstMessageAt,
            max(m.time_created) as lastMessageAt,
            count(*) as messageCount,
            coalesce(sum(case when json_extract(m.data, '$.role') = 'user' then 1 else 0 end), 0) as turns,
            coalesce(sum(case when json_extract(m.data, '$.role') = 'assistant' then 1 else 0 end), 0) as assistantMessages,
            coalesce(sum(case when json_extract(m.data, '$.role') = 'tool' then 1 else 0 end), 0) as toolMessages
          from message m
          where m.session_id = ?
        ) ms cross join (
          select
            count(*) as textPartCount,
            coalesce(sum(length(coalesce(json_extract(p.data, '$.text'), ''))), 0) as approxContextChars
          from part p
          where p.session_id = ? and json_extract(p.data, '$.type') = 'text'
            and json_extract(p.data, '$.text') is not null
        ) ps
    `)
    return sessions.flatMap((session) =>
      metrics.all(session.sessionId, session.sessionId).map((stats) => ({ ...session, ...stats })),
    )
  }

  public readTextPartsForIndex(since: number | undefined): IndexSourceRow[] {
    // Timestamp fallback and cold backfill need the same bounded UNION inputs
    // as event sync. Joining the whole message view materializes every transcript.
    return this.readTextPartsForSessions(this.#sessionIdsSince(since)).sort(
      (left, right) =>
        left.sourceUpdated - right.sourceUpdated || left.partId.localeCompare(right.partId),
    )
  }

  #sessionIdsSince(since: number | undefined): string[] {
    return this.#db
      .query<{ readonly sessionId: string }, number[]>(`
        select id as sessionId from session
        ${since === undefined ? '' : 'where coalesce(time_updated, 0) >= ?'}
      `)
      .all(...(since === undefined ? [] : [since]))
      .map((row) => row.sessionId)
  }

  public readLatestEventCursor(): HistoryEventCursor | undefined {
    if (!this.#hasTable('event')) return undefined
    return this.#readLatestEventCursor()
  }

  public readIndexChanges(cursor: HistoryEventCursor | undefined): HistoryIndexChanges {
    // The V2 event log cannot describe changes in a separately running V1 database.
    if (this.#legacyPath !== undefined || !this.#hasTable('event')) {
      return { mode: 'legacy', sessionIds: [], rows: [] }
    }
    return this.#db.transaction(() => {
      const latest = this.#readLatestEventCursor()
      if (latest.rowId === 0 || this.#eventLogBehindProjection()) {
        return this.#readProjectionChanges(cursor)
      }
      if (cursor === undefined || !this.#eventCursorMatches(cursor, latest)) {
        return {
          mode: 'full' as const,
          cursor: latest,
          sessionIds: [],
          rows: this.readTextPartsForIndex(undefined),
        }
      }
      const sessionIds = this.readChangedSessionIds(cursor.rowId, latest.rowId)
      return {
        mode: 'incremental' as const,
        cursor: latest,
        sessionIds,
        rows: this.readTextPartsForSessions(sessionIds),
      }
    })()
  }

  #readProjectionChanges(cursor: HistoryEventCursor | undefined): HistoryIndexChanges {
    if (!this.#hasTable('session_message')) return { mode: 'legacy', sessionIds: [], rows: [] }
    const latest = this.#readProjectionWatermark()
    if (cursor?.updatedAt === undefined) {
      return {
        mode: 'full',
        cursor: { rowId: 0, eventId: '', updatedAt: latest },
        sessionIds: [],
        rows: this.readTextPartsForIndex(undefined),
      }
    }
    const since = Math.max(0, cursor.updatedAt - PROJECTION_OVERLAP_MS)
    const createdFloor = Math.max(0, since - 86_400_000)
    const sessionIds = this.#db
      .query<{ readonly sessionId: string }, [number, number, number]>(`
        select id as sessionId from session_v2 where time_updated >= ?
        union
        select session_id as sessionId from session_message
          where time_created >= ? and time_updated >= ?
        order by sessionId
      `)
      .all(since, createdFloor, since)
      .map((row) => row.sessionId)
    return {
      mode: 'incremental',
      cursor: { rowId: 0, eventId: '', updatedAt: Math.max(latest, cursor.updatedAt) },
      sessionIds,
      rows: this.readTextPartsForSessions(sessionIds),
    }
  }

  #eventLogBehindProjection(): boolean {
    if (!this.#hasTable('session_message')) return false
    const created = this.#db
      .query<{ readonly name: string }, []>('pragma table_info(event)')
      .all()
      .some((column) => column.name === 'created')
    if (!created) return false
    const row = this.#db
      .query<{ readonly value: number | null }, []>(
        'select created as value from event order by rowid desc limit 1',
      )
      .get()
    return (row?.value ?? 0) < this.#readProjectionWatermark()
  }

  #readProjectionWatermark(): number {
    const row = this.#db
      .query<{ readonly value: number }, []>(`
        select max(
          coalesce((select max(time_updated) from session_v2), 0),
          coalesce((select max(time_updated) from (
            select time_updated from session_message order by time_created desc limit 200
          )), 0)
        ) as value
      `)
      .get()
    return row?.value ?? 0
  }

  public eventCursorMatches(cursor: HistoryEventCursor): boolean {
    if (!this.#hasTable('event')) return false
    return this.#eventCursorMatches(cursor, this.#readLatestEventCursor())
  }

  #eventCursorMatches(cursor: HistoryEventCursor, latest: HistoryEventCursor): boolean {
    if (cursor.rowId === 0) return cursor.eventId === ''
    if (latest.rowId < cursor.rowId) return false
    const row = this.#db
      .query<{ readonly eventId: string }, [number]>(
        'select id as eventId from event where rowid = ?',
      )
      .get(cursor.rowId)
    return row?.eventId === cursor.eventId
  }

  public readChangedSessionIds(afterRowId: number, throughRowId: number): string[] {
    if (throughRowId <= afterRowId) return []
    return this.#db
      .query<{ readonly sessionId: string }, [number, number]>(`
        select distinct aggregate_id as sessionId
        from event not indexed
        where rowid > ? and rowid <= ?
          and (type glob 'session.*' or type glob 'message.*')
          and aggregate_id glob 'ses_*'
        order by aggregate_id
      `)
      .all(afterRowId, throughRowId)
      .map((row) => row.sessionId)
  }

  public readSessionIds(): string[] {
    return this.#db
      .query<{ readonly sessionId: string }, []>('select id as sessionId from session')
      .all()
      .map((row) => row.sessionId)
  }

  public readToolCallVersions(sessionId: string): ToolCallVersion[] {
    return this.#db
      .query<ToolCallVersion, [string]>(`
        select id as partId, message_id as messageId, time_updated as sourceUpdated
        from tool_call where session_id = ?
      `)
      .all(sessionId)
  }

  public readToolCalls(messageIds: readonly string[]): ToolCallRow[] {
    if (messageIds.length === 0) return []
    return this.#db
      .query<ToolCallRow, [string]>(`
        select id as partId, message_id as messageId, coalesce(tool, '') as tool, input, output,
          time_created as timeCreated, time_updated as sourceUpdated
        from tool_call where message_id in (select value from json_each(?))
      `)
      .all(JSON.stringify(messageIds))
  }

  public readTextPartsForSessions(sessionIds: readonly string[]): IndexSourceRow[] {
    const rows: IndexSourceRow[] = []
    for (const batch of batches(sessionIds)) {
      const placeholders = batch.map(() => '?').join(',')
      // Mixed V1/V2 views can be materialized before join filters. Bound each
      // transcript input explicitly so incremental sync never scans all history.
      const textRows = this.#db
        .query<IndexSourceRow, string[]>(`
          with changed_messages as materialized (
            select * from message where session_id in (${placeholders})
          )
          select
            s.id as sessionId,
            s.title as sessionTitle,
            s.directory as directory,
            m.id as messageId,
            p.id as partId,
            json_extract(m.data, '$.role') as role,
            m.time_created as timeCreated,
            json_extract(p.data, '$.text') as text,
            'text' as source,
            max(coalesce(p.time_updated, 0), coalesce(m.time_updated, 0), coalesce(s.time_updated, 0)) as sourceUpdated
          from session s
          cross join part p on p.session_id = s.id
          join changed_messages m on m.id = p.message_id
          where s.id in (${placeholders})
            and p.session_id in (${placeholders})
            and json_extract(p.data, '$.type') = 'text'
            and json_extract(p.data, '$.text') is not null
            and json_extract(m.data, '$.role') != 'system'
            and json_extract(p.data, '$.text') not like '[Synthetic context] Instructions from:%'
          order by s.id, p.id
        `)
        .all(...batch, ...batch, ...batch)
      rows.push(...textRows, ...this.#readSessionTitleRowsForSessions(batch))
    }
    return rows
  }

  public readSessionTitleRowsForIndex(since: number | undefined): IndexSourceRow[] {
    return batches(this.#sessionIdsSince(since))
      .flatMap((batch) => this.#readSessionTitleRowsForSessions(batch))
      .sort(
        (left, right) =>
          left.sourceUpdated - right.sourceUpdated || left.sessionId.localeCompare(right.sessionId),
      )
  }

  public readTextPartIds(): string[] {
    const rows = this.#db
      .query<{ readonly partId: string }, []>(`
        select p.id as partId
        from part p
        where json_extract(p.data, '$.type') = 'text'
          and json_extract(p.data, '$.text') is not null
      `)
      .all()

    return [...rows.map((row) => row.partId), ...this.readSessionTitlePartIds()]
  }

  public readSessionTitlePartIds(): string[] {
    const rows = this.#db
      .query<{ readonly partId: string }, []>(`
        select 'session-title:' || s.id as partId
        from session s
        where exists (select 1 from message m where m.session_id = s.id)
      `)
      .all()

    return rows.map((row) => row.partId)
  }

  #readSessionTitleRowsForSessions(sessionIds: readonly string[]): IndexSourceRow[] {
    const placeholders = sessionIds.map(() => '?').join(',')
    return this.#db
      .query<IndexSourceRow, string[]>(`
        with changed_messages as materialized (
          select * from message where session_id in (${placeholders})
        )
        select
          s.id as sessionId,
          s.title as sessionTitle,
          s.directory as directory,
          fm.id as messageId,
          'session-title:' || s.id as partId,
          coalesce(json_extract(fm.data, '$.role'), 'user') as role,
          coalesce(fm.time_created, s.time_updated) as timeCreated,
          trim('Title: ' || coalesce(s.title, '') || char(10) || 'Directory: ' || coalesce(s.directory, '')) as text,
          'session-title' as source,
          coalesce(s.time_updated, 0) as sourceUpdated
        from session s
        join changed_messages fm on fm.id = (
          select m.id
          from changed_messages m
          where m.session_id = s.id
          order by m.history_order, m.id
          limit 1
        )
        where s.id in (${placeholders})
        order by s.id
      `)
      .all(...sessionIds, ...sessionIds)
  }

  #hasTable(name: string): boolean {
    return (
      this.#db
        .query<{ readonly present: number }, [string]>(`
          select 1 as present
          from sqlite_master
          where type = 'table' and name = ?
        `)
        .get(name) !== null
    )
  }

  #readLatestEventCursor(): HistoryEventCursor {
    const row = this.#db
      .query<{ readonly rowId: number; readonly eventId: string }, []>(`
        select rowid as rowId, id as eventId
        from event
        order by rowid desc
        limit 1
      `)
      .get()

    return row ?? { rowId: 0, eventId: '' }
  }

  public readWindowForSession(sessionId: string, options: ReadOptions): WindowRows {
    const anchor = this.#db
      .query<{ readonly messageId: string }, [string]>(`
        select id as messageId
        from message
        where session_id = ?
        order by history_order, id
        limit 1
      `)
      .get(sessionId)

    if (anchor === null) {
      throw new Error(`History session cursor points to missing or empty session: ${sessionId}`)
    }

    return this.readWindow(anchor.messageId, options)
  }

  public readSession(sessionId: string): WindowRows {
    const totalMessages = countMessages(this.#db, sessionId)

    if (totalMessages === 0) {
      throw new Error(`History session cursor points to missing or empty session: ${sessionId}`)
    }

    return this.readWindowForSession(sessionId, { mode: 'head', limit: totalMessages })
  }

  public humanPrompt(messageId: string): string | undefined {
    if (this.#hasNativeMessages()) {
      const row = this.#db
        .query<{ data: string }, [string]>(`
          select json_object('agents', json_extract(data, '$.agents'),
            'text', json_extract(data, '$.text'), 'metadata', json_extract(data, '$.metadata')) as data
          from main.session_message where id = ? and type = 'user'
        `)
        .get(messageId)
      if (row) {
        const data = JSON.parse(row.data) as {
          agents?: unknown
          text?: string
          metadata?: Record<string, unknown>
        }
        // The host composer sends agents, including an empty list. This is an
        // authorship proxy for old history, not a guarantee about API clients.
        if (!Array.isArray(data.agents) || (data.metadata && 'automation' in data.metadata)) return
        const text = submittedPrompt(row.data, data.text ?? '')
        return isHumanPrompt(text) ? text : undefined
      }
    }
    const row = this.#db
      .query<{ id: string; data: string }, [string]>(`
        select id, data from message where id = ? and json_extract(data, '$.role') = 'user'
      `)
      .get(messageId)
    if (!row) return
    const parts = readParts(this.#db, [row.id]).flatMap((part) => {
      const data = JSON.parse(part.data) as {
        type?: string
        text?: string
        synthetic?: boolean
        ignored?: boolean
      }
      return data.type === 'text' && !data.synthetic && !data.ignored ? [data.text ?? ''] : []
    })
    const text = submittedPrompt(row.data, parts.join('\n'))
    return isHumanPrompt(text) ? text : undefined
  }

  public followingHumanPrompt(sessionId: string, assistantMessageId: string): string | undefined {
    const pair = this.followingTurnPair(sessionId, assistantMessageId, true)
    return pair?.prompt
  }

  public precedingAssistant(
    sessionId: string,
    userMessageId: string,
  ): { readonly id: string; readonly text: string } | undefined {
    if (this.#hasNativeMessages()) {
      const user = this.#db
        .query<{ seq: number }, [string, string]>(
          'select seq from main.session_message where id = ? and session_id = ?',
        )
        .get(userMessageId, sessionId)
      if (user) {
        const rows = this.#db
          .query<{ id: string; data: string }, [string, number, string, number]>(`
            select id, data from main.session_message
            where session_id = ? and type = 'assistant' and seq < ?
              and seq > coalesce(
                (select max(seq) from main.session_message where session_id = ? and type = 'user' and seq < ?),
                -1
              )
            order by seq desc
            limit 4
          `)
          .all(sessionId, user.seq, sessionId, user.seq)
        for (const row of rows) {
          const text = this.#nativeAssistantText(row.id, row.data)
          if (text) return { id: row.id, text }
        }
        return undefined
      }
    }
    if (!this.#hasLegacyMessages()) return undefined
    const user = this.#db
      .query<{ time: number }, [string, string]>(
        'select time_created as time from message where id = ? and session_id = ?',
      )
      .get(userMessageId, sessionId)
    if (!user) return undefined
    const rows = this.#db
      .query<{ id: string }, [string, number, string, number]>(`
        select id from message
        where session_id = ? and json_extract(data, '$.role') = 'assistant' and time_created < ?
          and time_created > coalesce(
            (select max(time_created) from message where session_id = ? and json_extract(data, '$.role') = 'user' and time_created < ?),
            -1
          )
        order by time_created desc, id desc
        limit 4
      `)
      .all(sessionId, user.time, sessionId, user.time)
    for (const row of rows) {
      const text = this.#legacyAssistantText(row.id)
      if (text) return { id: row.id, text }
    }
    return undefined
  }

  public followingTurnPair(
    sessionId: string,
    assistantMessageId: string,
    allowMidTurn = false,
  ): TurnPair | undefined {
    const native = this.#hasNativeMessages()
      ? this.#followingNativeTurnPair(sessionId, assistantMessageId, allowMidTurn)
      : undefined
    if (native !== undefined) return native
    return this.#hasLegacyMessages()
      ? this.#followingLegacyTurnPair(sessionId, assistantMessageId, allowMidTurn)
      : undefined
  }

  #followingNativeTurnPair(
    sessionId: string,
    assistantMessageId: string,
    allowMidTurn: boolean,
  ): TurnPair | undefined {
    const current = this.#db
      .query<{ seq: number; data: string }, [string, string]>(
        'select seq, data from main.session_message where id = ? and session_id = ?',
      )
      .get(assistantMessageId, sessionId)
    if (!current) return undefined
    const next = this.#db
      .query<{ id: string; seq: number }, [string, number]>(`
        select id, seq from main.session_message
        where session_id = ? and type = 'user' and seq > ?
        order by seq asc
        limit 1
      `)
      .get(sessionId, current.seq)
    if (!next) return undefined
    const prompt = this.humanPrompt(next.id)
    if (!prompt) return undefined
    const laterRows = this.#db
      .query<{ id: string; data: string }, [string, number, number]>(`
        select id, data from main.session_message
        where session_id = ? and type = 'assistant' and seq > ? and seq < ?
        order by seq desc
        limit 4
      `)
      .all(sessionId, current.seq, next.seq)
    const later = laterRows.map((row) => ({
      id: row.id,
      text: this.#nativeAssistantText(row.id, row.data),
    }))
    return buildTurnPair(
      next.id,
      prompt,
      assistantMessageId,
      this.#nativeAssistantText(assistantMessageId, current.data),
      later,
      allowMidTurn,
    )
  }

  #followingLegacyTurnPair(
    sessionId: string,
    assistantMessageId: string,
    allowMidTurn: boolean,
  ): TurnPair | undefined {
    const current = this.#db
      .query<{ time: number }, [string, string]>(
        'select time_created as time from message where id = ? and session_id = ?',
      )
      .get(assistantMessageId, sessionId)
    if (!current) return undefined
    const next = this.#db
      .query<{ id: string; time: number }, [string, number]>(`
        select id, time_created as time from message
        where session_id = ? and json_extract(data, '$.role') = 'user' and time_created > ?
        order by time_created asc, id asc
        limit 1
      `)
      .get(sessionId, current.time)
    if (!next) return undefined
    const prompt = this.humanPrompt(next.id)
    if (!prompt) return undefined
    const laterRows = this.#db
      .query<{ id: string }, [string, number, number]>(`
        select id from message
        where session_id = ? and json_extract(data, '$.role') = 'assistant'
          and time_created > ? and time_created < ?
        order by time_created desc, id desc
        limit 4
      `)
      .all(sessionId, current.time, next.time)
    const later = laterRows.map((row) => ({ id: row.id, text: this.#legacyAssistantText(row.id) }))
    return buildTurnPair(
      next.id,
      prompt,
      assistantMessageId,
      this.#legacyAssistantText(assistantMessageId),
      later,
      allowMidTurn,
    )
  }

  #nativeMessagesFlag?: boolean
  #nativePartsFlag?: boolean
  #legacyMessagesFlag?: boolean

  #hasNativeMessages(): boolean {
    if (this.#nativeMessagesFlag === undefined) {
      this.#nativeMessagesFlag =
        this.#db.query("select 1 from main.sqlite_master where name = 'session_message'").get() !==
        null
    }
    return this.#nativeMessagesFlag
  }

  #hasNativeParts(): boolean {
    if (this.#nativePartsFlag === undefined) {
      this.#nativePartsFlag =
        this.#db.query("select 1 from main.sqlite_master where name = 'session_part'").get() !==
        null
    }
    return this.#nativePartsFlag
  }

  #hasLegacyMessages(): boolean {
    if (this.#legacyMessagesFlag === undefined) {
      this.#legacyMessagesFlag =
        this.#db.query("select 1 from main.sqlite_master where name = 'message'").get() !== null
    }
    return this.#legacyMessagesFlag
  }

  #nativeAssistantText(messageId: string, data: string): string {
    const parsed = JSON.parse(data) as {
      content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>
    }
    const inline = Array.isArray(parsed.content)
      ? parsed.content
          .filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text ?? '')
          .join('\n')
          .trim()
      : ''
    if (inline || !this.#hasNativeParts()) return inline
    return this.#db
      .query<{ text: string | null }, [string]>(`
        select json_extract(data, '$.text') as text
        from main.session_part
        where message_id = ? and type = 'text'
        order by ordinal asc
      `)
      .all(messageId)
      .map((part) => part.text ?? '')
      .filter(Boolean)
      .join('\n')
      .trim()
  }

  #legacyAssistantText(messageId: string): string {
    return readParts(this.#db, [messageId])
      .flatMap((part) => {
        const data = JSON.parse(part.data) as {
          type?: string
          text?: string
          synthetic?: boolean
          ignored?: boolean
        }
        return data.type === 'text' && !data.synthetic && !data.ignored ? [data.text ?? ''] : []
      })
      .join('\n')
      .trim()
  }

  public readWindow(anchorMessageId: string, options: ReadOptions): WindowRows {
    // Rank only the anchor session; ranking all history makes each preview scale
    // with every conversation in the database instead of the selected one.
    const anchor = this.#db
      .query<
        MessageRow & {
          readonly sessionId: string
          readonly title: string
          readonly directory: string
        },
        [string, string]
      >(`
        with ordered as (
          select
            m.id as messageId,
            m.session_id as sessionId,
            s.title as title,
            s.directory as directory,
            json_extract(m.data, '$.role') as role,
            m.time_created as timeCreated,
            row_number() over (partition by m.session_id order by m.history_order, m.id) as messageIndex
          from message m
          join session s on s.id = m.session_id
          where m.session_id = (select session_id from message where id = ?)
        )
        select * from ordered where messageId = ?
      `)
      .get(anchorMessageId, anchorMessageId)

    if (anchor === null) {
      throw new Error(`History cursor points to missing message: ${anchorMessageId}`)
    }

    const totalMessages = countMessages(this.#db, anchor.sessionId)
    const range = getReadRange(anchor.messageIndex, totalMessages, options)
    const messages = this.#db
      .query<MessageRow, [string, number, number]>(`
        with ordered as (
          select
            m.id as messageId,
            json_extract(m.data, '$.role') as role,
            m.time_created as timeCreated,
            row_number() over (partition by m.session_id order by m.history_order, m.id) as messageIndex
          from message m
          where m.session_id = ?
        )
        select * from ordered
        where messageIndex between ? and ?
        order by messageIndex
      `)
      .all(anchor.sessionId, range.start, range.end)

    const messageIds = messages.map((message) => message.messageId)
    const parts = readParts(this.#db, messageIds)
    const lastIndex = messages.at(-1)?.messageIndex ?? anchor.messageIndex

    return {
      sessionId: anchor.sessionId,
      title: anchor.title,
      directory: anchor.directory,
      mode: options.mode,
      anchorMessageId: anchor.messageId,
      anchorTimeCreated: anchor.timeCreated,
      anchorIndex: anchor.messageIndex,
      messages,
      parts,
      hasPrevious: range.start > 1,
      hasNext: hasMessageAfter(this.#db, anchor.sessionId, lastIndex),
      totalMessages,
    }
  }
}

const SQLITE_BATCH_SIZE = 500

function batches(values: readonly string[]): readonly string[][] {
  const output: string[][] = []
  for (let index = 0; index < values.length; index += SQLITE_BATCH_SIZE) {
    output.push(values.slice(index, index + SQLITE_BATCH_SIZE))
  }
  return output
}

function getReadRange(
  anchorIndex: number,
  totalMessages: number,
  options: ReadOptions,
): { readonly start: number; readonly end: number } {
  switch (options.mode) {
    case 'next':
      return { start: anchorIndex + 1, end: anchorIndex + options.limit }
    case 'around':
      return {
        start: Math.max(1, anchorIndex - Math.floor(options.limit / 2)),
        end: anchorIndex + Math.ceil(options.limit / 2) - 1,
      }
    case 'prev':
      return { start: Math.max(1, anchorIndex - options.limit), end: anchorIndex - 1 }
    case 'head':
      return { start: 1, end: options.limit }
    case 'tail':
      return { start: Math.max(1, totalMessages - options.limit + 1), end: totalMessages }
    default: {
      const exhaustive: never = options.mode
      throw new Error(`Unsupported read mode: ${String(exhaustive)}`)
    }
  }
}

function readParts(db: Database, messageIds: readonly string[]): PartRow[] {
  if (messageIds.length === 0) {
    return []
  }

  const placeholders = messageIds.map(() => '?').join(',')
  return db
    .query<PartRow, string[]>(`
      select id, message_id as messageId, data
      from part
      where message_id in (${placeholders})
      order by message_id, id
    `)
    .all(...messageIds)
}

function hasMessageAfter(db: Database, sessionId: string, index: number): boolean {
  const row = db
    .query<{ readonly count: number }, [string, number]>(`
      with ordered as (
        select row_number() over (partition by session_id order by history_order, id) as messageIndex
        from message
        where session_id = ?
      )
      select count(*) as count from ordered where messageIndex > ?
    `)
    .get(sessionId, index)

  return (row?.count ?? 0) > 0
}

function countMessages(db: Database, sessionId: string): number {
  const row = db
    .query<{ readonly count: number }, [string]>(
      'select count(*) as count from message where session_id = ?',
    )
    .get(sessionId)

  return row?.count ?? 0
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(WHITESPACE_REGEX)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .slice(0, 8)
}

function sessionScopeConditions(scope: SessionScope): string[] {
  return [
    ...(scope.excludeSessionIds === undefined || scope.excludeSessionIds.length === 0
      ? []
      : ['s.id not in (select value from json_each(?))']),
    ...(scope.onlySessionId === undefined ? [] : ['s.id = ?']),
  ]
}

function sessionScopeParams(scope: SessionScope): string[] {
  return [
    ...(scope.excludeSessionIds === undefined || scope.excludeSessionIds.length === 0
      ? []
      : [JSON.stringify(scope.excludeSessionIds)]),
    ...(scope.onlySessionId === undefined ? [] : [scope.onlySessionId]),
  ]
}

function escapeLikeTerm(term: string): string {
  return term.replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function defaultOpenCodeDbPath(): string {
  return loadConfig().database.path
}
