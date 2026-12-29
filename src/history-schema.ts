import { pathToFileURL } from 'node:url'
import type { Database } from './sqlite.js'

function externalPartsClause(db: Database, tables: ReadonlySet<string>): string {
  if (!tables.has('session_part')) return ''
  db.function('recall_v2_part', projectionPart)
  return ` union all
      select sp.message_id || ':sp:' || printf('%08d', sp.ordinal) as id, sp.message_id, sp.session_id,
        recall_v2_part(sp.type, sp.data) as data, sp.time_updated
      from main.session_part sp where sp.type in ('text', 'tool')`
}

function legacyToolCalls(schema: string): string {
  return `
    select p.id, p.message_id, p.session_id, json_extract(p.data, '$.tool') as tool,
      json_extract(p.data, '$.state.input') as input,
      coalesce(json_extract(p.data, '$.state.output'), json_extract(p.data, '$.state.error')) as output,
      m.time_created, p.time_updated
    from ${schema}.part p join ${schema}.message m on m.id = p.message_id
    where json_extract(p.data, '$.type') = 'tool'`
}

function nativeToolColumns(data: string): string {
  return `json_extract(${data}, '$.name') as tool, json_extract(${data}, '$.state.input') as input,
      coalesce(
        (select group_concat(json_extract(c.value, '$.text'), char(10))
          from json_each(${data}, '$.state.content') c),
        json_extract(${data}, '$.state.error')
      ) as output`
}

function nativeToolCalls(tables: ReadonlySet<string>): string {
  const inline = `
    select m.id || ':tool:' || p.key as id, m.id as message_id, m.session_id,
      ${nativeToolColumns('p.value')}, m.time_created, m.time_updated
    from main.session_message m, json_each(m.data, '$.content') p
    where m.type = 'assistant' and json_extract(p.value, '$.type') = 'tool'`
  if (!tables.has('session_part')) return inline
  return `${inline} union all
    select sp.message_id || ':sp:' || printf('%08d', sp.ordinal), sp.message_id, sp.session_id,
      ${nativeToolColumns('sp.data')}, m.time_created, sp.time_updated
    from main.session_part sp join main.session_message m on m.id = sp.message_id
    where sp.type = 'tool'`
}

export function installHistorySchema(db: Database, legacyPath?: string): void {
  if (legacyPath !== undefined) {
    const uri = pathToFileURL(legacyPath)
    uri.searchParams.set('mode', 'ro')
    db.query('attach database ? as recall_legacy').run(uri.href)
  }
  const tables = new Set(
    db
      .query<{ name: string }>("select name from main.sqlite_master where type = 'table'")
      .all()
      .map((row) => row.name),
  )
  const legacySchema = legacyPath === undefined ? 'main' : 'recall_legacy'
  const legacyTables =
    legacyPath === undefined
      ? tables
      : new Set(
          db
            .query<{ name: string }>(
              "select name from recall_legacy.sqlite_master where type = 'table'",
            )
            .all()
            .map((row) => row.name),
        )
  const legacy = ['session', 'message', 'part'].every((name) => legacyTables.has(name))
  if (legacyPath !== undefined && !legacy)
    throw new Error('Configured legacyPath must contain V1 session, message and part tables')
  const native = ['session_v2', 'session_message'].every((name) => tables.has(name))
  if (!(legacy || native))
    throw new Error(
      'Unsupported OpenCode history schema: expected V1 history tables or V2 session projections',
    )
  const parentColumn = (schema: string, table: string) =>
    db
      .query<{ name: string }>(`pragma ${schema}.table_info(${table})`)
      .all()
      .some((column) => column.name === 'parent_id')
      ? 'parent_id'
      : 'null'
  const sessions = legacy
    ? `select id, title, directory, time_updated, ${parentColumn(legacySchema, 'session')} as parent_id from ${legacySchema}.session`
    : ''
  const messages = legacy
    ? `select id, session_id, data, time_created, time_updated, time_created as history_order from ${legacySchema}.message`
    : ''
  const parts = legacy
    ? `select id, message_id, session_id, data, time_updated from ${legacySchema}.part`
    : ''
  if (!native) {
    db.exec(`create temp view session as ${sessions}; create temp view part as ${parts}`)
    db.exec(`create temp view message as ${messages}`)
    db.exec(`create temp view tool_call as ${legacyToolCalls('main')}`)
    return
  }
  db.function('recall_v2_parts', projectionParts)
  const externalParts = externalPartsClause(db, tables)
  const oldSessions = legacy
    ? `${sessions} where id not in (select id from main.session_v2) union all `
    : ''
  const oldMessages = legacy
    ? `${messages} where session_id not in (select id from main.session_v2) union all `
    : ''
  const oldParts = legacy
    ? `${parts} where session_id not in (select id from main.session_v2) union all `
    : ''
  const oldToolCalls = legacy
    ? `${legacyToolCalls(legacySchema)} and p.session_id not in (select id from main.session_v2) union all `
    : ''
  db.exec(`
    create temp view tool_call as ${oldToolCalls}${nativeToolCalls(tables)};
    create temp view session as ${oldSessions}
      select s.id, coalesce(s.title, '') as title, s.directory,
        max(s.time_updated, coalesce((select max(m.time_updated) from main.session_message m where m.session_id = s.id), 0)) as time_updated,
        ${parentColumn('main', 'session_v2')} as parent_id
      from main.session_v2 s;
    create temp view message as ${oldMessages}
      select id, session_id,
        json_object('role', case type when 'assistant' then 'assistant' when 'system' then 'system'
          when 'location-switched' then 'system' when 'shell' then 'tool' else 'user' end) as data,
        time_created, time_updated, seq as history_order
      from main.session_message where type not in ('agent-switched', 'model-switched');
    create temp view part as ${oldParts}
      select m.id || ':' || printf('%08d', p.key) as id, m.id as message_id, m.session_id,
        p.value as data, m.time_updated
      from main.session_message m, json_each(recall_v2_parts(m.type, m.data)) p${externalParts};
  `)
}

