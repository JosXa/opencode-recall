import type { SearchOptions, SearchRow, ToolCallRow, ToolCallVersion } from './db.js'
import {
  buildFilterClauses,
  buildMatchQuery,
  buildNearbyQuery,
  buildPhraseQuery,
  FTS_CANDIDATE_LIMIT,
  searchFilters,
} from './lexical-index.js'
import type { Database } from './sqlite.js'
import { isRecallCall, toolInputText, toolOutputText } from './tool-call-text.js'

type Side = 'input' | 'output'
type ToolSearchRow = Omit<SearchRow, 'score' | 'source'>

export interface SessionChanges {
  readonly sessionId: string
  /** Messages whose tool calls must be read again. */
  readonly messageIds: readonly string[]
  readonly changedPartIds: ReadonlySet<string>
  readonly outdatedRowIds: readonly number[]
  readonly deletedRows: number
}

/**
 * Full text over tool calls: what the agent wrote into them and what they returned.
 * Kept apart from chat text so code and logs never skew chat ranking, embeddings or session digests.
 * Stores only the word index. The text itself stays in the history database.
 */
export class ToolCallIndex {
  readonly #db: Database

  public constructor(db: Database) {
    this.#db = db
    db.exec(`
      create table if not exists tool_call_meta (
        rowid integer primary key,
        part_id text unique not null,
        session_id text not null,
        message_id text not null,
        time_created integer not null,
        source_updated integer not null
      );
      create index if not exists tool_call_meta_session_idx on tool_call_meta(session_id);
      create virtual table if not exists tool_call_fts using fts5(
        input, output,
        content='', contentless_delete=1,
        tokenize='porter unicode61 remove_diacritics 2'
      );
      create table if not exists tool_call_queue (session_id text primary key) without rowid;
    `)
  }

