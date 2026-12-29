import type { IndexSourceRow, SearchOptions, SearchRow, SearchSource } from './db.js'
import type { SessionPart } from './passages.js'
import { dropUmlautDigraphs, foldSpelling } from './spelling.js'
import type { Database } from './sqlite.js'

export const FTS_CANDIDATE_LIMIT = 200
const EXCERPT_TOKENS = 48
const RRF_K = 60
const MAX_QUERY_TERMS = 20
const MIN_TERM_LENGTH = 2
const MIN_PHRASE_WORDS = 3
const MAX_PHRASE_WORDS = 40
const NEARBY_WORDS = 50
const SESSION_TEXT_JOIN = '\n'

interface LexicalPartRow {
  readonly partId: string
  readonly sessionId: string
  readonly sessionTitle: string
  readonly directory: string
  readonly messageId: string
  readonly role: string
  readonly timeCreated: number
  readonly source: string
  readonly text: string
  readonly excerpt?: string
  readonly bm25: number
}

interface IndexedPart {
  readonly rowid: number
  readonly sessionId: string
  readonly sessionTitle: string
  readonly directory: string
  readonly messageId: string
  readonly role: string
  readonly timeCreated: number
  readonly source: string
  readonly text: string | null
  readonly title: string | null
}

interface LexicalSessionRow {
  readonly sessionId: string
  readonly sessionTitle: string
  readonly directory: string
  readonly timeCreated: number
  readonly bm25: number
}

export interface SessionHeader {
  readonly sessionId: string
  readonly title: string
  readonly directory: string
  readonly updatedAt: number
}

export interface DigestParts {
  readonly promptCount: number
  readonly prompts: readonly string[]
  readonly answer?: string
}

export interface Filters {
  readonly sessionIds?: readonly string[]
  readonly after?: number
  readonly before?: number
  readonly directory?: string
  readonly excludeSessionIds?: readonly string[]
  readonly onlySessionId?: string
}

// FTS5-backed lexical retrieval lane co-located with the sidecar database.
//
// Owns two virtual tables:
//   lex_part_fts(text, title)       per-text-part BM25, granular hits
//   lex_session_fts(title, text)    per-session BM25 over concatenated transcript
//
// search() returns SearchRow[] fused via Reciprocal Rank Fusion (k=60), which
// the broader-search benchmark identified as the strongest lexical-only retriever
// across both curated regressions and a 100-query random corpus.
export class LexicalIndex {
  readonly #db: Database

  public constructor(db: Database) {
    this.#db = db
    this.#initialize()
  }

