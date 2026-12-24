import { expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Database } from '../src/sqlite.js'
import { assistantText, deduplicate, isHumanPrompt, originalPrompt, rankPairs, readPairs, scoreCompletion, type PromptPair } from '../scripts/autocomplete-corpus.js'
import { earlierExampleFilter, followUp, grade, sampleTurns, wording } from '../scripts/autocomplete-intent.js'

const pair = (id: string, time: number, session = id): PromptPair => ({ id, time, session, source: 'v2', directory: '/test', prompt: 'run the tests', situation: 'The changes are ready.' })

test('use pre-expansion prompts and exclude automation prefixes', () => {
  expect(originalPrompt(JSON.stringify({ text: 'huge expansion', metadata: { 'opencode-snippets:submitted': { text: '#review' } } }))).toBe('#review')
  expect(isHumanPrompt('Use grounded-search to find prices')).toBe(false)
  expect(isHumanPrompt('run the regression tests')).toBe(true)
  expect(assistantText('{"content":[{"type":"text","text":"Ready"},{"type":"tool-call","text":"Ignore"}]}')).toBe('Ready')
})

test('deduplicate fork copies before choosing held-out targets', () => {
  expect(deduplicate([pair('later', 20), pair('earlier', 10)]).map((p) => p.id)).toEqual(['earlier'])
})

test('retrieval cannot see future examples or the held-out session', () => {
  const target = pair('target', 20, 'heldout')
  const pairs = [pair('past', 10), pair('future', 30), pair('same-session', 5, 'heldout')]
  expect(rankPairs(pairs, [[1, 0], [1, 0], [1, 0]], target, 'run', [1, 0]).map((p) => p.id)).toEqual(['past'])
})

test('rewrite or answering the user is not an accepted completion', () => {
  expect(scoreCompletion('run the', 'run the tests', 'I will run tests').valid).toBe(false)
  expect(scoreCompletion('run the', 'run the tests', 'run the tests').exact).toBe(true)
  expect(scoreCompletion('run th', 'run the tests', 'run the build').nextWord).toBe(true)
  expect(scoreCompletion('', 'run the tests', 'please run the tests and then describe every single output').valid).toBe(false)
})

test('native corpus joins the preceding assistant text to the original TUI prompt', () => {
  const directory = mkdtempSync(join(tmpdir(), 'recall-autocomplete-'))
  const path = join(directory, 'source.db')
  const db = new Database(path)
  db.exec(`
    create table session_v2(id text, directory text, parent_id text, time_updated integer);
    create table session_message(id text, session_id text, type text, seq integer, time_created integer, data text);
    insert into session_v2 values('session', '/project', null, 5);
  `)
  const insert = db.query<unknown, [string, string, number, number, string]>(`insert into session_message values(?, 'session', ?, ?, ?, ?)`)
  insert.run('reply', 'assistant', 1, 1, JSON.stringify({ content: [{ type: 'text', text: 'The changes are ready.' }] }))
  insert.run('human', 'user', 2, 2, JSON.stringify({ agents: [], text: 'expanded', metadata: { 'opencode-snippets:submitted': { text: '#review' } } }))
  insert.run('automation', 'user', 3, 3, JSON.stringify({ text: 'Use grounded-search' }))
  db.close()
  try {
    const pairs = readPairs(path, 'v2', true)
    expect(pairs).toHaveLength(1)
    expect(pairs[0]).toMatchObject({ id: 'human', prompt: '#review', situation: 'The changes are ready.' })
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('read the visible V2 reply in part order and pair it only with the next submission', () => {
  const directory = mkdtempSync(join(tmpdir(), 'recall-turns-'))
  const path = join(directory, 'source.db')
  const db = new Database(path)
  db.exec(`
    create table session_v2(id text, directory text, parent_id text, time_updated integer, fork_session_id text, revert text);
    create table session_message(id text, session_id text, type text, seq integer, time_created integer, data text);
    create table session_part(message_id text, type text, ordinal integer, data text);
    insert into session_v2 values('s', '/project', null, 5, null, null);
    insert into session_message values('start','s','user',1,1,'{"agents":[],"text":"check the plan"}'),
      ('a','s','assistant',2,2,'{"content":[]}'),
      ('u','s','user',3,3,'{"agents":[],"text":"since the backup is late, delay the migration until Monday"}'),
      ('u2','s','user',4,4,'{"agents":[],"text":"another thought"}'),
      ('b','s','assistant',5,5,'{"content":[{"type":"text","text":"Other reply"}]}'),
      ('bot','s','user',6,6,'{"agents":[],"metadata":{"automation":{}},"text":"scheduled prompt"}');
    insert into session_part values ('a','text',2,'{"text":"Monday."}'),
      ('a','tool',1,'{"text":"hidden"}'), ('a','text',0,'{"text":"Ready on"}');
  `)
  db.close()
  try {
    expect(readPairs(path, 'v2', true)).toMatchObject([{ id: 'u', situation: 'Ready on Monday.' }])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('hold out the actual consequence while keeping the exact premise and cursor spacing', () => {
  const prompt = 'since the backup is delayed,  wait until Monday to migrate\n\nAnother unrelated request'
  expect(followUp(prompt)).toEqual({ kind: 'premise', text: 'since the backup is delayed,  ', expected: 'wait until Monday to migrate' })
  expect(followUp('we still need the backup, so keep the migration on hold')).toMatchObject({ text: 'we still need the backup, so ', expected: 'keep the migration on hold' })
  expect(followUp('since Monday')).toBeUndefined()
  expect(followUp('since this uses [Image 1], ask them for another copy')).toBeUndefined()
})

test('only earlier examples from other sessions survive, excluding copies of the reference', () => {
  const target = pair('held', 50_000)
  const past = { ...pair('1', 1), prompt: 'what is the plan?' }
  const turns = [past, { ...pair('2', 10, 'held'), prompt: 'same session' }, { ...pair('3', 51_000), prompt: 'future' }, pair('4', 12),
    { ...pair('5', 1), prompt: 'run [Image 1] the tests' }, { ...pair('6', 49_999), prompt: 'too recent' }]
  const include = earlierExampleFilter(turns, target)
  expect(turns.filter((p) => include(p.prompt))).toEqual([past])
})

test('sampling is independent of the read order and caps each conversation at one case', () => {
  const turns = ['A', 'A', 'B', 'C'].map((session, i) => ({
    ...pair(String(i), i, session),
    situation: 'The migration is planned for Friday. We need a backup before we can roll back safely.',
    prompt: `since the backup takes ${i} hours, move the migration to Monday`,
  }))
  const selected = sampleTurns(turns, 3)
  expect(sampleTurns(turns.reverse(), 3)).toEqual(selected)
  expect(new Set(selected.map(p => p.session)).size).toBe(3)
  expect(() => sampleTurns(turns, 4)).toThrow('Only 3')
})

test('wording scores only the hidden suffix and invalid judgments fail the run', () => {
  expect(wording('skip those filters now', 'Skip those filters now.')).toMatchObject({ four: true, exact: false })
  expect(wording('skip those filters now', '')).toMatchObject({ four: false, exact: false })
  expect(grade('2: same intent').score).toBe(2)
  expect(() => grade('4: unsupported score')).toThrow()
})
