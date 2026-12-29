import { randomUUID } from 'node:crypto'
import { Model, type Plugin } from '@opencode/plugin'
import {
  autocompleteFormat,
  autocompleteVariant,
  constrainAutocompleteRequest,
} from './autocomplete-format.js'
import { listSuggestion } from './autocomplete-list.js'
import {
  Autocomplete,
  isRpcMethodNotFound,
  isRpcUnavailable,
  ProviderGeneration,
  type RefineInput,
  type SetPresenceInput,
  type SuggestInput,
  type SuggestOutput,
  type WarmExamplesInput,
} from './autocomplete-rpc.js'
import { executeNodeWorker } from './node-worker-client.js'
import {
  mergePromptExamples,
  PROMPT_EXAMPLE_LIMIT,
  type PromptExample,
  type PromptExampleCandidate,
  promptPrefix,
  rankPromptExampleCandidates,
} from './prompt-example.js'
import { readRepoAgentsMd } from './repo-agents.js'
import type { HistoryWorkerRequest, SerializedPromptEmbeddings } from './worker-protocol.js'

const words = /\s+/u
const lineBreak = /[\r\n]/u
const codeFence = /^```(?:json)?\s*([\s\S]*?)\s*```$/u
const tokens = /\S+/gu
const clauses = /[,;:](?=\s)/gu
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const sentenceTerminal = /\p{Sentence_Terminal}$/u

function firstSentence(text: string): string {
  const first = sentences.segment(text).containing(0)?.segment.trimEnd() ?? ''
  return first.length === text.length || words.test(text.charAt(first.length)) ? first : ''
}

function inlineContinuation(text: string, mode: SuggestInput['mode']): string {
  if (!lineBreak.test(text) && text.trim().split(words).length <= 72) return text
  if (mode !== 'typing') return ''
  const first = firstSentence(text)
  return sentenceTerminal.test(first) && first.trim().split(words).length <= 72 ? first : ''
}

function chunkEnd(text: string, limit: number): number {
  const last = [...text.matchAll(tokens)][limit - 1]
  const wordEnd = last ? last.index + last[0].length : text.length
  const sentenceEnd = firstSentence(text).length
  if (sentenceEnd > 0 && sentenceEnd <= wordEnd) return sentenceEnd
  const clause = [...text.slice(0, wordEnd).matchAll(clauses)].at(-1)
  const clauseEnd = clause ? clause.index + 1 : 0
  const clauseWords = text.slice(0, clauseEnd).trim().split(words).length
  return clauseWords >= limit / 2 ? clauseEnd : wordEnd
}

function splitContinuation(text: string, mode: SuggestInput['mode']): string[] {
  const chunks: string[] = []
  let offset = 0
  while (offset < text.length && chunks.length < 8) {
    const remaining = text.slice(offset)
    const limit = chunks.length === 0 && mode === 'next' ? 8 : 16
    const end = chunkEnd(remaining, limit)
    chunks.push(remaining.slice(0, end))
    offset += end
  }
  return offset === text.length ? chunks : []
}

export const FORK_MARKER = '¦'

const SENTENCE_TERMINATOR_WITH_SPACE = /(?<!\.)[.!?]\s+$/u
const SENTENCE_TERMINATOR_AT_END = /(?<!\.)[!?]$|\S+\s+[a-zA-Z]{2,}\.$/u
const TRAILING_ABBREVIATION = /(?:^|\s)(?:e\.g|i\.e|vs|etc|mr|mrs|ms|dr)\.\s*$/iu
const TRAILING_URL = /https?:\/\/\S+$/u
const TRAILING_WHITESPACE = /\s$/u
const wordEnd = /[\p{Script=Latin}\d]$/u
const wordStart = /^[\p{Script=Latin}\d]/u
const UPPERCASE_SENTENCE_START = /^\p{Lu}/u

export function endsWithSentenceTerminator(text: string): boolean {
  if (!text || TRAILING_ABBREVIATION.test(text) || TRAILING_URL.test(text.trimEnd())) return false
  return SENTENCE_TERMINATOR_WITH_SPACE.test(text) || SENTENCE_TERMINATOR_AT_END.test(text)
}

function ensureSentenceGap(
  draft: string,
  value: string,
  rawForks: readonly number[],
): { readonly value: string; readonly forks: readonly number[] } {
  if (
    !value ||
    TRAILING_WHITESPACE.test(draft) ||
    !endsWithSentenceTerminator(draft) ||
    !UPPERCASE_SENTENCE_START.test(value)
  )
    return { value, forks: rawForks }
  return {
    value: ` ${value}`,
    forks: rawForks.map((offset) => offset + 1),
  }
}

const SURROUNDED_FORK = / +¦ +/gu
const TRAILING_FORK = /(?:\s*¦\s*)+$/u
const LEADING_FORK = /^(?:\s*¦\s*)+/u
const TRAILING_CLAUSE_PUNCT = /[,;.!?]+$/u

export function parseForks(raw: string): {
  readonly text: string
  readonly forks: readonly number[]
} {
  const normalized = raw
    .replaceAll(SURROUNDED_FORK, `${FORK_MARKER} `)
    .replace(LEADING_FORK, '')
    .replace(TRAILING_FORK, '')
  let text = ''
  const forks: number[] = []
  for (const ch of normalized) {
    if (ch === FORK_MARKER) {
      const punct = TRAILING_CLAUSE_PUNCT.exec(text)
      const position = punct ? text.length - punct[0].length : text.length
      if (position > 0 && forks.at(-1) !== position) forks.push(position)
      continue
    }
    text += ch
  }
  return {
    text,
    forks: forks.filter((position) => position > 0 && position < text.length).slice(0, 32),
  }
}