  public sync(
    rows: readonly IndexSourceRow[],
    sourcePartIds: readonly string[] | undefined,
  ): { indexedRows: number; deletedRows: number } {
    return this.#db.transaction(() => {
      const changedSessions = new Set<string>()
      let indexedRows = 0
      for (const row of rows) {
        const text = normalizeText(row.text)
        if (text.length === 0) {
          continue
        }
        this.#upsertPart(row, text, changedSessions)
        indexedRows += 1
      }

      const deletedRows =
        sourcePartIds === undefined ? 0 : this.#removeStale(sourcePartIds, changedSessions)
      for (const sessionId of changedSessions) this.#rebuildSession(sessionId)
      return { indexedRows, deletedRows }
    })()
  }

  public reconcileSessions(
    rows: readonly IndexSourceRow[],
    sessionIds: readonly string[],
  ): { indexedRows: number; deletedRows: number } {
    return this.#db.transaction(() => {
      const affectedSessions = new Set(sessionIds)
      const changedSessions = new Set<string>()
      const sourcePartIds = new Set(rows.map((row) => row.partId))
      let indexedRows = 0
      for (const row of rows) {
        const text = normalizeText(row.text)
        if (text.length === 0) {
          sourcePartIds.delete(row.partId)
          continue
        }
        this.#upsertPart(row, text, changedSessions)
        affectedSessions.add(row.sessionId)
        indexedRows += 1
      }

      const deletedRows = this.#removeStaleForSessions(
        [...affectedSessions],
        sourcePartIds,
        changedSessions,
      )
      for (const sessionId of changedSessions) this.#rebuildSession(sessionId)
      return { indexedRows, deletedRows }
    })()
  }

  public search(query: string, options: SearchOptions): SearchRow[] {
    const match = buildMatchQuery(query, options.matchAll === true ? 'all-prefixes' : 'any')
    if (match.length === 0) {
      return []
    }

    const filters = searchFilters(options)

    // Callers that list every match, such as all-terms lookups, ask for more than the default cap.
    const cap = Math.max(FTS_CANDIDATE_LIMIT, options.limit)
    const partRows = this.#searchParts(match, filters, cap)
    const sessionRows = this.#searchSessions(match, filters, cap)

    return [
      ...(options.matchAll === true ? [] : this.#searchPhrase(query, filters, cap)),
      ...this.#fuseAndProject(partRows, sessionRows, options.limit),
    ]
  }

  #searchPhrase(query: string, filters: Filters, cap: number): SearchRow[] {
    const phrase = buildPhraseQuery(query)
    if (phrase.length === 0) return []
    const rows = this.#searchParts(phrase, filters, cap, true)
    return [...firstBySession(rows).values()].map((row, rank) => ({
      ...rowToSearchRow(row, normalizeSource(row.source)),
      ...(row.excerpt === undefined ? {} : { excerpt: row.excerpt }),
      phraseMatch: true,
      score: 1 / (RRF_K + rank + 1),
    }))
  }

  public searchUserPrefix(query: string, options: SearchOptions): SearchRow[] {
    const match = buildUserPrefixMatch(query)
    if (match.length === 0) return []
    return this.#searchRolePartsWithMatch(match, 'user', options)
  }

  public searchRoleParts(
    terms: readonly string[],
    role: 'user' | 'assistant',
    options: SearchOptions,
  ): SearchRow[] {
    const quoted = terms
      .map((term) => term.replaceAll('"', '').trim())
      .filter((term) => term.length >= 2)
      .map((term) => `"${term}"`)
    if (quoted.length === 0) return []
    return this.#searchRolePartsWithMatch(quoted.join(' OR '), role, options)
  }

  #searchRolePartsWithMatch(
    match: string,
    role: 'user' | 'assistant',
    options: SearchOptions,
  ): SearchRow[] {
    const params: (string | number)[] = [match, role]
    const where = buildFilterClauses(this.#db, searchFilters(options), params, 'pm')
    params.push(options.limit)
    const rows = this.#db
      .query<LexicalPartRow, (string | number)[]>(`
        select
          pm.part_id as partId,
          pm.session_id as sessionId,
          pm.session_title as sessionTitle,
          pm.directory as directory,
          pm.message_id as messageId,
          pm.role as role,
          pm.time_created as timeCreated,
          pm.source as source,
          lex_part_fts.text as text,
          bm25(lex_part_fts, 1.0, 4.0) as bm25
        from lex_part_fts
        join lex_part_meta pm on pm.rowid = lex_part_fts.rowid
        where lex_part_fts match ?
          and pm.role = ? and pm.source = 'text'
          ${where}
        order by bm25
        limit ?
      `)
      .all(...params)
    return rows.map((row, rank) => ({
      ...rowToSearchRow(row, 'text'),
      score: 1 / (1 + rank * 0.15),
    }))
  }

  public sessionParts(sessionId: string, maxChars: number): SessionPart[] {
    return this.#db
      .query<SessionPart, [number, string]>(`
        select pm.part_id as partId, pm.message_id as messageId, pm.role,
          pm.time_created as timeCreated, substr(coalesce(f.text, ''), 1, ?) as text
        from lex_part_meta pm
        join lex_part_fts f on f.rowid = pm.rowid
        where pm.session_id = ? and pm.source = 'text'
        order by pm.time_created, pm.rowid
      `)
      .all(maxChars, sessionId)
  }

  public newestActivity(excludeSessionId: string | undefined): number | undefined {
    const row = this.#db
      .query<{ readonly time: number | null }, [string]>(
        'select max(time_created) as time from lex_session_meta where session_id != ?',
      )
      .get(excludeSessionId ?? '')
    return row?.time ?? undefined
  }

  public sessionHeaders(
    filters: Filters,
    excludeDirectories: readonly string[],
    perDirectory: number,
    limit: number,
  ): SessionHeader[] {
    const params: (string | number)[] = []
    const clauses = buildFilterClauses(this.#db, filters, params, 'sm')
    const directoryClauses = excludeDirectories.map((fragment) => {
      params.push(fragment)
      return ` and instr(sm.directory || '/', ?) = 0`
    })
    params.push(perDirectory, limit)
    return this.#db
      .query<SessionHeader, (string | number)[]>(`
        select sessionId, title, directory, updatedAt from (
          select sm.session_id as sessionId, sm.session_title as title, sm.directory,
            sm.time_created as updatedAt,
            row_number() over (partition by sm.directory order by sm.time_created desc) as rank
          from lex_session_meta sm
          where 1 = 1${clauses}${directoryClauses.join('')}
        )
        where rank <= ?
        order by updatedAt desc
        limit ?
      `)
      .all(...params)
  }

  public digestParts(sessionId: string, samples: number, maxChars: number): DigestParts {
    const outline = this.#db
      .query<{ readonly id: number; readonly role: string }, [string]>(`
        select rowid as id, role from lex_part_meta
        where session_id = ? and source = 'text' and role in ('user', 'assistant')
        order by time_created, rowid
      `)
      .all(sessionId)
    const text = this.#db.query<{ readonly text: string }, [number, number]>(
      'select substr(text, 1, ?) as text from lex_part_fts where rowid = ?',
    )
    const read = (id: number) => text.get(maxChars, id)?.text ?? ''
    const prompts = outline.filter((part) => part.role === 'user')
    const answer = outline.findLast((part) => part.role === 'assistant')
    return {
      promptCount: prompts.length,
      prompts: spread(prompts, samples).map((part) => read(part.id)),
      ...(answer === undefined ? {} : { answer: read(answer.id) }),
    }
  }

  public hasIndexedRows(): boolean {
    const row = this.#db
      .query<{ readonly count: number }, []>('select count(*) as count from lex_part_meta')
      .get()
    return (row?.count ?? 0) > 0
  }

  public indexedSessionIds(): string[] {
    return this.#db
      .query<{ readonly sessionId: string }, []>(
        'select session_id as sessionId from lex_session_meta',
      )
      .all()
      .map((row) => row.sessionId)
  }

  #initialize(): void {
    this.#db.exec(`
      create table if not exists lex_part_meta (
        rowid integer primary key,
        part_id text unique not null,
        session_id text not null,
        session_title text not null,
        directory text not null,
        message_id text not null,
        role text not null,
        time_created integer not null,
        source text not null default 'text'
      );
      create index if not exists lex_part_meta_session_idx on lex_part_meta(session_id);
      create index if not exists lex_part_meta_time_idx on lex_part_meta(time_created);

      create virtual table if not exists lex_part_fts using fts5(
        text, title,
        tokenize='porter unicode61 remove_diacritics 2',
        prefix='2 3'
      );

      create table if not exists lex_session_meta (
        rowid integer primary key,
        session_id text unique not null,
        session_title text not null,
        directory text not null,
        time_created integer not null default 0
      );
      create index if not exists lex_session_meta_time_idx on lex_session_meta(time_created);

      create virtual table if not exists lex_session_fts using fts5(
        title, text,
        tokenize='porter unicode61 remove_diacritics 2',
        prefix='2 3'
      );
    `)
  }

  #upsertPart(row: IndexSourceRow, text: string, changedSessions: Set<string>): void {
    const source = row.source ?? 'text'
    const existing = this.#db
      .query<IndexedPart, [string]>(`
        select pm.rowid as rowid, pm.session_id as sessionId, pm.session_title as sessionTitle,
          pm.directory as directory, pm.message_id as messageId, pm.role as role,
          pm.time_created as timeCreated, pm.source as source, f.text as text, f.title as title
        from lex_part_meta pm
        left join lex_part_fts f on f.rowid = pm.rowid
        where pm.part_id = ?
      `)
      .get(row.partId)

    if (existing === null) {
      const inserted = this.#db
        .query<
          { readonly rowid: number },
          [string, string, string, string, string, string, number, string]
        >(`
          insert into lex_part_meta
            (part_id, session_id, session_title, directory, message_id, role, time_created, source)
          values (?, ?, ?, ?, ?, ?, ?, ?)
          returning rowid
        `)
        .get(
          row.partId,
          row.sessionId,
          row.sessionTitle,
          row.directory,
          row.messageId,
          row.role,
          row.timeCreated,
          source,
        )
      if (inserted === null) {
        return
      }
      this.#db
        .query<unknown, [number, string, string]>(
          'insert into lex_part_fts (rowid, text, title) values (?, ?, ?)',
        )
        .run(inserted.rowid, text, row.sessionTitle)
      changedSessions.add(row.sessionId)
      return
    }

    const sameText = existing.text === text && existing.title === row.sessionTitle
    const sameMetadata =
      existing.sessionId === row.sessionId &&
      existing.sessionTitle === row.sessionTitle &&
      existing.directory === row.directory &&
      existing.messageId === row.messageId &&
      existing.role === row.role &&
      existing.timeCreated === row.timeCreated &&
      existing.source === source
    if (sameText && sameMetadata) return
    changedSessions.add(existing.sessionId)
    changedSessions.add(row.sessionId)

    this.#db
      .query<unknown, [string, string, string, string, string, number, string, string]>(`
        update lex_part_meta set
          session_id = ?,
          session_title = ?,
          directory = ?,
          message_id = ?,
          role = ?,
          time_created = ?,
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
        source,
        row.partId,
      )
    if (sameText) return
    this.#db
      .query<unknown, [number]>('delete from lex_part_fts where rowid = ?')
      .run(existing.rowid)
    this.#db
      .query<unknown, [number, string, string]>(
        'insert into lex_part_fts (rowid, text, title) values (?, ?, ?)',
      )
      .run(existing.rowid, text, row.sessionTitle)
  }

  #rebuildSession(sessionId: string): void {
    const parts = this.#db
      .query<
        {
          readonly rowid: number
          readonly text: string
          readonly sessionTitle: string
          readonly directory: string
          readonly timeCreated: number
        },
        [string]
      >(`
        select
          pm.rowid as rowid,
          coalesce(f.text, '') as text,
          pm.session_title as sessionTitle,
          pm.directory as directory,
          pm.time_created as timeCreated
        from lex_part_meta pm
        left join lex_part_fts f on f.rowid = pm.rowid
        where pm.session_id = ?
        order by pm.time_created
      `)
      .all(sessionId)

    if (parts.length === 0) {
      const existing = this.#db
        .query<{ readonly rowid: number }, [string]>(
          'select rowid from lex_session_meta where session_id = ?',
        )
        .get(sessionId)
      if (existing === null) {
        return
      }
      this.#db
        .query<unknown, [number]>('delete from lex_session_fts where rowid = ?')
        .run(existing.rowid)
      this.#db
        .query<unknown, [string]>('delete from lex_session_meta where session_id = ?')
        .run(sessionId)
      return
    }

    const last = parts.at(-1) ?? parts[0]
    if (last === undefined) {
      return
    }
    const title = last.sessionTitle
    const directory = last.directory
    const timeCreated = last.timeCreated
    const text = parts.map((part) => part.text).join(SESSION_TEXT_JOIN)
    const existing = this.#db
      .query<{ readonly rowid: number }, [string]>(
        'select rowid from lex_session_meta where session_id = ?',
      )
      .get(sessionId)

    if (existing === null) {
      const inserted = this.#db
        .query<{ readonly rowid: number }, [string, string, string, number]>(`
          insert into lex_session_meta (session_id, session_title, directory, time_created)
          values (?, ?, ?, ?)
          returning rowid
        `)
        .get(sessionId, title, directory, timeCreated)
      if (inserted === null) {
        return
      }
      this.#db
        .query<unknown, [number, string, string]>(
          'insert into lex_session_fts (rowid, title, text) values (?, ?, ?)',
        )
        .run(inserted.rowid, title, text)
      return
    }

    this.#db
      .query<unknown, [string, string, number, string]>(`
        update lex_session_meta set
          session_title = ?,
          directory = ?,
          time_created = ?
        where session_id = ?
      `)
      .run(title, directory, timeCreated, sessionId)
    this.#db
      .query<unknown, [number]>('delete from lex_session_fts where rowid = ?')
      .run(existing.rowid)
    this.#db
      .query<unknown, [number, string, string]>(
        'insert into lex_session_fts (rowid, title, text) values (?, ?, ?)',
      )
      .run(existing.rowid, title, text)
  }

  #removeStale(sourcePartIds: readonly string[], changedSessions: Set<string>): number {
    const sourceSet = new Set(sourcePartIds)
    const indexedRows = this.#db
      .query<{ readonly rowid: number; readonly partId: string; readonly sessionId: string }, []>(
        'select rowid, part_id as partId, session_id as sessionId from lex_part_meta',
      )
      .all()
    let removed = 0

    this.#db.transaction(() => {
      for (const row of indexedRows) {
        if (sourceSet.has(row.partId)) {
          continue
        }
        this.#db.query<unknown, [number]>('delete from lex_part_fts where rowid = ?').run(row.rowid)
        this.#db
          .query<unknown, [number]>('delete from lex_part_meta where rowid = ?')
          .run(row.rowid)
        changedSessions.add(row.sessionId)
        removed += 1
      }
    })()

    return removed
  }

  #removeStaleForSessions(
    sessionIds: readonly string[],
    sourcePartIds: ReadonlySet<string>,
    changedSessions: Set<string>,
  ): number {
    if (sessionIds.length === 0) {
      return 0
    }

    let removed = 0
    for (const batch of batches(sessionIds)) {
      const placeholders = batch.map(() => '?').join(',')
      const indexedRows = this.#db
        .query<
          { readonly rowid: number; readonly partId: string; readonly sessionId: string },
          string[]
        >(`
          select rowid, part_id as partId, session_id as sessionId
          from lex_part_meta
          where session_id in (${placeholders})
        `)
        .all(...batch)

      this.#db.transaction(() => {
        for (const row of indexedRows) {
          if (sourcePartIds.has(row.partId)) {
            continue
          }
          this.#db
            .query<unknown, [number]>('delete from lex_part_fts where rowid = ?')
            .run(row.rowid)
          this.#db
            .query<unknown, [number]>('delete from lex_part_meta where rowid = ?')
            .run(row.rowid)
          changedSessions.add(row.sessionId)
          removed += 1
        }
      })()
    }

    return removed
  }

  #searchParts(
    match: string,
    filters: Filters,
    cap: number,
    withExcerpt = false,
  ): readonly LexicalPartRow[] {
    const params: (string | number)[] = [match]
    const where = buildFilterClauses(this.#db, filters, params, 'pm')
    params.push(cap)
    return this.#db
      .query<LexicalPartRow, (string | number)[]>(`
        select
          pm.part_id as partId,
          pm.session_id as sessionId,
          pm.session_title as sessionTitle,
          pm.directory as directory,
          pm.message_id as messageId,
          pm.role as role,
          pm.time_created as timeCreated,
          pm.source as source,
          lex_part_fts.text as text,
          ${withExcerpt ? `snippet(lex_part_fts, 0, '', '', '…', ${EXCERPT_TOKENS}) as excerpt,` : ''}
          bm25(lex_part_fts, 1.0, 4.0) as bm25
        from lex_part_fts
        join lex_part_meta pm on pm.rowid = lex_part_fts.rowid
        where lex_part_fts match ?
          ${where}
        order by bm25
        limit ?
      `)
      .all(...params)
  }

  #searchSessions(match: string, filters: Filters, cap: number): readonly LexicalSessionRow[] {
    const params: (string | number)[] = [match]
    const where = buildFilterClauses(this.#db, filters, params, 'sm')
    params.push(cap)
    return this.#db
      .query<LexicalSessionRow, (string | number)[]>(`
        select
          sm.session_id as sessionId,
          sm.session_title as sessionTitle,
          sm.directory as directory,
          sm.time_created as timeCreated,
          bm25(lex_session_fts, 4.0, 1.0) as bm25
        from lex_session_fts
        join lex_session_meta sm on sm.rowid = lex_session_fts.rowid
        where lex_session_fts match ?
          ${where}
        order by bm25
        limit ?
      `)
      .all(...params)
  }

  #fuseAndProject(
    partRows: readonly LexicalPartRow[],
    sessionRows: readonly LexicalSessionRow[],
    limit: number,
  ): SearchRow[] {
    const bestPartBySession = firstBySession(partRows)
    const fallbackBySession = firstBySession(sessionRows)
    const fusedScores = fuseScores(partRows, sessionRows)

    const ordered = [...fusedScores.entries()].sort((left, right) => right[1] - left[1])
    const ceiling = Math.max(limit, 50)
    const output: SearchRow[] = []

    for (const [sessionId, score] of ordered) {
      if (output.length >= ceiling) {
        break
      }
      const row = this.#projectRow(sessionId, score, bestPartBySession, fallbackBySession)
      if (row !== undefined) {
        output.push(row)
      }
    }

    return output
  }

  #projectRow(
    sessionId: string,
    score: number,
    bestPartBySession: Map<string, LexicalPartRow>,
    fallbackBySession: Map<string, LexicalSessionRow>,
  ): SearchRow | undefined {
    const partRow = bestPartBySession.get(sessionId)
    if (partRow !== undefined) {
      return { ...rowToSearchRow(partRow, normalizeSource(partRow.source)), score }
    }
    const sessionRow = fallbackBySession.get(sessionId)
    if (sessionRow === undefined) {
      return undefined
    }
    const representative = this.#fetchSessionRepresentative(sessionRow.sessionId)
    if (representative === undefined) {
      return undefined
    }
    return { ...rowToSearchRow(representative, 'session-title'), score }
  }

  #fetchSessionRepresentative(sessionId: string): LexicalPartRow | undefined {
    const row = this.#db
      .query<LexicalPartRow, [string]>(`
        select
          pm.part_id as partId,
          pm.session_id as sessionId,
          pm.session_title as sessionTitle,
          pm.directory as directory,
          pm.message_id as messageId,
          pm.role as role,
          pm.time_created as timeCreated,
          pm.source as source,
          coalesce(f.text, '') as text,
          0 as bm25
        from lex_part_meta pm
        left join lex_part_fts f on f.rowid = pm.rowid
        where pm.session_id = ?
        order by pm.time_created
        limit 1
      `)
      .get(sessionId)
    return row ?? undefined
  }
}

