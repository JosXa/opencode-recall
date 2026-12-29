import type { SearchOptions, SearchRow, ToolCallRow } from './db.js'
import {
  buildFilterClauses,
  buildMatchQuery,
  buildPhraseQuery,
  EXCERPT_TOKENS,
  FTS_CANDIDATE_LIMIT,
  searchFilters,
} from './lexical-index.js'
import type { SessionPart } from './passages.js'
import type { Database } from './sqlite.js'

const MAX_TOOL_TEXT_CHARS = 100_000
const ESCAPED_WHITESPACE = /\\[nrt]/gu
const INLINE_MARKUP = /<\/?(?:p|b|strong|em|i|u|code|pre|br|li|ul|ol|span|div|a|h[1-6])\s*\/?>/giu
const WHITESPACE_RUN = /\s+/gu
const RECALL_TOOL = /^(?:history|session)_/u
const RECALL_CODE = /\btools\.(?:history|session)_/u

interface ToolSearchRow extends Omit<SearchRow, 'score' | 'source' | 'phraseMatch'> {
  readonly excerpt: string
}

/**
 * Full text over what the agent wrote into tool calls: sent messages, commands and edits.
 * Kept apart from chat text so code never skews chat ranking, embeddings or session digests.
 */
export class ToolInputIndex {
  readonly #db: Database

  public constructor(db: Database) {
    this.#db = db
    db.exec(`
      create table if not exists lex_tool_meta (
        rowid integer primary key,
        part_id text unique not null,
        session_id text not null,
        message_id text not null,
        time_created integer not null,
        source_updated integer not null
      );
      create index if not exists lex_tool_meta_session_idx on lex_tool_meta(session_id);
      create virtual table if not exists lex_tool_fts using fts5(
        text,
        tokenize='porter unicode61 remove_diacritics 2'
      );
      create table if not exists lex_tool_queue (session_id text primary key) without rowid;
    `)
  }

