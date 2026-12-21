export interface PromptExample {
  readonly prompt: string
  readonly assistant?: string
}

export interface PromptExampleCandidate {
  readonly key: string
  readonly sessionId: string
  readonly directory: string
  readonly time: number
  readonly prompt: string
  readonly assistant?: string
  readonly uSem: number
  readonly aSem: number
  readonly uLex: number
  readonly aLex: number
}

const whitespace = /\s+/gu
const stopWords = new Set(
  'the a an to of in for on with at by from as is are was were be been being have has had do does did will would should could can may might must that this these those it its we you i they he she them our your my their and or but so if then else not no yes just also still very really about into over after before when where what which who how why all any some more most much many only too than now here there out off up down back make made get got let like need want know think see look take give use used using one two new old same other another good bad right wrong sure ok okay yeah yep please thanks'.split(
    ' ',
  ),
)
const wordToken = /[\p{L}\p{N}][\p{L}\p{N}_./-]{1,}/gu
const trimPunct = /^[./_-]+|[./_-]+$/gu
const digitsOnly = /^\d+$/u
const specialToken = /[-_./]/u
const fencedCode = /```[\s\S]*?```/gu
const bareUrl = /https?:\/\/\S+/gu
const tableRow = /^\s*\|.*$/gmu
const markdownPunct = /[#*_`>]+/gu
const trailingWord = /\s+\S*$/u

export const PROMPT_EXAMPLE_LIMIT = 5

export function promptPrefix(text: string): string {
  return text.replace(whitespace, ' ').trim().slice(0, 256).trimEnd()
}

export function distinctiveTerms(text: string, maxTerms = 6): string[] {
  const seen = new Set<string>()
  for (const raw of text.toLowerCase().match(wordToken) ?? []) {
    const token = raw.replace(trimPunct, '')
    if (token.length < 3 || stopWords.has(token) || digitsOnly.test(token)) continue
    seen.add(token)
  }
  return [...seen]
    .sort((a, b) => {
      const aWeight = a.length + (specialToken.test(a) ? 5 : 0)
      const bWeight = b.length + (specialToken.test(b) ? 5 : 0)
      return bWeight - aWeight
    })
    .slice(0, maxTerms)
}

function bestMiddleWindow(clean: string, draftTerms: ReadonlySet<string>): string | undefined {
  let bestScore = 0
  let bestWindow = ''
  for (let offset = 180; offset < clean.length - 280; offset += 160) {
    const slice = clean.slice(offset, offset + 256)
    const matched = new Set<string>()
    for (const raw of slice.toLowerCase().match(wordToken) ?? []) {
      const token = raw.replace(trimPunct, '')
      if (draftTerms.has(token)) matched.add(token)
    }
    if (matched.size > bestScore) {
      bestScore = matched.size
      bestWindow = slice
    }
  }
  return bestScore >= 1 ? bestWindow : undefined
}

export function situationWindows(situation: string | undefined, draft: string): string[] {
  const clean = situation?.replace(whitespace, ' ').trim() ?? ''
  if (clean.length < 24) return []
  const head = clean.slice(0, 256)
  if (clean.length <= 320) return [head]
  const windows = [head, clean.slice(-256)]
  if (clean.length <= 640) return windows
  const draftTerms = new Set(distinctiveTerms(draft, 10))
  if (draftTerms.size === 0) return windows
  const middle = bestMiddleWindow(clean, draftTerms)
  if (middle) windows.push(middle)
  return windows
}

export function anchoredDraftQuery(prefix: string, windows: readonly string[]): string | undefined {
  if (!prefix) return undefined
  const anchor = windows[2] ?? windows[0]
  if (!anchor) return undefined
  const combined = `${prefix} ${anchor.slice(0, 140)}`.trim()
  return combined === prefix ? undefined : combined
}

export function compactAssistantContext(raw: string, maxChars = 110): string | undefined {
  const cleaned = raw
    .replace(fencedCode, ' ')
    .replace(bareUrl, '')
    .replace(tableRow, ' ')
    .replace(markdownPunct, ' ')
    .replace(whitespace, ' ')
    .trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxChars) return cleaned
  const head = cleaned
    .slice(0, maxChars - 3)
    .replace(trailingWord, '')
    .trimEnd()
  return head ? `${head}...` : `${cleaned.slice(0, maxChars - 3)}...`
}

const automation =
  /^(?:use grounded-search|return your|you are |"?window:|reply (?:with|exactly)|"reply |<|capture-system-prompt|decide if the current title)/iu

export function isHumanPrompt(text: string): boolean {
  return (
    text.trim().length > 0 &&
    text.length <= 4000 &&
    !automation.test(text.trim()) &&
    !text.includes('<system-reminder>')
  )
}