type RecordValue = Partial<
  Record<
    | 'name'
    | 'mime'
    | 'state'
    | 'content'
    | 'type'
    | 'text'
    | 'error'
    | 'id'
    | 'input'
    | 'status'
    | 'skills'
    | 'files'
    | 'snapshot'
    | 'end'
    | 'shellID'
    | 'command'
    | 'output'
    | 'location'
    | 'directory'
    | 'summary'
    | 'recent'
    | 'filename'
    | 'tool'
    | 'callID'
    | 'hash',
    unknown
  >
>
function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {}
}
function array(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(record) : []
}
function text(value: unknown): RecordValue[] {
  return typeof value === 'string' && value.length > 0 ? [{ type: 'text', text: value }] : []
}
function file(value: RecordValue): RecordValue {
  // Attachments stay identifiable without copying base64 payloads into recall.
  return { type: 'file', filename: value.name, mime: value.mime }
}
function tool(value: RecordValue): RecordValue {
  const state = record(value.state)
  const content = array(state.content)
    .map((part) => (part.type === 'text' ? part.text : `[${String(part.type)} attachment omitted]`))
    .join('\n')
  const error = state.error === undefined ? undefined : JSON.stringify(state.error)
  return {
    type: 'tool',
    tool: value.name,
    callID: value.id,
    state: {
      input: state.input,
      status:
        state.status === 'error'
          ? 'failed'
          : state.status === 'streaming'
            ? 'pending'
            : state.status,
      output: content || error,
    },
  }
}

/** Match native SessionMessage semantics while keeping the common transcript model. */
export function projectionParts(type: string, data: string): string {
  const value = record(JSON.parse(data))
  let parts: RecordValue[] = []
  switch (type) {
    case 'user':
      parts = [
        ...array(value.skills).flatMap((skill) => text(skill.text)),
        ...text(value.text),
        ...array(value.files).map(file),
      ]
      break
    case 'assistant': {
      parts = array(value.content).flatMap((part) =>
        part.type === 'tool' ? [tool(part)] : part.type === 'text' ? text(part.text) : [],
      )
      const snapshot = record(value.snapshot)
      if (Array.isArray(snapshot.files))
        parts.push({ type: 'patch', hash: snapshot.end, files: snapshot.files })
      if (value.error !== undefined)
        parts.push({ type: 'text', text: `[Assistant error] ${JSON.stringify(value.error)}` })
      break
    }
    case 'system':
    case 'skill':
      parts = text(value.text)
      break
    case 'synthetic':
      parts = text(`[Synthetic context] ${String(value.text ?? '')}`)
      break
    case 'shell':
      parts = [
        {
          type: 'tool',
          tool: 'shell',
          callID: value.shellID,
          state: {
            input: { command: value.command },
            status:
              value.status === 'completed'
                ? 'completed'
                : value.status === 'running'
                  ? 'running'
                  : 'failed',
            output: record(value.output).output,
          },
        },
      ]
      break
    case 'location-switched':
      parts = text(`[Working directory changed] ${String(record(value.location).directory ?? '')}`)
      break
    case 'compaction':
      parts = text(
        `[Conversation checkpoint: ${String(value.status)}]\n${String(value.summary ?? '')}\n${String(value.recent ?? '')}`,
      )
      break
    default:
      break
  }
  return JSON.stringify(parts)
}

export function projectionPart(type: string, data: string): string {
  const value = record(JSON.parse(data))
  if (type === 'tool') return JSON.stringify(tool(value))
  if (type === 'text') return JSON.stringify({ type: 'text', text: String(value.text ?? '') })
  return '{}'
}