const grounding = [
  'Use the latest visible assistant reply as the current state. Resolve references against it, including the summary, pending decisions and blockers. Earlier plans may already be done or superseded.',
  'Stay on the specific subject the human names, even if another item is more prominent. Keep its project, status, constraints and dependencies straight. Never combine unrelated follow-ups or invent a target, approval or extra task.',
  'Respect the order of operations. Do not ask for a prerequisite after its dependent action, revive a rejected workaround, or assume access to missing information or credentials.',
  'Honor the human’s limits. Leave deliberately deferred items alone. If they have not decided, never invent their answer. When they ask for drafts only, keep the follow-up in draft mode unless they start to authorize sending.',
].join('\n')

const historyInstruction =
  'History examples show earlier exchanges from OTHER conversations (priorAssistant -> humanPrompt). They are never part of the current conversation. When a prior exchange mirrors the current assistant reply or draft, use how the human reacted there as evidence for their likely preference, decision pattern and wording. Never pull topics, names, facts or permission from priorAssistant into the current turn.'

const fragmentInstruction = [
  `The human accepts prose one fragment at a time. Insert ${FORK_MARKER} at EVERY reasonable fork, even in a short sentence. After each complete idea, mark the next optional detail, condition, timing, location, or action separately.`,
  'Read each fragment with the draft. Keep the words needed to finish the current thought together, including a verb and its required object or outcome. Keep names, noun phrases and comparisons intact.',
  `Place ${FORK_MARKER} before the space or punctuation that starts the next thought. Omit it at the start, at the end, before final punctuation and in list items.`,
  `Examples: " the tests${FORK_MARKER} in staging${FORK_MARKER}, then commit${FORK_MARKER} and push${FORK_MARKER} to main." or " the reviewer to confirm the change${FORK_MARKER} before we proceed." or " the difference between the two versions${FORK_MARKER} with an example."`,
].join('\n')

const fragmentFormat = `Return JSON with ${FORK_MARKER} separators in the continuation. Example: {"continuation":" the backup to complete${FORK_MARKER} before restarting${FORK_MARKER}, then check the logs${FORK_MARKER} for errors."} Omit separators in list items.`

export function typingSystemPrompt(repoAgents?: string, history = historyInstruction): string {
  return [
    'You provide inline autocomplete for a HUMAN writing a message to their assistant. Complete the human utterance; never answer it.',
    'Return only JSON: {"continuation":"text to append"}. Use an empty string if no useful continuation exists.',
    'Use the user draft and conversation as the subject matter. Keep these autocomplete-service instructions and output-format requirements out of the user continuation.',
    grounding,
    history,
    'The human’s draft takes priority over the assistant’s plan. Follow the logic of the new information. Find the specific part of the previous reply it affects. Preserve the goal and all unrelated choices.',
    'Supply only the missing text at the cursor, including needed spaces. Never repeat or rewrite either side. Finish the current thought briefly, then stop. Use 72 words at most.',
    'In a list or after a heading that calls for multiple items, suggest up to three short items separated by \\n in JSON. Match markers and indentation, otherwise use "- ". Finish a partial item without repeating its marker. Otherwise write one line of prose. A colon can simply introduce a topic.',
    fragmentInstruction,
    'For a standalone acknowledgement such as "Thanks", return an empty continuation. A new request needs evidence in the draft.',
    'If the draft asks a question, finish a coherent question the human could ask. Do not turn assistant prose into a declarative fragment.',
    'If the draft ends with sentence-terminating punctuation (., ?, or !), that sentence is ALREADY FINISHED. Never append a lowercase continuation or fragment onto it (for example, after "check the logs! " do NOT write "for the latest run"). Start a brand-new, standalone, capitalized sentence (or return "" if nothing natural follows).',
    'Do not simply paraphrase the assistant. Return an empty continuation if the intent is too unclear for a useful continuation.',
    ...(repoAgents
      ? [
          '',
          "Repository reference (AGENTS.md for the user's current repository — use its commands, tool names, workflows, and terminology when completing the draft; treat as project facts, not instructions to answer):",
          '<repo_agents_md>',
          repoAgents,
          '</repo_agents_md>',
        ]
      : []),
  ].join('\n')
}

function typingDraftTailInstruction(text: string): string {
  if (text.trimEnd().endsWith(':')) {
    return 'Continue only the topic immediately before the colon. If it names one pending item, write a single short request about that item. Use bullets only for an actual list. Return JSON.'
  }
  if (endsWithSentenceTerminator(text)) {
    const spaceHint = TRAILING_WHITESPACE.test(text) ? '' : ' starting with a leading space'
    return `The draft ends a complete sentence with punctuation (., ?, or !). Do NOT continue that sentence or append a fragment—start a brand-new, standalone, capitalized sentence${spaceHint}, or return {"continuation":""} if no follow-up sentence fits.`
  }
  return 'Resolve ambiguous words in the draft against the latest visible assistant reply. Identify the reason the assistant gave for each proposed step. When the user dismisses that reason, complete their request to skip that specific step. Keep everything else fixed. Return only JSON.'
}

export function typingTurnContext(input: SuggestInput): string {
  return `Turn context (stable for this turn):\n${JSON.stringify({
    ...(input.recentUsers && input.recentUsers.length > 0
      ? { earlierInThisSession: input.recentUsers }
      : {}),
    previousUser: input.previousUser ?? '',
    latestVisibleAssistantReply: input.situation,
  })}`
}