const acknowledgement =
  /^(?:ok(?:ay)?|yes|no|sure|continue|thanks|go ahead|sounds good|do it)[.!\s]*$/iu
const pastedMaterial = /https?:\/\/|```|<[\w-]+[ >]|\[Pasted text/iu
const letter = /\p{L}/u

export function exampleText(raw: string): string | undefined {
  const text = raw
    .replace(/^[ \t]*>.*$/gmu, '')
    .replace(/↳ Loaded [\w-]+|\[Image \d+\]/giu, '')
    .trim()
  if (
    !isHumanPrompt(text) ||
    text.length > 400 ||
    pastedMaterial.test(text) ||
    acknowledgement.test(text) ||
    text.split(whitespace).filter((word) => letter.test(word)).length < 2
  )
    return
  return text
}

export function mergePromptExamples(
  prefix: readonly PromptExample[],
  situation: readonly PromptExample[],
  limit = PROMPT_EXAMPLE_LIMIT,
): PromptExample[] {
  const seen = new Set<string>()
  const out: PromptExample[] = []
  const prefixLead = Math.min(2, limit)
  for (const item of [...prefix.slice(0, prefixLead), ...situation, ...prefix.slice(prefixLead)]) {
    const key = item.prompt.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
    if (out.length === limit) break
  }
  return out
}

function deduplicateCandidates(
  candidates: readonly PromptExampleCandidate[],
): PromptExampleCandidate[] {
  const merged = new Map<string, PromptExampleCandidate>()
  for (const candidate of candidates) {
    const existing = merged.get(candidate.key)
    if (!existing) {
      merged.set(candidate.key, candidate)
      continue
    }
    const assistant = existing.assistant ?? candidate.assistant
    merged.set(candidate.key, {
      ...existing,
      ...(assistant === undefined ? {} : { assistant }),
      uSem: Math.max(existing.uSem, candidate.uSem),
      aSem: Math.max(existing.aSem, candidate.aSem),
      uLex: Math.max(existing.uLex, candidate.uLex),
      aLex: Math.max(existing.aLex, candidate.aLex),
    })
  }
  return [...merged.values()]
}

function candidateScore(
  item: PromptExampleCandidate,
  now: number,
  directory: string | undefined,
  hasDraft: boolean,
  hasSituation: boolean,
): number {
  const uScore = item.uSem + 0.1 * item.uLex
  const aScore = item.aSem + 0.08 * item.aLex
  const dirBoost = directory && item.directory === directory ? 0.07 : 0
  const ageDays = Math.max(0, (now - item.time) / 86_400_000)
  const recency = 0.04 / (1 + ageDays / 30)
  const hasPair = item.assistant ? 0.04 : 0
  const core =
    hasDraft && hasSituation ? 0.5 * uScore + 0.5 * aScore : hasSituation ? aScore : uScore
  return core + dirBoost + recency + hasPair
}

export function rankPromptExampleCandidates(
  candidates: readonly PromptExampleCandidate[],
  options: {
    readonly directory?: string
    readonly at?: number
    readonly hasDraft?: boolean
    readonly hasSituation?: boolean
    readonly limit?: number
  } = {},
): PromptExample[] {
  const now = options.at ?? Date.now()
  const hasDraft = options.hasDraft ?? true
  const hasSituation = options.hasSituation ?? true
  const limit = options.limit ?? PROMPT_EXAMPLE_LIMIT
  const scored = deduplicateCandidates(candidates)
    .map((item) => ({
      item,
      score: candidateScore(item, now, options.directory, hasDraft, hasSituation),
    }))
    .sort((a, b) => b.score - a.score || b.item.time - a.item.time)
  const picked: PromptExample[] = []
  const usedSessions = new Set<string>()
  const usedPrompts = new Set<string>()
  for (const { item } of scored) {
    const normalized = item.prompt.toLowerCase()
    if (usedSessions.has(item.sessionId) || usedPrompts.has(normalized)) continue
    usedSessions.add(item.sessionId)
    usedPrompts.add(normalized)
    picked.push(
      item.assistant ? { prompt: item.prompt, assistant: item.assistant } : { prompt: item.prompt },
    )
    if (picked.length >= limit) break
  }
  return picked
}

export function submittedPrompt(data: string, fallback: string): string {
  const parsed = JSON.parse(data) as { metadata?: Record<string, unknown> }
  return submittedText(parsed.metadata, fallback)
}

export function submittedText(
  metadata: Readonly<Record<string, unknown>> | undefined,
  fallback: string,
): string {
  const submitted = metadata?.['opencode-snippets:submitted']
  return submitted &&
    typeof submitted === 'object' &&
    'text' in submitted &&
    typeof submitted.text === 'string'
    ? submitted.text
    : fallback
}
