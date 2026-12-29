import type { SearchRow, ToolCallRow } from './db.js'
import { excerpt, queryTerms, type SessionPart } from './passages.js'

const MAX_TEXT_CHARS = 250_000
const EXCERPT_CHARS = 270
const EXCERPT_LEAD = 40
const ESCAPED_WHITESPACE = /\\[nrt]/gu
const INLINE_MARKUP = /<\/?(?:p|b|strong|em|i|u|code|pre|br|li|ul|ol|span|div|a|h[1-6])\s*\/?>/giu
const WHITESPACE_RUN = /\s+/gu
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colors start with an escape character
const TERMINAL_STYLE = /\u001b\[[0-9;?]*[A-Za-z]/gu
const ENCODED_DATA = /[A-Za-z0-9+/=_-]{200,}/gu
const READ_LINE_NUMBER = /^\s*\d+(?::|\|)\s?/gmu
const WORD_SPLIT = /[^\p{L}\p{N}]+/u
const RECALL_TOOL = /^(?:history|session)_/u
const RECALL_CODE = /\btools\.(?:history|session)_/u
const RECALL_BENCHMARK = /\bexpectedSessionId\b|\breal-history\b|\bmust top \d/u

type ToolCallText = Pick<ToolCallRow, 'tool' | 'input' | 'output'>

export function toolInputText(call: ToolCallText): string {
  return searchableText(strings(parseInput(call.input ?? '')).join('\n'))
}

export function toolOutputText(call: ToolCallText): string {
  const output = call.output ?? ''
  return searchableText(call.tool === 'read' ? output.replaceAll(READ_LINE_NUMBER, '') : output)
}

/** A past search repeats the searched words, so indexing it would bury the session it looked for. */
export function isRecallCall(call: ToolCallText): boolean {
  if (RECALL_TOOL.test(call.tool)) return true
  const value = parseInput(call.input ?? '')
  const input: { code?: unknown; agent?: unknown; subagent_type?: unknown } =
    value !== null && typeof value === 'object' ? value : {}
  if (typeof input.code === 'string' && RECALL_CODE.test(input.code)) return true
  if (RECALL_BENCHMARK.test(`${call.input ?? ''}\n${call.output ?? ''}`)) return true
  return input.agent === 'recall' || input.subagent_type === 'recall'
}

export function toolCallPart(call: ToolCallRow): SessionPart {
  return {
    partId: call.partId,
    messageId: call.messageId,
    role: 'tool',
    timeCreated: call.timeCreated,
    text: `${toolInputText(call)} ${toolOutputText(call)}`.trim(),
  }
}

export function isToolMatch(row: SearchRow): boolean {
  return row.source === 'tool-input' || row.source === 'tool-output'
}

export function showToolMatch(row: SearchRow, call: ToolCallRow, query: string): SearchRow {
  const text = row.source === 'tool-output' ? toolOutputText(call) : toolInputText(call)
  return { ...row, text, excerpt: matchExcerpt(text, query) }
}

function matchExcerpt(text: string, query: string): string {
  const words = query.normalize('NFC').split(WORD_SPLIT).filter(Boolean)
  const phrase = new RegExp(words.join('[^\\p{L}\\p{N}]+'), 'iu')
  const position = words.length === 0 ? -1 : text.search(phrase)
  if (position < 0) return excerpt(text, queryTerms(query), EXCERPT_CHARS)
  const start = Math.max(0, position - EXCERPT_LEAD)
  const end = start + EXCERPT_CHARS
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

function searchableText(text: string): string {
  return text
    .slice(0, MAX_TEXT_CHARS)
    .replaceAll(TERMINAL_STYLE, '')
    .replaceAll(ENCODED_DATA, ' ')
    .replaceAll(ESCAPED_WHITESPACE, ' ')
    .replaceAll(INLINE_MARKUP, ' ')
    .replaceAll(WHITESPACE_RUN, ' ')
    .trim()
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