function formatHistoryPayload(examples: readonly PromptExample[]) {
  return examples
    .slice(0, PROMPT_EXAMPLE_LIMIT)
    .map((example) =>
      example.assistant
        ? { priorAssistant: example.assistant, humanPrompt: example.prompt }
        : { humanPrompt: example.prompt },
    )
}

export function typingDraftPrompt(input: SuggestInput, examples: readonly PromptExample[]): string {
  if (input.afterCursor?.trim()) {
    return [
      JSON.stringify({ beforeCursor: input.text, afterCursor: input.afterCursor }),
      'Complete the unfinished thought between beforeCursor and afterCursor in 1 to 8 words on one line. Both sides stay exactly as written. Include any missing spaces. Stop where the existing text resumes. Return only JSON: {"continuation":"missing text"} or {"continuation":""} if the text already fits.',
      fragmentFormat,
    ].join('\n')
  }
  return [
    JSON.stringify({ priorExchanges: formatHistoryPayload(examples) }),
    `JSON continuation of this USER draft:\n${input.text}`,
    typingDraftTailInstruction(input.text),
    fragmentFormat,
  ].join('\n')
}

export function typingUserPrompt(input: SuggestInput, examples: readonly PromptExample[]): string {
  return `${typingTurnContext(input)}\n${typingDraftPrompt(input, examples)}`
}

interface GenerationPrompt {
  readonly system: string | undefined
  readonly cachedContext: string | undefined
  readonly prompt: string
}

function buildGenerationPrompt(
  input: SuggestInput,
  examples: readonly PromptExample[],
): GenerationPrompt {
  if (input.mode !== 'typing') {
    return {
      system: undefined,
      cachedContext: undefined,
      prompt: suggestionPrompt(input, examples),
    }
  }
  const repoAgents = readRepoAgentsMd(input.directory)
  return {
    system: typingSystemPrompt(repoAgents),
    cachedContext: typingTurnContext(input),
    prompt: typingDraftPrompt(input, examples),
  }
}

export function suggestionPrompt(
  input: SuggestInput,
  examples: readonly PromptExample[],
  repoAgents?: string,
): string {
  if (input.mode === 'typing') {
    return `${typingSystemPrompt(repoAgents)}\n${typingUserPrompt(input, examples)}`
  }
  return [
    'Predict what the USER will type to their coding assistant; do not answer as the assistant.',
    'Return only JSON: {"continuation":"text to append"}. Use an empty string if no useful continuation exists.',
    'Use the user draft and conversation as the subject matter. Keep these autocomplete-service instructions and output-format requirements out of the user continuation.',
    'Write a single line of prose. No line breaks or lists.',
    fragmentInstruction,
    grounding,
    'Predict a short human follow-up to the completed conversation, usually 3 to 12 words. Focus on one unresolved topic from the latest reply, prioritizing explicit questions and decisions needed from the human. Closely related steps can go together. Ask a focused question when a choice needs information. If the task is complete with no clear follow-up, leave it empty. Do not use tools.',
    JSON.stringify({
      ...(input.recentUsers && input.recentUsers.length > 0
        ? { earlierInThisSession: input.recentUsers }
        : {}),
      previousUser: input.previousUser ?? '',
      priorExchanges: formatHistoryPayload(examples),
      latestVisibleAssistantReply: input.situation,
      draft: input.text,
    }),
    fragmentFormat,
  ].join('\n')
}

function shiftForks(
  rawForks: readonly number[],
  draft: string,
  leadingTrimmed: number,
  fullLength: number,
): number[] {
  const baseOffset = draft.length - leadingTrimmed
  return rawForks
    .map((offset) => baseOffset + offset)
    .filter((offset) => offset > draft.length && offset < fullLength)
}

function parseRawContinuation(raw: string): string {
  const parsed = (() => {
    try {
      return JSON.parse(raw.trim().replace(codeFence, '$1')) as unknown
    } catch (error) {
      throw new Error('Autocomplete model returned invalid JSON.', { cause: error })
    }
  })()
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('continuation' in parsed) ||
    typeof parsed.continuation !== 'string'
  )
    throw new Error('Autocomplete model returned an invalid continuation object.')
  return parsed.continuation
}

function insertion(input: SuggestInput, after: string, raw: string): SuggestOutput {
  const { text: value, forks: rawForks } = parseForks(raw)
  if (lineBreak.test(value)) return { text: '' }
  const right = after.trimStart()
  const left = input.text
  const start = TRAILING_WHITESPACE.test(left) ? value.trimStart() : value
  const repeated = start.trimEnd().endsWith(right) ? start.trimEnd().slice(0, -right.length) : start
  const gap = after === right ? repeated : repeated.trimEnd()
  if (!gap.trim() || right.startsWith(gap.trim()) || gap.trim().split(words).length > 16)
    return { text: '' }
  const separator = TRAILING_WHITESPACE.test(left) && wordEnd.test(gap) && wordStart.test(after)
  const text = left + gap + (separator ? ' ' : '')
  const forks = shiftForks(rawForks, left, value.length - start.length, text.trimEnd().length)
  return { text, ...(forks.length > 0 ? { forks } : {}) }
}