function normalizeSource(source: string): SearchSource {
  if (source === 'session-title' || source === 'semantic-rescue') {
    return source
  }
  return 'text'
}

function firstBySession<T extends { sessionId: string }>(rows: readonly T[]): Map<string, T> {
  const output = new Map<string, T>()
  for (const row of rows) {
    if (!output.has(row.sessionId)) {
      output.set(row.sessionId, row)
    }
  }
  return output
}

function fuseScores(
  partRows: readonly LexicalPartRow[],
  sessionRows: readonly LexicalSessionRow[],
): Map<string, number> {
  const scores = new Map<string, number>()
  const partRanks = new Map<string, number>()
  let partRank = 0
  for (const row of partRows) {
    if (partRanks.has(row.sessionId)) {
      continue
    }
    partRank += 1
    partRanks.set(row.sessionId, partRank)
  }
  for (const [sessionId, rank] of partRanks) {
    scores.set(sessionId, (scores.get(sessionId) ?? 0) + 1 / (RRF_K + rank))
  }
  for (let index = 0; index < sessionRows.length; index += 1) {
    const row = sessionRows[index]
    if (row === undefined) {
      continue
    }
    const rank = index + 1
    scores.set(row.sessionId, (scores.get(row.sessionId) ?? 0) + 1 / (RRF_K + rank))
  }
  return scores
}

