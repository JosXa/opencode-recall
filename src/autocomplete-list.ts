import type { SuggestOutput } from './autocomplete-rpc.js'

const item = /^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+(?=\S)/u
const leadingLines = /^(?:[ \t]*\r?\n)+/u
const words = /\s+/u

export function inListItem(text: string, offset = text.length): boolean {
  return item.test(text.slice(text.lastIndexOf('\n', offset - 1) + 1))
}

function firstItemSuffix(line: string, first: string): string {
  const marker = first.match(item)?.[0]
  if (!(marker && line.trim())) return line.endsWith(' ') ? first.trimStart() : first
  if (line.trim() !== marker.trim()) return `\n${first}`
  return (line.endsWith(' ') ? '' : ' ') + first.slice(marker.length)
}

export function listSuggestion(draft: string, continuation: string): SuggestOutput | undefined {
  const line = draft.slice(draft.lastIndexOf('\n') + 1)
  const [first, ...rest] = continuation.replace(leadingLines, '').split('\n')
  if (!first) return
  const suffix = firstItemSuffix(line, first.trimEnd())
  if (!inListItem(line + suffix)) return
  let budget = 72 - suffix.trim().split(words).length
  if (budget < 0) return { text: '' }
  const continuations: string[] = []
  for (const next of rest.slice(0, 2)) {
    if (!item.test(next)) break
    budget -= next.trim().split(words).length
    if (budget < 0) break
    continuations.push(`\n${next.trimEnd()}`)
  }
  return { text: draft + suffix, continuations }
}