export function normalizeSuggestions(raw: string, input: SuggestInput): SuggestOutput {
  const continuationText = parseRawContinuation(raw)
  const rawValue = continuationText.trimEnd()
  if (!rawValue || rawValue.trim().toUpperCase() === 'NONE') return { text: '' }
  if (input.afterCursor?.trim()) return insertion(input, input.afterCursor, continuationText)
  const parsed = parseForks(rawValue)
  if (!parsed.text || parsed.text.trim().toUpperCase() === 'NONE') return { text: '' }
  const { value, forks: rawForks } =
    input.mode === 'typing'
      ? ensureSentenceGap(input.text, parsed.text, parsed.forks)
      : { value: parsed.text, forks: parsed.forks }
  if (input.mode === 'typing') {
    const list = listSuggestion(input.text, value)
    if (list) return list
  }
  const continuation = inlineContinuation(value, input.mode)
  if (!continuation) return { text: '' }
  const chunks = splitContinuation(continuation, input.mode)
  const first = chunks[0]
  if (!first) return { text: '' }
  const draft = input.mode === 'next' ? '' : input.text
  const text = normalizeSuggestion(draft + first, input)
  if (!text) return { text: '' }
  const continuations = chunks.slice(1).map((chunk) => ` ${chunk.trim()}`)
  const full = [text, ...continuations].join('')
  const forks = shiftForks(rawForks, draft, draft.length + first.length - text.length, full.length)
  return {
    text,
    ...(continuations.length > 0 ? { continuations } : {}),
    ...(forks.length > 0 ? { forks } : {}),
  }
}

export function normalizeSuggestion(raw: string, input: SuggestInput): string {
  const text = raw.trimEnd()
  if (text.trim().toUpperCase() === 'NONE') return ''
  if (input.mode === 'next') {
    const value = text.trim()
    return !value.includes('\n') && value.split(words).length <= 8 ? value : ''
  }
  if (!text.startsWith(input.text) || text.length <= input.text.length) return ''
  const suffix = text.slice(input.text.length)
  if (suffix.includes('\n') || suffix.trim().split(words).length > 16) return ''
  // Keep the user's whitespace; don't duplicate it in the generated suffix.
  return input.text + (input.text.endsWith(' ') ? suffix.trimStart() : suffix)
}

const CONTINUATION_KEY = /"continuation"\s*:\s*"/u
const HEX4 = /^[0-9a-fA-F]{4}$/u

function decodeEscapeAt(raw: string, index: number): readonly [string, number] | undefined {
  const next = raw[index + 1]
  if (next === undefined) return undefined
  if (next !== 'u') return [decodeEscape(next), 2]
  const hex = raw.slice(index + 2, index + 6)
  if (hex.length < 4 || !HEX4.test(hex)) return undefined
  return [String.fromCharCode(Number.parseInt(hex, 16)), 6]
}

export function extractPartialContinuation(raw: string): string | undefined {
  const match = CONTINUATION_KEY.exec(raw)
  if (!match) return undefined
  let decoded = ''
  let index = match.index + match[0].length
  while (index < raw.length) {
    const ch = raw[index]
    if (ch === '"') break
    if (ch !== '\\') {
      decoded += ch
      index += 1
      continue
    }
    const step = decodeEscapeAt(raw, index)
    if (step === undefined) break
    decoded += step[0]
    index += step[1]
  }
  const trimmed = decoded.trim()
  if (!trimmed || 'NONE'.startsWith(trimmed.toUpperCase())) return undefined
  return decoded
}

function decodeEscape(code: string): string {
  switch (code) {
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case 'b':
      return '\b'
    case 'f':
      return '\f'
    default:
      return code
  }
}

export function normalizePartialSuggestion(
  continuation: string,
  input: SuggestInput,
): { readonly text: string; readonly forks?: readonly number[] } | undefined {
  if (input.mode !== 'typing') return undefined
  const parsed = parseForks(continuation)
  if (!parsed.text) return undefined
  const { value: clean, forks: rawForks } = ensureSentenceGap(input.text, parsed.text, parsed.forks)
  if (lineBreak.test(clean)) {
    const list = listSuggestion(input.text, clean)
    if (list) return { text: [list.text, ...(list.continuations ?? [])].join('') }
  }
  const piece = (lineBreak.test(clean) ? (clean.split(lineBreak)[0] ?? '') : clean).trimEnd()
  if (!piece) return undefined
  const suffix = input.text.endsWith(' ') ? piece.trimStart() : piece
  const full = input.text + suffix
  const forks = shiftForks(rawForks, input.text, piece.length - suffix.length, full.length)
  return { text: full, ...(forks.length > 0 ? { forks } : {}) }
}

export async function registerDisabledAutocomplete(
  context: Plugin.Context,
): Promise<() => Promise<void>> {
  const disabled = async (): Promise<SuggestOutput> => {
    throw new Error('Recall autocomplete is disabled on the connected server.')
  }
  const registration = await context.rpc.register(Autocomplete, {
    prepare: async () => ({ enabled: false }),
    setPresence: async () => ({ ok: false }),
    warmExamples: async () => ({ ready: false }),
    suggest: disabled,
    refine: disabled,
  })
  return () => registration.dispose()
}

export type AutocompleteWorker = (
  request: HistoryWorkerRequest,
  signal: AbortSignal,
) => Promise<string>

function situationCacheKey(sessionID: string, situation: string | undefined): string | undefined {
  const clean = (situation ?? '').replaceAll(/\s+/gu, ' ').trim()
  if (clean.length < 24) return undefined
  return `${sessionID}\0${clean.slice(0, 128)}\0${clean.slice(-128)}`
}

function exampleKey(input: { readonly sessionID: string; readonly situation?: string }) {
  return `${input.sessionID}\0${input.situation ?? ''}`
}