function rowToSearchRow(row: LexicalPartRow, source: SearchSource): Omit<SearchRow, 'score'> {
  return {
    sessionId: row.sessionId,
    sessionTitle: row.sessionTitle,
    directory: row.directory,
    messageId: row.messageId,
    partId: row.partId,
    role: row.role,
    timeCreated: row.timeCreated,
    text: row.text,
    source,
  }
}

const WHITESPACE_RUN = /\s+/gu
const TOKEN_SPLIT = /[^\p{L}\p{N}_]+/u

function normalizeText(text: string): string {
  return text.replaceAll(WHITESPACE_RUN, ' ').trim()
}

const SQLITE_BATCH_SIZE = 500

function batches(values: readonly string[]): readonly string[][] {
  const output: string[][] = []
  for (let index = 0; index < values.length; index += SQLITE_BATCH_SIZE) {
    output.push(values.slice(index, index + SQLITE_BATCH_SIZE))
  }
  return output
}

export type TermMatch = 'any' | 'all' | 'all-prefixes'

// FTS5 query sanitiser: drop operators, lowercase, quote each term, OR-join.
// Quoting blocks accidental syntax (dots, hyphens) and matches the benchmark
// behaviour that produced the R4 RRF result. All-terms queries AND word
// prefixes instead; the session table then matches terms across messages.
export function buildMatchQuery(query: string, mode: TermMatch): string {
  const terms = query
    .normalize('NFC')
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .map((term) => term.trim())
    .filter((term) => term.length >= MIN_TERM_LENGTH)
    .slice(0, MAX_QUERY_TERMS)
  if (terms.length === 0) {
    return ''
  }
  const groups = terms.map((term) => matchSpellings(term, mode === 'all-prefixes'))
  return groups.join(mode === 'any' ? ' OR ' : ' AND ')
}

