import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import {
  normalizeSuggestions,
  typingDraftPrompt,
  typingSystemPrompt,
  typingTurnContext,
} from '../src/autocomplete.js'
import { type SuggestInput, situationText } from '../src/autocomplete-rpc.js'
import { hostDatabasePath } from '../src/config.js'
import { OllamaEmbeddingProvider } from '../src/embedding.js'
import { HistorySources } from '../src/history-sources.js'
import { type PromptExample, promptPrefix } from '../src/prompt-example.js'
import { readTurns } from './autocomplete-corpus.js'
import {
  earlierExampleFilter,
  followUp,
  grade,
  rubric,
  sampleTurns,
  wording,
} from './autocomplete-intent.js'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: 'string' },
    cases: { type: 'string', default: '24' },
    sessions: { type: 'string', default: '2000' },
    name: { type: 'string' },
    compare: { type: 'string' },
    history: { type: 'string', default: 'intent' },
    model: { type: 'string', default: 'claude/sonnet-5#none' },
    judge: { type: 'string', default: 'claude/sonnet-5.5#low' },
  },
})
if (!(values.output && ['prepare', 'run'].includes(positionals[0] ?? ''))) {
  throw new Error(
    'Usage: pnpm run eval:autocomplete prepare --output <private-dir> [--cases 24] or run --output <private-dir> --name <run> [--compare <run>] [--history none|style|intent]',
  )
}
const dir = resolve(values.output)
const casesPath = join(dir, 'cases.json')
const exec = promisify(execFile)
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
if (!['none', 'style', 'intent'].includes(values.history)) throw new Error('Unknown --history mode')
const styleOnly =
  'History examples show writing style only. Match the human’s brevity, language and casing. Ignore their topics, commands and names.'
const system = typingSystemPrompt(undefined, values.history === 'intent' ? undefined : styleOnly)

interface Case {
  id: string
  kind: string
  input: SuggestInput
  examples: PromptExample[]
  expected: string
}

function count(text: string) {
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Expected a positive integer: ${text}`)
  return n
}

async function prepare() {
  if (existsSync(casesPath))
    throw new Error('Cases already exist. Run against them or choose another --output directory.')
  const turns = readTurns(hostDatabasePath(), 'v2', true, count(values.sessions))
  const targets = sampleTurns(turns, count(values.cases))
  const history = new HistorySources()
  const provider = new OllamaEmbeddingProvider()
  const cases: Case[] = []
  try {
    for (const target of targets) {
      const cut = followUp(target.prompt)
      if (!cut) throw new Error('Missing draft boundary')
      const { kind, text, expected } = cut
      const users = target.users ?? []
      const input: SuggestInput = {
        sessionID: target.session,
        mode: 'typing',
        text,
        situation: situationText(target.situation),
        previousUser: users.at(-1) ?? '',
        recentUsers: users.slice(0, -1).map((s) => s.slice(0, 500)),
      }
      const examples = await history.promptExamples(promptPrefix(text), target.session, provider, {
        directory: target.directory,
        situation: input.situation,
        at: target.time,
        include: earlierExampleFilter(turns, target),
      })
      cases.push({ id: target.id, kind, input, examples, expected })
    }
  } finally {
    provider.close()
    history.close()
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(casesPath, JSON.stringify(cases, null, 2), { mode: 0o600, flag: 'wx' })
  console.log(
    `${cases.length} cases, ${cases.filter((c) => c.examples.length).length} with earlier Recall examples: ${casesPath}`,
  )
}

async function generate(model: string, system: string, prompt: string, cachedContext?: string) {
  const match = /^([\w.-]+)\/([^#]+)(?:#(.+))?$/u.exec(model)
  if (!match) throw new Error(`Expected provider/model#variant: ${model}`)
  const [, provider, id, variant] = match
  const method = cachedContext ? 'textWithCache' : 'textWithSystem'
  const body = {
    location: { directory: process.cwd() },
    input: { model: { id, variant }, system, cachedContext, prompt },
  }
  const { stdout } = await exec(
    'opencode',
    ['api', 'post', `/api/rpc/josxa.generate.${provider}/${method}`, '-d', JSON.stringify(body)],
    { timeout: 60000 },
  )
  const { output } = JSON.parse(stdout) as { output: { text: string; error?: string } }
  if (output.error) throw new Error(output.error)
  return output.text
}

async function evaluate(
  { id, kind, input, examples, expected }: Case,
  prior?: { suggestion: string; score: number; reason: string },
) {
  const context = typingTurnContext(input)
  const draft = typingDraftPrompt(input, examples)
  const raw = await generate(values.model, system, draft, context)
  const { suggestion, invalid } = completion(raw, input)
  const result = { id, kind, suggestion, ...wording(expected, suggestion) }
  if (invalid) return { ...result, score: 0, reason: 'Malformed completion' }
  if (!suggestion) return { ...result, score: 0, reason: 'No suggestion' }
  if (prior?.suggestion === suggestion)
    return { ...result, score: prior.score, reason: prior.reason }
  const request = JSON.stringify({
    context,
    draft: input.text,
    actualSuffix: expected,
    proposedSuffix: suggestion,
  })
  const judgment = await judgeSuggestion(request)
  return { ...result, ...judgment }
}