  public enqueue(sessionIds: Iterable<string>): void {
    const insert = this.#db.query<unknown, [string]>(
      'insert or ignore into tool_call_queue (session_id) values (?)',
    )
    this.#db.transaction(() => {
      for (const id of sessionIds) insert.run(id)
    })()
  }

  /** OpenCode session IDs sort newest first. */
  public nextQueued(): string | undefined {
    return (
      this.#db
        .query<{ readonly id: string }, []>(
          'select session_id as id from tool_call_queue order by session_id limit 1',
        )
        .get()?.id ?? undefined
    )
  }

  public indexedSessionIds(): string[] {
    return this.#db
      .query<{ readonly id: string }, []>('select distinct session_id as id from tool_call_meta')
      .all()
      .map((row) => row.id)
  }

  public clear(): void {
    this.#db.exec(
      'delete from tool_call_fts; delete from tool_call_meta; delete from tool_call_queue',
    )
  }

  public changes(sessionId: string, versions: readonly ToolCallVersion[]): SessionChanges {
    const indexed = new Map(
      this.#db
        .query<
          { readonly rowid: number; readonly partId: string; readonly updated: number },
          [string]
        >(
          'select rowid, part_id as partId, source_updated as updated from tool_call_meta where session_id = ?',
        )
        .all(sessionId)
        .map((row) => [row.partId, row]),
    )
    const changed = versions.filter(
      (call) => indexed.get(call.partId)?.updated !== call.sourceUpdated,
    )
    const replaced = changed.flatMap((call) => indexed.get(call.partId)?.rowid ?? [])
    for (const call of versions) indexed.delete(call.partId)
    const deleted = [...indexed.values()].map((row) => row.rowid)
    return {
      sessionId,
      messageIds: [...new Set(changed.map((call) => call.messageId))],
      changedPartIds: new Set(changed.map((call) => call.partId)),
      outdatedRowIds: [...replaced, ...deleted],
      deletedRows: deleted.length,
    }
  }

  public apply(changes: SessionChanges, calls: readonly ToolCallRow[]): number {
    const changed = calls.filter((call) => changes.changedPartIds.has(call.partId))
    this.#db.transaction(() => {
      for (const rowid of changes.outdatedRowIds) this.#delete(rowid)
      for (const call of changed) this.#insert(changes.sessionId, call)
      this.#db
        .query<unknown, [string]>('delete from tool_call_queue where session_id = ?')
        .run(changes.sessionId)
    })()
    return changed.length
  }

  /** Rows carry no text. Read it from the history database for the rows worth showing. */
  public search(query: string, options: SearchOptions): SearchRow[] {
    const all = options.matchAll === true
    const phrase = all ? '' : buildPhraseQuery(query)
    const terms = buildMatchQuery(query, all ? 'all-prefixes' : 'all')
    // Long outputs contain most words somewhere, so their matches must sit close together.
    const nearby = buildNearbyQuery(query, all)
    const lanes: readonly (readonly [Side, string, boolean])[] = [
      ['input', phrase, true],
      ['output', phrase, true],
      ['input', terms, false],
      ['output', nearby, false],
    ]
    const best = new Map<string, SearchRow>()
    for (const [side, match, phraseMatch] of lanes) {
      for (const row of this.#match(side, match, options)) {
        if (best.has(row.sessionId)) continue
        best.set(row.sessionId, {
          ...row,
          source: `tool-${side}`,
          allTermsMatch: true,
          ...(phraseMatch ? { phraseMatch } : {}),
          score: 1 / (60 + best.size + 1),
        })
      }
    }
    return [...best.values()]
  }

  public messageIds(partIds: readonly string[]): string[] {
    return this.#db
      .query<{ readonly id: string }, [string]>(
        'select distinct message_id as id from tool_call_meta where part_id in (select value from json_each(?))',
      )
      .all(JSON.stringify(partIds))
      .map((row) => row.id)
  }

  #match(side: Side, match: string, options: SearchOptions): ToolSearchRow[] {
    if (match.length === 0) return []
    const params: (string | number)[] = [`{${side}} : (${match})`]
    const where = buildFilterClauses(this.#db, searchFilters(options), params, 'tool')
    params.push(Math.max(FTS_CANDIDATE_LIMIT, options.limit))
    return this.#db
      .query<ToolSearchRow, (string | number)[]>(`
        select
          tool.part_id as partId,
          tool.session_id as sessionId,
          tool.session_title as sessionTitle,
          tool.directory as directory,
          tool.message_id as messageId,
          'tool' as role,
          tool.time_created as timeCreated,
          '' as text
        from tool_call_fts
        join (
          select tm.rowid as id, tm.*, sm.session_title, sm.directory
          from tool_call_meta tm join lex_session_meta sm on sm.session_id = tm.session_id
        ) tool on tool.id = tool_call_fts.rowid
        where tool_call_fts match ?
          ${where}
        order by bm25(tool_call_fts)
        limit ?
      `)
      .all(...params)
  }

  #insert(sessionId: string, call: ToolCallRow): void {
    const inserted = this.#db
      .query<{ readonly rowid: number }, [string, string, string, number, number]>(`
        insert into tool_call_meta (part_id, session_id, message_id, time_created, source_updated)
        values (?, ?, ?, ?, ?)
        returning rowid
      `)
      .get(call.partId, sessionId, call.messageId, call.timeCreated, call.sourceUpdated)
    if (inserted === null || isRecallCall(call)) return
    this.#db
      .query<unknown, [number, string, string]>(
        'insert into tool_call_fts (rowid, input, output) values (?, ?, ?)',
      )
      .run(inserted.rowid, toolInputText(call), toolOutputText(call))
  }

  #delete(rowid: number): void {
    this.#db.query<unknown, [number]>('delete from tool_call_fts where rowid = ?').run(rowid)
    this.#db.query<unknown, [number]>('delete from tool_call_meta where rowid = ?').run(rowid)
  }
}