/** Consecutive words in order. The last one matches as a prefix because people search while typing. */
export function buildPhraseQuery(query: string): string {
  const words = query.normalize('NFC').toLowerCase().split(TOKEN_SPLIT).filter(Boolean)
  if (words.length < MIN_PHRASE_WORDS) return ''
  return `"${words.slice(0, MAX_PHRASE_WORDS).join(' ')}"*`
}

function buildUserPrefixMatch(query: string): string {
  const terms = query
    .normalize('NFC')
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .map((term) => term.trim())
    .filter((term) => term.length >= MIN_TERM_LENGTH)
    .slice(0, 6)
  if (terms.length === 0) return ''
  return terms.map((term, index) => matchSpellings(term, index === terms.length - 1)).join(' AND ')
}

/** All words within one passage. A single word matches anywhere. */
export function buildNearbyQuery(query: string, prefix: boolean): string {
  const words = query
    .normalize('NFC')
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .filter((word) => word.length >= MIN_TERM_LENGTH)
    .slice(0, MAX_QUERY_TERMS)
  if (words.length < 2) return buildMatchQuery(query, prefix ? 'all-prefixes' : 'all')
  return `NEAR(${words.map((word) => `"${word}"${prefix ? '*' : ''}`).join(' ')}, ${NEARBY_WORDS})`
}