  public enqueue(sessionIds: Iterable<string>): void {
    const insert = this.#db.query<unknown, [string]>(
      'insert or ignore into lex_tool_queue (session_id) values (?)',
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
          'select session_id as id from lex_tool_queue order by session_id limit 1',
        )
        .get()?.id ?? undefined
    )
  }

  public indexedSessionIds(): string[] {
    return this.#db
      .query<{ readonly id: string }, []>('select distinct session_id as id from lex_tool_meta')
      .all()
      .map((row) => row.id)
  }

  public clear(): void {
    this.#db.exec('delete from lex_tool_fts; delete from lex_tool_meta; delete from lex_tool_queue')
  }

  public reconcileSession(
    sessionId: string,
    calls: readonly ToolCallRow[],
  ): { readonly indexedRows: number; readonly deletedRows: number } {
    const stale = new Map(
      this.#db
        .query<
          { readonly rowid: number; readonly partId: string; readonly updated: number },
          [string]
        >(
          'select rowid, part_id as partId, source_updated as updated from lex_tool_meta where session_id = ?',
        )
        .all(sessionId)
        .map((row) => [row.partId, row]),
    )
    let indexedRows = 0
    let deletedRows = 0
    this.#db.transaction(() => {
      for (const call of calls) {
        const existing = stale.get(call.partId)
        if (existing?.updated === call.sourceUpdated) {
          stale.delete(call.partId)
          continue
        }
        const text = toolCallText(call.tool, call.input)
        if (text.length === 0) continue
        if (existing !== undefined) this.#delete(existing.rowid)
        stale.delete(call.partId)
        this.#insert(sessionId, call, text)
        indexedRows += 1
      }
      for (const row of stale.values()) {
        this.#delete(row.rowid)
        deletedRows += 1
      }
      this.#db
        .query<unknown, [string]>('delete from lex_tool_queue where session_id = ?')
        .run(sessionId)
    })()
    return { indexedRows, deletedRows }
  }

  public search(query: string, options: SearchOptions): SearchRow[] {
    const phrase = options.matchAll === true ? '' : buildPhraseQuery(query)
    const phraseRows = this.#match(phrase, options).map((row) => ({ ...row, phraseMatch: true }))
    const matched = new Set(phraseRows.map((row) => row.sessionId))
    const termRows = this.#match(
      buildMatchQuery(query, options.matchAll === true ? 'all-prefixes' : 'all'),
      options,
    ).filter((row) => !matched.has(row.sessionId))
    return [...phraseRows, ...termRows].map((row, rank) => ({
      ...row,
      source: 'tool-input',
      score: 1 / (60 + rank + 1),
    }))
  }

  public parts(partIds: readonly string[], maxChars: number): SessionPart[] {
    return this.#db
      .query<SessionPart, [number, string]>(`
        select tm.part_id as partId, tm.message_id as messageId, 'tool' as role,
          tm.time_created as timeCreated, substr(f.text, 1, ?) as text
        from lex_tool_meta tm join lex_tool_fts f on f.rowid = tm.rowid
        where tm.part_id in (select value from json_each(?))
      `)
      .all(maxChars, JSON.stringify(partIds))
  }

  #match(match: string, options: SearchOptions): ToolSearchRow[] {
    if (match.length === 0) return []
    const params: (string | number)[] = [match]
    const where = buildFilterClauses(this.#db, searchFilters(options), params, 'tool')
    params.push(Math.max(FTS_CANDIDATE_LIMIT, options.limit))
    const rows = this.#db
      .query<ToolSearchRow, (string | number)[]>(`
        select
          tool.part_id as partId,
          tool.session_id as sessionId,
          tool.session_title as sessionTitle,
          tool.directory as directory,
          tool.message_id as messageId,
          'tool' as role,
          tool.time_created as timeCreated,
          lex_tool_fts.text as text,
          snippet(lex_tool_fts, 0, '', '', '…', ${EXCERPT_TOKENS}) as excerpt
        from lex_tool_fts
        join (
          select tm.rowid as id, tm.*, sm.session_title, sm.directory
          from lex_tool_meta tm join lex_session_meta sm on sm.session_id = tm.session_id
        ) tool on tool.id = lex_tool_fts.rowid
        where lex_tool_fts match ?
          ${where}
        order by bm25(lex_tool_fts)
        limit ?
      `)
      .all(...params)
    const best = new Map<string, ToolSearchRow>()
    for (const row of rows) if (!best.has(row.sessionId)) best.set(row.sessionId, row)
    return [...best.values()]
  }

  #insert(sessionId: string, call: ToolCallRow, text: string): void {
    const inserted = this.#db
      .query<{ readonly rowid: number }, [string, string, string, number, number]>(`
        insert into lex_tool_meta (part_id, session_id, message_id, time_created, source_updated)
        values (?, ?, ?, ?, ?)
        returning rowid
      `)
      .get(call.partId, sessionId, call.messageId, call.timeCreated, call.sourceUpdated)
    if (inserted === null) return
    this.#db
      .query<unknown, [number, string]>('insert into lex_tool_fts (rowid, text) values (?, ?)')
      .run(inserted.rowid, text)
  }

  #delete(rowid: number): void {
    this.#db.query<unknown, [number]>('delete from lex_tool_fts where rowid = ?').run(rowid)
    this.#db.query<unknown, [number]>('delete from lex_tool_meta where rowid = ?').run(rowid)
  }
}

export function toolCallText(tool: string, input: string): string {
  const value = parseInput(input)
  if (isRecallCall(tool, value)) return ''
  return strings(value)
    .join('\n')
    .replaceAll(ESCAPED_WHITESPACE, ' ')
    .replaceAll(INLINE_MARKUP, ' ')
    .replaceAll(WHITESPACE_RUN, ' ')
    .trim()
    .slice(0, MAX_TOOL_TEXT_CHARS)
}

// A past search repeats the searched words, so indexing it would bury the session it looked for.
function isRecallCall(tool: string, value: unknown): boolean {
  if (RECALL_TOOL.test(tool)) return true
  const input: { code?: unknown; agent?: unknown; subagent_type?: unknown } =
    value !== null && typeof value === 'object' ? value : {}
  if (tool === 'execute') return typeof input.code === 'string' && RECALL_CODE.test(input.code)
  return input.agent === 'recall' || input.subagent_type === 'recall'
}

function parseInput(input: string): unknown {
  if (!(input.startsWith('{') || input.startsWith('['))) return input
  try {
    return JSON.parse(input)
  } catch {
    return input
  }
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (value === null || typeof value !== 'object') return []
  return Object.values(value).flatMap(strings)
}