function completion(raw: string, input: SuggestInput) {
  try {
    const output = normalizeSuggestions(raw, input)
    const suggestion = [output.text, ...(output.continuations ?? [])]
      .join('')
      .slice(input.text.length)
    return { suggestion, invalid: false }
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('Autocomplete model returned')))
      throw error
    return { suggestion: '', invalid: true }
  }
}

async function judgeSuggestion(request: string) {
  const raw = await generate(values.judge, rubric, request)
  try {
    return grade(raw)
  } catch {
    return grade(
      await generate(
        values.judge,
        rubric,
        `${request}\nUse exactly this format: 2: reason. Choose 0, 1 or 2.`,
      ),
    )
  }
}

type Result = Awaited<ReturnType<typeof evaluate>>

function summary(rows: Result[]) {
  return {
    total: rows.length,
    match: rows.filter((r) => r.score === 2).length,
    partial: rows.filter((r) => r.score === 1).length,
    miss: rows.filter((r) => r.score === 0).length,
    empty: rows.filter((r) => !r.suggestion).length,
    firstFour: rows.filter((r) => r.four).length,
    exact: rows.filter((r) => r.exact).length,
    points: rows.reduce((sum, r) => sum + r.score, 0),
    possible: rows.length * 2,
  }
}

function runPath(name: string | undefined) {
  if (!(name && /^[a-zA-Z0-9_-]+$/u.test(name)) || name === 'cases')
    throw new Error('Specify a run label with --name')
  return join(dir, `${name}.json`)
}

async function run() {
  const path = runPath(values.name)
  const data = await readFile(casesPath, 'utf8')
  const cases = JSON.parse(data) as Case[]
  if (values.history === 'none') {
    for (const item of cases) item.examples = []
  }
  const corpus = digest(data)
  const judge = values.judge
  const grading = digest(rubric)
  const baseline = values.compare
    ? (JSON.parse(await readFile(runPath(values.compare), 'utf8')) as {
        corpus: string
        judge: string
        grading: string
        rows: Result[]
      })
    : undefined
  if (
    baseline &&
    (baseline.corpus !== corpus ||
      baseline.judge !== judge ||
      baseline.grading !== grading ||
      baseline.rows.length !== cases.length)
  ) {
    throw new Error('Comparison requires the same cases, judge and rubric')
  }
  const prompt = digest(
    JSON.stringify([
      system,
      ...cases.map((c) => [typingTurnContext(c.input), typingDraftPrompt(c.input, c.examples)]),
    ]),
  )
  const meta = { corpus, model: values.model, judge, grading, prompt, history: values.history }
  const saved = existsSync(path)
    ? (JSON.parse(await readFile(path, 'utf8')) as typeof meta & { rows: Result[] })
    : undefined
  if (
    saved &&
    (saved.rows.length >= cases.length ||
      saved.corpus !== corpus ||
      saved.prompt !== prompt ||
      saved.model !== values.model ||
      saved.judge !== judge ||
      saved.grading !== grading)
  ) {
    throw new Error('This label already identifies a complete or different run. Use a new --name.')
  }
  const rows: Result[] = saved?.rows ?? []
  for (const [i, item] of cases.entries()) {
    const prior = baseline?.rows[i]
    if (prior && prior.id !== item.id) throw new Error('Unpaired results')
    if (rows[i]?.id === item.id) continue
    rows.push(await evaluate(item, prior))
    await writeFile(path, JSON.stringify({ ...meta, rows }, null, 2), {
      mode: 0o600,
      flag: i === 0 ? 'wx' : 'w',
    })
  }
  const total = summary(rows)
  const groups = Object.fromEntries(
    [...Map.groupBy(rows, (r) => r.kind)].map(([kind, items]) => [kind, summary(items)]),
  )
  const deltas = baseline?.rows.map((row, i) => {
    const now = rows[i]
    if (!now || row.id !== now.id) throw new Error('Unpaired results')
    return now.score - row.score
  })
  const comparison = deltas && {
    against: values.compare,
    improved: deltas.filter((d) => d > 0).length,
    tied: deltas.filter((d) => d === 0).length,
    worse: deltas.filter((d) => d < 0).length,
  }
  const report = { ...meta, total, groups, comparison, rows }
  await writeFile(path, JSON.stringify(report, null, 2), { mode: 0o600 })
  console.log({ path, total, groups, comparison })
}

if (positionals[0] === 'prepare') await prepare()
else await run()