function matchSpellings(term: string, prefix: boolean): string {
  const quote = (spelling: string) => `"${spelling.replaceAll('"', '""')}"`
  const folded = foldSpelling(term)
  const undotted = dropUmlautDigraphs(folded)
  const spellings = [...new Set([term, folded])].map((spelling) =>
    prefix ? `${quote(spelling)}*` : quote(spelling),
  )
  if (undotted !== folded) spellings.push(quote(undotted))
  return spellings.length === 1 ? (spellings[0] ?? '') : `(${spellings.join(' OR ')})`
}

function spread<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items]
  const step = (items.length - 1) / Math.max(1, count - 1)
  return Array.from({ length: count }, (_, position) => items[Math.round(position * step)] as T)
}

const SESSION_FILTER_CACHE = new WeakMap<Database, readonly string[]>()

export function prepareSessionFilter(db: Database, sessionIds: readonly string[]): void {
  if (SESSION_FILTER_CACHE.get(db) === sessionIds) return
  db.exec('create temp table if not exists recall_session_filter (id text primary key)')
  db.transaction(() => {
    db.exec('delete from recall_session_filter')
    const insert = db.query<unknown, [string]>(
      'insert or ignore into recall_session_filter (id) values (?)',
    )
    for (const id of sessionIds) insert.run(id)
  })()
  SESSION_FILTER_CACHE.set(db, sessionIds)
}