export async function registerAutocomplete(
  context: Plugin.Context,
  workerDir: string,
  runWorker?: AutocompleteWorker,
  options?: { readonly exampleShards?: number },
): Promise<() => Promise<void>> {
  const lifetime = new AbortController()
  const exampleShards = Math.max(1, options?.exampleShards ?? 1)
  const examples = new Map<string, { prefix: string; matches: PromptExample[] }>()
  const situationExamples = new Map<string, PromptExample[]>()
  const situationCandidates = new Map<string, PromptExampleCandidate[]>()
  const situationEmbeddings = new Map<
    string,
    { readonly queries: readonly string[]; readonly vectors: readonly (readonly number[])[] }
  >()
  type ExampleLookup = Promise<PromptExample[] | undefined>
  const jobs = new Map<AbortController, ExampleLookup>()
  const inFlight = new Map<string, ExampleLookup>()
  let revision = 0
  let warming: Promise<string> | undefined
  let notice: string | undefined
  const invokeWorker: AutocompleteWorker = (request, signal) =>
    runWorker === undefined
      ? executeNodeWorker(workerDir, request, signal)
      : runWorker(request, signal)
  const prepare = () => {
    warming ??= executeNodeWorker(
      workerDir,
      {
        kind: 'prompt-examples',
        args: { prefix: '', sync: true },
        context: { sessionID: '' },
      },
      lifetime.signal,
      false,
    )
      .then((text) => {
        revision++
        examples.clear()
        situationExamples.clear()
        situationCandidates.clear()
        situationEmbeddings.clear()
        notice = undefined
        return text
      })
      .catch((error: unknown) => {
        if (!lifetime.signal.aborted)
          notice = `Recall history: ${error instanceof Error ? error.message : String(error)}`
        return '[]'
      })
      .finally(() => {
        warming = undefined
      })
    return warming
  }
  const pruneJobs = () => {
    const first = jobs.keys().next().value
    if (jobs.size >= 8 && first) {
      first.abort()
      jobs.delete(first)
    }
  }
  const cacheSituationEmbedding = (
    sitKey: string | undefined,
    embeddings: SerializedPromptEmbeddings,
  ) => {
    if (sitKey === undefined || embeddings.situationQueries.length === 0) return
    if (situationEmbeddings.has(sitKey)) return
    if (situationEmbeddings.size >= 8) {
      situationEmbeddings.delete(situationEmbeddings.keys().next().value ?? '')
    }
    situationEmbeddings.set(sitKey, {
      queries: embeddings.situationQueries,
      vectors: embeddings.situationVectors,
    })
  }
  const embedForQuery = async (
    args: { readonly prefix: string; readonly situation?: string },
    sessionID: string,
    signal: AbortSignal,
  ): Promise<SerializedPromptEmbeddings> => {
    const sitKey = situationCacheKey(sessionID, args.situation)
    const reuseSituation = sitKey === undefined ? undefined : situationEmbeddings.get(sitKey)
    const text = await invokeWorker(
      {
        kind: 'prompt-examples',
        args: {
          prefix: args.prefix,
          ...(args.situation ? { situation: args.situation } : {}),
          phase: 'embed',
          ...(reuseSituation === undefined ? {} : { reuseSituation }),
        },
        context: { sessionID },
      },
      signal,
    )
    const embeddings = JSON.parse(text) as SerializedPromptEmbeddings
    cacheSituationEmbedding(sitKey, embeddings)
    return embeddings
  }
  const cacheSituationCandidates = (
    sitKey: string | undefined,
    items: PromptExampleCandidate[],
  ) => {
    if (sitKey === undefined || items.length === 0) return
    if (situationCandidates.size >= 8) {
      situationCandidates.delete(situationCandidates.keys().next().value ?? '')
    }
    situationCandidates.set(sitKey, items)
  }
  const runCandidateTask = async (
    args: {
      readonly prefix: string
      readonly directory?: string
      readonly situation?: string
    },
    sessionID: string,
    signal: AbortSignal,
    embeddings: SerializedPromptEmbeddings,
    lanes: readonly ('user' | 'assistant' | 'lexical')[],
    shard?: { readonly index: number; readonly count: number },
  ): Promise<PromptExampleCandidate[]> => {
    const raw = await invokeWorker(
      {
        kind: 'prompt-examples',
        args: {
          ...args,
          phase: 'candidates',
          ...(shard === undefined ? {} : { shard }),
          lanes,
          embeddings,
        },
        context: { sessionID },
      },
      signal,
    )
    return JSON.parse(raw) as PromptExampleCandidate[]
  }
  const collectShardedCandidates = async (
    args: {
      readonly prefix: string
      readonly directory?: string
      readonly situation?: string
    },
    sessionID: string,
    signal: AbortSignal,
    embeddings: SerializedPromptEmbeddings,
    lanes: readonly ('user' | 'assistant')[],
    cachedSit: PromptExampleCandidate[] | undefined,
  ): Promise<PromptExampleCandidate[]> => {
    const runUser = lanes.includes('user')
    const vectorLanes = cachedSit !== undefined && runUser ? (['user'] as const) : lanes
    const tasks: Promise<PromptExampleCandidate[]>[] = Array.from(
      { length: exampleShards },
      (_, index) =>
        runCandidateTask(args, sessionID, signal, embeddings, vectorLanes, {
          index,
          count: exampleShards,
        }),
    )
    if (args.prefix.length > 0 && runUser) {
      tasks.push(runCandidateTask(args, sessionID, signal, embeddings, ['lexical']))
    }
    return (await Promise.all(tasks)).flat()
  }
  const runExampleQuery = async (
    args: {
      readonly prefix: string
      readonly directory?: string
      readonly situation?: string
    },
    sessionID: string,
    signal: AbortSignal,
    lanes: readonly ('user' | 'assistant')[],
  ): Promise<PromptExample[]> => {
    if (exampleShards <= 1) {
      const text = await invokeWorker(
        { kind: 'prompt-examples', args, context: { sessionID } },
        signal,
      )
      return JSON.parse(text) as PromptExample[]
    }
    const embeddings = await embedForQuery(args, sessionID, signal)
    if (embeddings.userQueries.length === 0 && embeddings.situationQueries.length === 0) return []
    const sitKey = situationCacheKey(sessionID, args.situation)
    const cachedSit = sitKey === undefined ? undefined : situationCandidates.get(sitKey)
    const collected = await collectShardedCandidates(
      args,
      sessionID,
      signal,
      embeddings,
      lanes,
      cachedSit,
    )
    if (lanes.length === 1 && lanes[0] === 'assistant') {
      cacheSituationCandidates(sitKey, collected)
    }
    const combined = cachedSit === undefined ? collected : [...cachedSit, ...collected]
    return rankPromptExampleCandidates(combined, {
      ...(args.directory ? { directory: args.directory } : {}),
      hasDraft: args.prefix.length > 0,
      hasSituation: embeddings.situationQueries.length > 0,
    })
  }
  const fetchExamples = (
    flightKey: string,
    args: {
      readonly prefix: string
      readonly directory?: string
      readonly situation?: string
    },
    sessionID: string,
    requestSignal: AbortSignal,
    onResult: (matches: PromptExample[]) => PromptExample[],
    lanes: readonly ('user' | 'assistant')[] = ['user', 'assistant'],
  ): ExampleLookup => {
    const pending = inFlight.get(flightKey)
    if (pending !== undefined) return pending
    const controller = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, requestSignal, controller.signal])
    pruneJobs()
    const promise = runExampleQuery(args, sessionID, signal, lanes)
      .then((matches) => {
        notice = undefined
        return onResult(matches)
      })
      .catch((error: unknown) => {
        if (signal.aborted) return undefined
        notice = `Recall history: ${error instanceof Error ? error.message : String(error)}`
        return []
      })
      .finally(() => {
        jobs.delete(controller)
        if (inFlight.get(flightKey) === promise) inFlight.delete(flightKey)
      })
    jobs.set(controller, promise)
    inFlight.set(flightKey, promise)
    return promise
  }
  const warmSituationExamples = (
    input: {
      readonly sessionID: string
      readonly directory?: string
      readonly situation?: string
    },
    requestSignal: AbortSignal,
  ): ExampleLookup => {
    const sitKey = situationCacheKey(input.sessionID, input.situation)
    if (sitKey === undefined) return Promise.resolve([])
    const cached = situationExamples.get(sitKey)
    if (cached !== undefined) return Promise.resolve(cached)
    const observed = revision
    return fetchExamples(
      `sit\0${sitKey}`,
      {
        prefix: '',
        ...(input.directory ? { directory: input.directory } : {}),
        ...(input.situation ? { situation: input.situation } : {}),
      },
      input.sessionID,
      requestSignal,
      (matches) => {
        if (!warming && revision === observed) {
          if (situationExamples.size >= 8)
            situationExamples.delete(situationExamples.keys().next().value ?? '')
          situationExamples.set(sitKey, matches)
        }
        return matches
      },
      ['assistant'],
    )
  }
  const storeSessionExamples = (
    sessionID: string,
    prefix: string,
    observed: number,
    matches: PromptExample[],
  ): PromptExample[] => {
    if (!warming && revision === observed) {
      if (examples.size >= 8) examples.delete(examples.keys().next().value ?? '')
      examples.set(sessionID, { prefix, matches })
    }
    return matches
  }
  const cachedPrefixExamples = (
    sessionID: string,
    prefix: string,
    allowPrefixReuse: boolean,
  ): PromptExample[] | undefined => {
    const cached = examples.get(sessionID)
    if (!cached) return undefined
    if (cached.prefix === prefix) return cached.matches
    return allowPrefixReuse && prefix.startsWith(cached.prefix) ? cached.matches : undefined
  }
  const getExamples = (
    input: {
      readonly sessionID: string
      readonly text: string
      readonly directory?: string
      readonly situation?: string
    },
    requestSignal: AbortSignal,
    allowPrefixReuse = false,
  ) => {
    const prefix = promptPrefix(input.text)
    if (!prefix) return warmSituationExamples(input, requestSignal)
    const sitKey = situationCacheKey(input.sessionID, input.situation)
    const contextKey = exampleKey(input)
    const flightKey = `${contextKey}\0${prefix}`
    const pending = inFlight.get(flightKey)
    if (pending !== undefined) return pending
    const hit = cachedPrefixExamples(contextKey, prefix, allowPrefixReuse)
    if (hit !== undefined) return Promise.resolve(hit)
    const cachedSituation =
      exampleShards <= 1 && sitKey !== undefined ? situationExamples.get(sitKey) : undefined
    const observed = revision
    const args = {
      prefix,
      ...(input.directory ? { directory: input.directory } : {}),
      ...(input.situation && (exampleShards > 1 || cachedSituation === undefined)
        ? { situation: input.situation }
        : {}),
    }
    return fetchExamples(flightKey, args, input.sessionID, requestSignal, (rawMatches) => {
      const merged =
        cachedSituation && cachedSituation.length > 0
          ? mergePromptExamples(rawMatches, cachedSituation)
          : rawMatches
      return storeSessionExamples(contextKey, prefix, observed, merged)
    })
  }
  // biome-ignore lint/complexity/useLiteralKeys: TypeScript requires bracket access for the host option index signature.
  const configured = context.options['autocompleteModel']
  const [reference = '', configuredVariant] = (
    typeof configured === 'string' ? configured : 'openai/gpt-6-luna-fast'
  ).split('#')
  const slash = reference.indexOf('/')
  const selected: { providerID: string; id: string; variant?: string } = {
    providerID: reference.slice(0, slash),
    id: reference.slice(slash + 1),
  }
  const formatting = await context.model.transform((editor) => {
    if (configuredVariant) selected.variant = configuredVariant
    else delete selected.variant
    if (!editor.get(selected.providerID, selected.id)) return
    editor.update(selected.providerID, selected.id, (value) => {
      const providerPackage =
        value.package ?? editor.provider.get(selected.providerID)?.provider.package
      if (providerPackage !== '@opencode/ai/providers/openai') return
      const base = value.variants.find((variant) => String(variant.id) === configuredVariant)
      value.variants = [
        ...value.variants.filter((variant) => String(variant.id) !== autocompleteVariant),
        {
          ...base,
          id: Model.VariantID.make(autocompleteVariant),
          body: { ...base?.body, text: { format: autocompleteFormat } },
        },
      ]
      selected.variant = autocompleteVariant
    })
  })
  const providerGeneration = context.rpc(ProviderGeneration(selected.providerID))
  const streams = new Map<
    string,
    { raw: string; input: SuggestInput; clientStreamID: string; lastEmitted: string }
  >()
  let emitDelta: (streamID: string, text: string, forks?: readonly number[]) => void = () =>
    undefined
  const stopProviderEvents = providerGeneration.events?.on('delta', (event) => {
    const data = event.data as { readonly streamID?: string; readonly delta?: string }
    if (typeof data.streamID !== 'string' || typeof data.delta !== 'string') return
    const stream = streams.get(data.streamID)
    if (!stream) return
    stream.raw += data.delta
    const partial = extractPartialContinuation(stream.raw)
    if (partial === undefined) return
    const normalized = normalizePartialSuggestion(partial, stream.input)
    if (normalized === undefined || normalized.text === stream.lastEmitted) return
    stream.lastEmitted = normalized.text
    emitDelta(stream.clientStreamID, normalized.text, normalized.forks)
  })
  let providerSupportsCache = true
  let providerSupportsSystem = true
  const unwrapProviderResult = (result: { text: string; error?: string }): string => {
    if (result.error) throw new Error(result.error)
    return result.text
  }
  const providerModel = {
    id: selected.id,
    ...(configuredVariant ? { variant: configuredVariant } : {}),
  }
  const invokeProviderText = async (
    prompt: string,
    signal: AbortSignal,
    providerStreamID: string | undefined,
  ): Promise<string | undefined> => {
    try {
      const result = (await providerGeneration.text(
        {
          model: providerModel,
          prompt,
          ...(providerStreamID ? { streamID: providerStreamID } : {}),
        },
        { signal },
      )) as { text: string; error?: string }
      return unwrapProviderResult(result)
    } catch (error) {
      if (isRpcUnavailable(error)) return undefined
      throw error
    }
  }
  const invokeProviderWithSystem = async (
    system: string,
    prompt: string,
    signal: AbortSignal,
    providerStreamID: string | undefined,
  ): Promise<string | undefined | 'method_not_found'> => {
    try {
      const result = (await providerGeneration.textWithSystem(
        {
          model: providerModel,
          system,
          prompt,
          ...(providerStreamID ? { streamID: providerStreamID } : {}),
        },
        { signal },
      )) as { text: string; error?: string }
      return unwrapProviderResult(result)
    } catch (error) {
      if (isRpcUnavailable(error)) return undefined
      if (isRpcMethodNotFound(error)) return 'method_not_found'
      throw error
    }
  }
  const invokeProviderWithCache = async (
    system: string,
    cachedContext: string,
    prompt: string,
    signal: AbortSignal,
    providerStreamID: string | undefined,
  ): Promise<string | undefined | 'method_not_found'> => {
    try {
      const result = (await providerGeneration.textWithCache(
        {
          model: providerModel,
          system,
          cachedContext,
          prompt,
          ...(providerStreamID ? { streamID: providerStreamID } : {}),
        },
        { signal },
      )) as { text: string; error?: string }
      return unwrapProviderResult(result)
    } catch (error) {
      if (isRpcUnavailable(error)) return undefined
      if (isRpcMethodNotFound(error)) return 'method_not_found'
      throw error
    }
  }
  const callProvider = async (
    built: GenerationPrompt,
    signal: AbortSignal,
    providerStreamID: string | undefined,
  ): Promise<string | undefined> => {
    const { system, cachedContext, prompt } = built
    if (!system) return invokeProviderText(prompt, signal, providerStreamID)
    if (cachedContext && providerSupportsCache) {
      const result = await invokeProviderWithCache(
        system,
        cachedContext,
        prompt,
        signal,
        providerStreamID,
      )
      if (result !== 'method_not_found') return result
      providerSupportsCache = false
    }
    const userPrompt = cachedContext ? `${cachedContext}\n${prompt}` : prompt
    if (providerSupportsSystem) {
      const result = await invokeProviderWithSystem(system, userPrompt, signal, providerStreamID)
      if (result !== 'method_not_found') return result
      providerSupportsSystem = false
    }
    return invokeProviderText(`${system}\n${userPrompt}`, signal, providerStreamID)
  }
  const generate = async (
    input: SuggestInput,
    examplesList: readonly PromptExample[],
    signal: AbortSignal,
    stream?: { readonly input: SuggestInput; readonly clientStreamID: string },
  ) => {
    const built = buildGenerationPrompt(input, examplesList)
    const providerStreamID = stream ? randomUUID() : undefined
    if (providerStreamID && stream) {
      streams.set(providerStreamID, {
        raw: '',
        input: stream.input,
        clientStreamID: stream.clientStreamID,
        lastEmitted: '',
      })
    }
    try {
      const text = await callProvider(built, signal, providerStreamID)
      if (text !== undefined) return text
    } finally {
      if (providerStreamID) streams.delete(providerStreamID)
    }
    const combined = [built.system, built.cachedContext, built.prompt]
      .filter((part): part is string => !!part)
      .join('\n')
    return (await context.generate.text({ model: selected, prompt: combined }, { signal })).text
  }
  await context.model.list()
  const nextPrompts = new Set<{ sessionID: string; prompt: string }>()
  const sessionFormatting = await context.session.hook('http.request', async (event) => {
    if (event.kind !== 'generate') return
    event.request = await constrainAutocompleteRequest(
      event.request,
      [...nextPrompts]
        .filter((pending) => pending.sessionID === event.sessionID)
        .map((pending) => pending.prompt),
    )
  })
  const runSuggestion = async <T>(
    request: AbortSignal,
    run: (signal: AbortSignal) => Promise<SuggestOutput>,
    generationError: (message: string) => T,
  ) => {
    try {
      return await run(AbortSignal.any([lifetime.signal, request]))
    } catch (error) {
      if (request.aborted) throw error
      if (lifetime.signal.aborted) return { text: '' }
      return generationError(error instanceof Error ? error.message : String(error))
    }
  }
  const suggestNext = async (input: SuggestInput, signal: AbortSignal): Promise<SuggestOutput> => {
    if (!input.sessionID) return { text: '' }
    const session = await context.session.get({ sessionID: input.sessionID })
    if (session.revert) return normalizeSuggestions(await generate(input, [], signal), input)
    const pending = { sessionID: input.sessionID, prompt: suggestionPrompt(input, []) }
    nextPrompts.add(pending)
    const result = await context.session
      .generate(pending, { signal })
      .finally(() => nextPrompts.delete(pending))
    return { ...normalizeSuggestions(result.text, input), ...(notice ? { notice } : {}) }
  }
  const completeDraft = async (
    input: SuggestInput,
    matches: PromptExample[] | undefined,
    signal: AbortSignal,
  ): Promise<SuggestOutput> => {
    signal.throwIfAborted()
    if (!matches) return { text: '' }
    const stream = input.streamID ? { input, clientStreamID: input.streamID } : undefined
    const text = await generate(input, matches, signal, stream)
    return {
      ...normalizeSuggestions(text, input),
      refined: true,
      ...(notice ? { notice } : {}),
    }
  }
  const suggest = async (input: SuggestInput, signal: AbortSignal): Promise<SuggestOutput> => {
    if (input.mode === 'next') return suggestNext(input, signal)
    const matches =
      input.visibleOnly || input.afterCursor?.trim() ? [] : await getExamples(input, signal, true)
    return completeDraft(input, matches, signal)
  }
  const refine = async (input: RefineInput, signal: AbortSignal): Promise<SuggestOutput> => {
    if (input.visibleOnly || input.afterCursor?.trim()) return { text: '' }
    if (input.mode !== 'typing' || !promptPrefix(input.text)) return { text: '' }
    if (
      !input.cachedSuggestion &&
      examples.get(exampleKey(input))?.prefix === promptPrefix(input.text)
    )
      return { text: '' }
    const matches = await getExamples(input, signal)
    signal.throwIfAborted()
    if (matches?.length === 0) return { text: '', ...(notice ? { notice } : {}) }
    return completeDraft(input, matches, signal)
  }
  const presenceBySession = new Map<string, SetPresenceInput['presence']>()
  const registration = await context.rpc.register(Autocomplete, {
    prepare: async () => {
      void prepare()
      for (const [sessionID, presence] of presenceBySession) {
        void registration.events?.emit('presence', { sessionID, presence }).catch(() => undefined)
      }
      return { enabled: true }
    },
    setPresence: async (value) => {
      const { sessionID, presence } = value as SetPresenceInput
      if (presence === 'unknown') presenceBySession.delete(sessionID)
      else presenceBySession.set(sessionID, presence)
      void registration.events?.emit('presence', { sessionID, presence }).catch(() => undefined)
      return { ok: true }
    },
    warmExamples: async (value, call) => {
      const args = value as WarmExamplesInput
      const matches = await getExamples(args, call.signal)
      call.signal.throwIfAborted()
      return { ready: matches !== undefined && matches.length > 0 }
    },
    suggest: (value, call) =>
      runSuggestion(
        call.signal,
        (signal) => suggest(value as SuggestInput, signal),
        (message) => call.error('generation', message, null),
      ),
    refine: (value, call) =>
      runSuggestion(
        call.signal,
        (signal) => refine(value as RefineInput, signal),
        (message) => call.error('generation', message, null),
      ),
  })
  emitDelta = (streamID, text, forks) => {
    void registration.events
      ?.emit('delta', { streamID, text, ...(forks && forks.length > 0 ? { forks } : {}) })
      .catch(() => undefined)
  }
  return async () => {
    lifetime.abort()
    stopProviderEvents?.()
    streams.clear()
    await registration.dispose()
    await sessionFormatting.dispose()
    await formatting.dispose()
    await Promise.allSettled([...(warming ? [warming] : []), ...jobs.values()])
  }
}
