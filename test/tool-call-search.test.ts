import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { HistorySources } from '../src/history-sources.js'
import { Database } from '../src/sqlite.js'
import { isRecallCall, toolOutputText } from '../src/tool-call-text.js'

const SENTENCE = 'The rule sits at enterprise level and is broader than'

describe('tool call search', () => {
  let root: string
  let source: Database
  let history: HistorySources
  let time: number

  const session = (id: string, title: string) =>
    source.query('insert into session_v2 values (?, ?, ?, ?)').run(id, title, '/project', time)
  const message = (id: string, sessionId: string, type: string, data: unknown) => {
    time += 1
    source
      .query('insert into session_message values (?, ?, ?, ?, ?, ?, ?)')
      .run(id, sessionId, type, time, time, time, JSON.stringify(data))
  }
  const toolCall = (name: string, input: unknown, output = 'done') => ({
    type: 'tool',
    id: 'call',
    name,
    state: { status: 'completed', input, content: [{ type: 'text', text: output }] },
  })
  const search = async (query: string, matchAll = false) =>
    (
      await history.search(
        query,
        { limit: 10, matchAll },
        { lexical: true, semantic: false, sync: false },
      )
    ).rows

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'recall-tool-call-'))
    time = Date.now() - 1000
    source = new Database(join(root, 'history.db'))
    source.exec(`
      create table session_v2(id text primary key, title text, directory text, time_updated integer);
      create table session_message(id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
      create table session_part(message_id text, session_id text, ordinal integer, type text, time_created integer, time_updated integer, data text);
    `)
    session('ses_sent', 'Teams investigation request')
    message('msg_ask', 'ses_sent', 'user', { text: 'please answer him' })
    message('msg_send', 'ses_sent', 'assistant', {
      content: [
        toolCall('execute', {
          code: `const message = \`<p>Did the check.\\n${SENTENCE} <code>secrets.yaml</code>.</p>\``,
        }),
      ],
    })
    session('ses_similar', 'Enterprise rule levels')
    message('msg_similar', 'ses_similar', 'user', {
      text: 'the enterprise level rule is broader and sits elsewhere than the other rule',
    })
    history = new HistorySources({
      sources: [{ id: 'v2', path: join(root, 'history.db'), indexPath: join(root, 'index.db') }],
    })
  })

  afterEach(() => {
    history.close()
    source.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('ranks the session that sent the exact sentence through a tool above similar chat text', async () => {
    history.syncLexical()
    const [first] = await search(SENTENCE)
    expect(first).toMatchObject({
      sessionId: 'ses_sent',
      messageId: 'msg_send',
      source: 'tool-input',
      phraseMatch: true,
    })
    expect(first?.excerpt).toContain(SENTENCE)
  })

  test.each(['rule sits at enterprise lev', 'Did the check. The rule sits', 'broader than secrets.yaml'])(
    'finds a phrase while typing and across line breaks and markup: %s',
    async (query) => {
      history.syncLexical()
      expect((await search(query))[0]?.sessionId).toBe('ses_sent')
    },
  )

  test('keeps a matching title above a short phrase mentioned in passing', async () => {
    session('ses_title', 'Herdr guidance sidebar search')
    message('msg_title', 'ses_title', 'user', { text: 'the search in the herdr sidebar misses results' })
    session('ses_mention', 'Something else')
    message('msg_mention', 'ses_mention', 'user', { text: 'also the herdr sidebar search is slow' })
    history.syncLexical()
    expect((await search('herdr sidebar search')).map((row) => row.sessionId)).toEqual([
      'ses_title',
      'ses_mention',
    ])
  })

  test('all-terms lookups cover tool input', async () => {
    history.syncLexical()
    expect((await search('secrets enterpr', true)).map((row) => row.sessionId)).toEqual([
      'ses_sent',
    ])
  })

  test('finds text the agent only read, below the session that wrote it', async () => {
    session('ses_read', 'Digest')
    message('msg_read', 'ses_read', 'assistant', {
      content: [toolCall('teams', { limit: 5 }, `${'filler '.repeat(500)} Joscha: ${SENTENCE} it`)],
    })
    history.syncLexical()
    const rows = await search(SENTENCE)
    expect(rows.slice(0, 2).map((row) => [row.sessionId, row.source])).toEqual([
      ['ses_sent', 'tool-input'],
      ['ses_read', 'tool-output'],
    ])
    expect(rows[1]?.excerpt).toContain(SENTENCE)
  })

  test('ignores tool output whose matching words are far apart', async () => {
    session('ses_log', 'Build log')
    message('msg_log', 'ses_log', 'assistant', {
      content: [
        toolCall('shell', { command: 'cat a' }, 'a zebra met another giraffe'),
        toolCall('shell', { command: 'cat b' }, `walrus ${'line '.repeat(200)} penguin`),
      ],
    })
    history.syncLexical()
    expect((await search('zebra giraffe'))[0]?.sessionId).toBe('ses_log')
    expect(await search('walrus penguin')).toEqual([])
  })

  test('ranks an exact phrase in chat above scattered words', async () => {
    session('ses_chat', 'Untitled')
    message('msg_chat', 'ses_chat', 'user', { text: `${'padding '.repeat(400)} ${SENTENCE} x` })
    history.syncLexical()
    const rows = await search(SENTENCE)
    expect(rows[0]).toMatchObject({ sessionId: 'ses_chat', source: 'text', phraseMatch: true })
    expect(rows[0]?.excerpt).toContain(SENTENCE)
  })

  test('follows external parts, edits and deleted sessions', async () => {
    source
      .query('insert into session_part values (?, ?, ?, ?, ?, ?, ?)')
      .run('msg_send', 'ses_sent', 1, 'tool', time, time, JSON.stringify(toolCall('shell', { command: 'kubectl drain zebranode' })))
    const chatRows = 4
    expect(history.syncLexical().indexedRows).toBe(chatRows + 2)
    expect((await search('zebranode'))[0]?.sessionId).toBe('ses_sent')
    expect(history.syncLexical().indexedRows).toBe(chatRows)

    time += 1
    source
      .query('update session_part set data = ?, time_updated = ?')
      .run(JSON.stringify(toolCall('shell', { command: 'kubectl drain giraffenode' })), time)
    source.query('update session_v2 set time_updated = ? where id = ?').run(time, 'ses_sent')
    history.syncLexical()
    expect(await search('zebranode')).toEqual([])
    expect((await search('giraffenode'))[0]?.sessionId).toBe('ses_sent')

    source.exec(`
      delete from session_part;
      delete from session_message where session_id = 'ses_sent';
      delete from session_v2 where id = 'ses_sent';
    `)
    history.syncLexical()
    expect(await search('giraffenode')).toEqual([])
  })

  test('backfills an index that was built before tool input was indexed', async () => {
    history.syncLexical()
    const index = new Database(join(root, 'index.db'))
    index.exec(`
      delete from tool_call_fts;
      delete from tool_call_meta;
      delete from metadata where key = 'tool_calls_seeded';
    `)
    index.close()
    history.syncLexical()
    expect((await search(SENTENCE))[0]?.sessionId).toBe('ses_sent')
  })

  test('shows the matching tool call as evidence in the session digest', async () => {
    history.syncLexical()
    const [hit] = await search(SENTENCE)
    const digest = history.sessionDigest(
      'ses_sent',
      { queries: [SENTENCE], hitPartIds: [hit?.partId ?? ''], limit: 3, chars: 400 },
      4000,
    )
    expect(digest?.passages.find((passage) => passage.hit)?.text).toContain(SENTENCE)
  })
})

test('skips past recall searches, which repeat the searched words', () => {
  const call = (tool: string, input: unknown) =>
    isRecallCall({ tool, input: JSON.stringify(input), output: 'enterprise rule' })
  expect(call('execute', { code: 'return tools.history_find({ queries: ["rule"] })' })).toBe(true)
  expect(call('history_search', { q: 'rule' })).toBe(true)
  expect(call('subagent', { agent: 'recall', prompt: 'rule' })).toBe(true)
  expect(call('subagent', { agent: 'scout', prompt: 'rule' })).toBe(false)
})

test('reads file lines, colored logs and embedded data as plain sentences', () => {
  const text = (tool: string, output: string) => toolOutputText({ tool, input: null, output })
  expect(text('read', '1: first half\n2: second half')).toBe('first half second half')
  expect(text('shell', '\u001b[31mfailed\u001b[0m to build')).toBe('failed to build')
  expect(text('shell', `before ${'QUJD'.repeat(100)} after`)).toBe('before after')
})