export function searchFilters(options: SearchOptions): Filters {
  return {
    ...(options.sessionIds === undefined ? {} : { sessionIds: options.sessionIds }),
    ...(options.after === undefined ? {} : { after: options.after }),
    ...(options.before === undefined ? {} : { before: options.before }),
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    ...(options.excludeSessionIds === undefined
      ? {}
      : { excludeSessionIds: options.excludeSessionIds }),
    ...(options.onlySessionId === undefined ? {} : { onlySessionId: options.onlySessionId }),
  }
}

export function buildFilterClauses(
  db: Database,
  filters: Filters,
  params: (string | number)[],
  alias: 'pm' | 'sm' | 'tool',
): string {
  const clauses: string[] = []
  if (filters.sessionIds !== undefined) {
    prepareSessionFilter(db, filters.sessionIds)
    clauses.push(`${alias}.session_id in (select id from recall_session_filter)`)
  }
  if (filters.after !== undefined) {
    clauses.push(`${alias}.time_created >= ?`)
    params.push(filters.after)
  }
  if (filters.before !== undefined) {
    clauses.push(`${alias}.time_created <= ?`)
    params.push(filters.before)
  }
  if (filters.directory !== undefined) {
    clauses.push(`${alias}.directory = ?`)
    params.push(filters.directory)
  }
  if (filters.excludeSessionIds !== undefined && filters.excludeSessionIds.length > 0) {
    clauses.push(`${alias}.session_id not in (select value from json_each(?))`)
    params.push(JSON.stringify(filters.excludeSessionIds))
  }
  if (filters.onlySessionId !== undefined) {
    clauses.push(`${alias}.session_id = ?`)
    params.push(filters.onlySessionId)
  }
  return clauses.length === 0 ? '' : ` and ${clauses.join(' and ')}`
}
