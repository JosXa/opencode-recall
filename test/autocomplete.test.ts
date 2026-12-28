import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { acceptKey, AutocompleteController, hasTextAfterOnLine, type PromptSnapshot } from '../src/autocomplete-controller.js'
import { autocompleteErrorMessage, type SuggestInput } from '../src/autocomplete-rpc.js'
import { normalizeSuggestion, normalizeSuggestions, suggestionPrompt } from '../src/autocomplete.js'
import { HistoryDatabase } from '../src/db.js'
import { HistorySources } from '../src/history-sources.js'
import {
  anchoredDraftQuery,
  compactAssistantContext,
  exampleText,
  mergePromptExamples,
  rankPromptExampleCandidates,
  situationWindows,
  submittedText,
} from '../src/prompt-example.js'
import { Database } from '../src/sqlite.js'

const snapshot = (text = 'run ', extra: Partial<PromptSnapshot> = {}): PromptSnapshot => ({
  scope: 'session:reply', sessionID: 'ses_current', situation: 'The tests pass.', text, mode: 'typing', eligible: true, ...extra,
})

afterEach(() => vi.useRealTimers())

test('native RPC errors retain their message and identify unavailable server support', () => {
  expect(autocompleteErrorMessage({ type: 'rpc.internal', message: 'Model unavailable' })).toBe('Model unavailable')
  expect(autocompleteErrorMessage(new Error('Connection closed'))).toBe('Connection closed')
  expect(autocompleteErrorMessage('Request failed')).toBe('Request failed')
  expect(autocompleteErrorMessage({})).toBe('Recall autocomplete request failed.')
  expect(autocompleteErrorMessage({ type: 'rpc.unavailable', message: 'RPC is unavailable: josxa.recall.autocomplete' }))
    .toContain('not enabled on the connected server')
})

test.each(['suggest', 'refine', 'prefetch'] as const)('%s displays serialized RPC failures', async (phase) => {
  vi.useFakeTimers()
  const failure = { type: 'rpc.internal', message: 'Autocomplete provider unavailable' }
  let calls = 0
  const request = vi.fn(async () => {
    calls++
    if (phase === 'refine') return new Promise<never>(() => {})
    if (phase === 'suggest' || (phase === 'prefetch' && calls > 1)) throw failure
    return { text: 'run the tests.' }
  })
  const refine = phase === 'refine' ? async () => { throw failure } : undefined
  const controller = new AutocompleteController(request, () => {}, 150, refine)
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.error).toBe(failure.message)
  controller.dispose()
})

test('Right accepts at line end while Ctrl+Y and Alt+Y accept anywhere including mid-line', () => {
  const right = { name: 'right', shift: false, ctrl: false, meta: false }
  const y = { name: 'y', shift: false, ctrl: false, meta: false }
  expect(acceptKey(right)).toBe('all')
  expect(acceptKey({ ...right, ctrl: true })).toBe('word')
  expect(acceptKey({ ...right, meta: true })).toBe('word')
  expect(acceptKey({ ...right, shift: true })).toBeUndefined()
  expect(acceptKey({ ...y, ctrl: true })).toBe('all')
  expect(acceptKey({ ...y, meta: true })).toBe('word')
  expect(acceptKey(y)).toBeUndefined()
  expect(acceptKey({ ...y, ctrl: true, meta: true })).toBeUndefined()
  expect(acceptKey({ ...y, ctrl: true, shift: true })).toBeUndefined()
  expect(acceptKey({ ...y, ctrl: true, super: true })).toBeUndefined()
  expect(acceptKey(right, true)).toBeUndefined()
  expect(acceptKey({ ...right, ctrl: true }, true)).toBeUndefined()
  expect(acceptKey({ ...right, meta: true }, true)).toBeUndefined()
  expect(acceptKey({ ...y, ctrl: true }, true)).toBe('all')
  expect(acceptKey({ ...y, meta: true }, true)).toBe('word')
  expect(acceptKey({ ...right, name: 'tab' })).toBeUndefined()
  expect(acceptKey({ ...right, name: 'e', ctrl: true })).toBeUndefined()
  expect(acceptKey({ ...right, name: 'f', ctrl: true })).toBeUndefined()
  expect(acceptKey({ ...right, name: 'f', meta: true })).toBeUndefined()
})

test('hasTextAfterOnLine detects closing delimiters and words on the same line only', () => {
  for (const after of [')', ']', '}', '`', '"', "'", ' )', 'before lunch', ', then merge\nnext']) {
    expect(hasTextAfterOnLine(after)).toBe(true)
  }
  for (const after of ['', '   ', '\n)', '\n\nAlso lint.', '  \nnext line']) {
    expect(hasTextAfterOnLine(after)).toBe(false)
  }
})

test('controller.midLine reflects whether text follows the cursor on the active line', () => {
  const controller = new AutocompleteController(async () => ({ text: '' }), () => {})
  controller.update(snapshot('How would we do this (keep in mind that xyz is true', { afterCursor: ')' }))
  expect(controller.midLine).toBe(true)
  controller.update(snapshot('How would we do this (keep in mind that xyz is true)'))
  expect(controller.midLine).toBe(false)
  controller.update(snapshot('run ', { afterCursor: '\n\nalso lint' }))
  expect(controller.midLine).toBe(false)
  controller.dispose()
})

test('generation preserves typed text and keeps next actions short', () => {
  const input = snapshot('run ')
  expect(normalizeSuggestion('run the tests\n', input)).toBe('run the tests')
  expect(normalizeSuggestion('run  the tests', input)).toBe('run the tests')
  expect(normalizeSuggestion('Run the tests', input)).toBe('')
  expect(normalizeSuggestion('run ', input)).toBe('')
  expect(normalizeSuggestion('run a\nb', input)).toBe('')
  expect(normalizeSuggestion('NONE', input)).toBe('')
  expect(normalizeSuggestion('run a b c d e f g h i j k l m n o p q', input)).toBe('')
  const next = snapshot('', { mode: 'next' })
  expect(suggestionPrompt(next, [])).toContain('completed conversation')
  expect(suggestionPrompt(next, [])).not.toContain('A new request needs evidence in the draft')
  expect(normalizeSuggestion('  commit and push the changes\n', next)).toBe('commit and push the changes')
  expect(normalizeSuggestion('one two three four five six seven eight nine', next)).toBe('')
  expect(suggestionPrompt(input, [{ prompt: 'ship it' }])).toContain('ship it')
})

test('a complete generated continuation becomes cached sentences without rewriting the draft', () => {
  expect(normalizeSuggestions('{"continuation":" Add a regression test. Then run the suite."}', snapshot('Review the diff.')))
    .toEqual({ text: 'Review the diff. Add a regression test.', continuations: [' Then run the suite.'] })
  expect(normalizeSuggestions('{"continuation":"Add a regression test."}', snapshot('Review the diff. ')))
    .toEqual({ text: 'Review the diff. Add a regression test.' })
  expect(normalizeSuggestions('{"continuation":"json scripts"}', snapshot('package.'))).toEqual({ text: 'package.json scripts' })
  expect(normalizeSuggestions('{"continuation":"review the diff. Run the tests."}', snapshot('', { mode: 'next' })))
    .toEqual({ text: 'review the diff.', continuations: [' Run the tests.'] })
  for (const raw of ['{"continuation":""}', '{"continuation":"NONE"}', '{"continuation":"a\\nb"}'])
    expect(normalizeSuggestions(raw, snapshot())).toEqual({ text: '' })
})

test('inserting a phrase leaves existing text and whitespace on both sides intact', () => {
  for (const [afterCursor, continuation, expected] of [
    [' before lunch', ' the tests before lunch', 'run the tests before lunch'],
    ['before lunch', 'the tests ', 'run the tests before lunch'],
    ['before lunch', 'the tests', 'run the tests before lunch'],
    ['\n\nAlso lint.', 'the tests', 'run the tests\n\nAlso lint.'],
    ['\n \t\n', 'the tests', 'run the tests\n \t\n'],
  ] as const) {
    const result = normalizeSuggestions(JSON.stringify({ continuation }), snapshot('run ', { afterCursor }))
    expect(result.text + afterCursor).toBe(expected)
  }
  const state = snapshot('run ', { afterCursor: 'the tests.' })
  expect(normalizeSuggestions('{"continuation":"the tests."}', state)).toEqual({ text: '' })
  expect(normalizeSuggestions('{"continuation":"first\\nsecond"}', state)).toEqual({ text: '' })
})

test('navigating inside text leaves Right free until typing resumes', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: 'run the tests' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('run before lunch'))
  const moved = snapshot('run ', { afterCursor: 'before lunch' })
  controller.update(moved)
  controller.update(moved)
  await vi.advanceTimersByTimeAsync(300)
  expect(request).not.toHaveBeenCalled()
  controller.update({ ...moved, text: 'run the ' })
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('tests ')
  controller.dispose()
})

test('returning to an insertion restores it after a pause without capturing navigation keys', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: 'run the tests in staging ', forks: [13] }))
  const controller = new AutocompleteController(request, () => {})
  const here = snapshot('run ', { afterCursor: 'before lunch' })
  const left = snapshot('run', { afterCursor: ' before lunch' })
  const right = snapshot('run b', { afterCursor: 'efore lunch' })
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('the tests ')
  controller.update(left)
  controller.update(here)
  expect(controller.fragment).toBe('')
  await vi.advanceTimersByTimeAsync(60)
  controller.update(right)
  await vi.advanceTimersByTimeAsync(300)
  expect(controller.fragment).toBe('')
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('the tests ')
  controller.update(snapshot('run before lunch'))
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('the tests ')
  controller.accepted('run the tests ')
  controller.update(snapshot('run the tests', { afterCursor: ' before lunch' }))
  controller.update({ ...here, text: 'run the tests ' })
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('in staging ')
  controller.dismiss()
  controller.update(snapshot('run the tests', { afterCursor: ' before lunch' }))
  controller.update({ ...here, text: 'run the tests ' })
  await vi.advanceTimersByTimeAsync(300)
  expect(controller.preview).toBe('')
  expect(request).toHaveBeenCalledOnce()
  controller.dispose()
})

test.each(['ests', 'ests '])('finishing a word preserves the next word with %j', async continuation => {
  vi.useFakeTimers()
  const afterCursor = 'before lunch'
  const controller = new AutocompleteController(async input =>
    normalizeSuggestions(JSON.stringify({ continuation }), input), () => {})
  controller.update(snapshot('run the before lunch'))
  controller.update(snapshot('run the ', { afterCursor }))
  controller.update(snapshot('run the t', { afterCursor }))
  await vi.advanceTimersByTimeAsync(150)
  expect('run the t' + controller.fragment + afterCursor).toBe('run the tests before lunch')
  controller.dispose()
})

test('a suggestion carried by typing can be restored at the new cursor position', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: 'run the tests ' }))
  const controller = new AutocompleteController(request, () => {})
  const here = snapshot('run the ', { afterCursor: 'before lunch' })
  controller.update({ ...here, text: 'run ' })
  await vi.advanceTimersByTimeAsync(150)
  controller.update(here)
  expect(controller.fragment).toBe('tests ')
  controller.update(snapshot('run the', { afterCursor: ' before lunch' }))
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('tests ')
  expect(request).toHaveBeenCalledOnce()
  controller.dispose()
})

test('a space typed during a navigation pause cancels the pending restore', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async (input: SuggestInput) => ({ text: input.text + 'tests ' }))
  const controller = new AutocompleteController(request, () => {})
  const here = snapshot('run ', { afterCursor: 'before lunch' })
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('run', { afterCursor: ' before lunch' }))
  controller.update(here)
  controller.update({ ...here, text: 'run  ' })
  await vi.advanceTimersByTimeAsync(300)
  expect(controller.fragment).toBe('tests ')
  controller.dispose()
})

test('inserting inside an existing word keeps the suffix attached', async () => {
  vi.useFakeTimers()
  const controller = new AutocompleteController(async input =>
    normalizeSuggestions('{"continuation":"st"}', input), () => {})
  controller.update(snapshot('run ting'))
  controller.update(snapshot('run t', { afterCursor: 'ing' }))
  controller.update(snapshot('run te', { afterCursor: 'ing' }))
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.fragment).toBe('st')
  controller.dispose()
})

test('moving away while a middle insertion is loading discards the late reply', async () => {
  vi.useFakeTimers()
  const reply = Promise.withResolvers<{ text: string }>()
  const request = vi.fn((_input: SuggestInput, _signal: AbortSignal) => reply.promise)
  const controller = new AutocompleteController(request, () => {})
  const here = snapshot('run ', { afterCursor: 'before lunch' })
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('run b', { afterCursor: 'efore lunch' }))
  expect(request.mock.calls[0]?.[1].aborted).toBe(true)
  reply.resolve({ text: 'run stale tests ' })
  await vi.advanceTimersByTimeAsync(0)
  controller.update(here)
  await vi.advanceTimersByTimeAsync(300)
  expect(controller.preview).toBe('')
  expect(request).toHaveBeenCalledOnce()
  controller.dispose()
})

test('a menu interrupts restoration and closing it starts a fresh pause', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: 'run the tests ' }))
  const controller = new AutocompleteController(request, () => {})
  const here = snapshot('run ', { afterCursor: 'before lunch' })
  controller.update(here)
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('run', { afterCursor: ' before lunch' }))
  controller.update(here)
  await vi.advanceTimersByTimeAsync(100)
  controller.update({ ...here, eligible: false })
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.preview).toBe('')
  controller.update(here)
  await vi.advanceTimersByTimeAsync(149)
  expect(controller.preview).toBe('')
  await vi.advanceTimersByTimeAsync(1)
  expect(controller.fragment).toBe('the tests ')
  expect(request).toHaveBeenCalledOnce()
  controller.dispose()
})

test('changing only the right side cancels stale suggestions and isolates cached insertions', async () => {
  vi.useFakeTimers()
  const first = snapshot('run ', { afterCursor: ' before merging' })
  const second = snapshot('run ', { afterCursor: ' before publishing' })
  const request = vi.fn(async (input: SuggestInput) => ({
    text: input.text + (input.afterCursor === first.afterCursor ? 'the tests' : 'the build'),
  }))
  const controller = new AutocompleteController(request, () => {}, 150, undefined, { stream: true })
  controller.update(first)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.preview).toBe('the tests')
  controller.update(second)
  expect(controller.preview).toBe('')
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.preview).toBe('the build')
  controller.update(first)
  expect(controller.preview).toBe('the tests')
  controller.accepted('run the')
  expect(controller.preview).toBe(' tests')
  expect(request).toHaveBeenCalledTimes(2)
  controller.dispose()
})

test('malformed model output is reported instead of being cached as an empty continuation', async () => {
  vi.useFakeTimers()
  const raw = ' caused autocomplete to stop—the model returning an empty response, or the response being rejected during validation?'
  const state = snapshot('which part of it exactly ')
  expect(() => normalizeSuggestions(raw, state)).toThrow('invalid JSON')
  expect(() => normalizeSuggestions('{"continuation":42}', state)).toThrow('invalid continuation object')
  const valid = JSON.stringify({ continuation: raw })
  const request = vi.fn(async (input: SuggestInput) => {
    if (request.mock.calls.length === 1) return normalizeSuggestions(raw, input)
    if (input.text === state.text) return normalizeSuggestions(valid, input)
    return new Promise<never>(() => {})
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(state)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.error).toBe('Autocomplete model returned invalid JSON.')
  expect(controller.suffix).toBe('')
  controller.update({ ...state, eligible: false })
  controller.update(state)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.suffix).toBe(normalizeSuggestions(valid, state).text.slice(state.text.length))
  expect(controller.error).toBeUndefined()
  controller.dispose()
})

test('long sentences produce bounded word chunks and keep every prepared word', () => {
  const continuation = ' ' + Array.from({ length: 50 }, (_, index) => `word${index}`).join(' ') + '.'
  const output = normalizeSuggestions(JSON.stringify({ continuation }), snapshot('Explain'))
  expect(output.continuations).toHaveLength(3)
  expect(output.text + output.continuations?.join('')).toBe('Explain' + continuation)
  const next = normalizeSuggestions(JSON.stringify({ continuation }), snapshot('', { mode: 'next' }))
  expect(next.text.split(' ')).toHaveLength(8)
  expect(next.text + next.continuations?.join('')).toBe(continuation.trimStart())
})

test('long sentences prefer a meaningful clause within the display word budget', () => {
  const first = ' keep the cached text outside the edit buffer, '
  const second = 'and cancel background generation whenever the user changes the draft or moves the cursor.'
  const output = normalizeSuggestions(JSON.stringify({ continuation: first + second }), snapshot('Please'))
  expect(output.text).toBe('Please' + first.trimEnd())
  expect(output.continuations).toEqual([' ' + second])
})

test('a fresh line can preview a complete first sentence when the rest cannot fit inline', () => {
  const draft = 'For the environment: \n'
  const first = 'Start with a grid floor.'
  for (const rest of ['\nAdd some fog.', ` Then ${'add '.repeat(68)}fog.`]) {
    expect(normalizeSuggestions(JSON.stringify({ continuation: first + rest }), snapshot(draft)))
      .toEqual({ text: draft + first })
  }
})

test('list completions keep the typed marker and stop at the last whole item within budget', () => {
  const draft = 'Lighting:\n- '
  const continuation = `- Soft lighting\r\n- Shadows\r\n- ${'word '.repeat(70)}`
  expect(normalizeSuggestions(JSON.stringify({ continuation }), snapshot(draft)))
    .toEqual({ text: draft + 'Soft lighting', continuations: ['\n- Shadows'] })
  expect(normalizeSuggestions(JSON.stringify({ continuation }), snapshot('', { mode: 'next' })))
    .toEqual({ text: '' })
})

test('oversized or oversegmented responses never expose a sentence cut mid-thought', () => {
  for (const continuation of [
    `${'word '.repeat(72)}word.`,
    ' Open https://example.com/?page=2 and check the result.\nThen report it.',
    ' One. Two. Three. Four. Five. Six. Seven. Eight. Nine.',
  ]) {
    expect(normalizeSuggestions(JSON.stringify({ continuation }), snapshot())).toEqual({ text: '' })
  }
})

test('sentence boundaries inside URL query strings preserve the full token', () => {
  const continuation = ' open https://example.com/?page=2 and report the results. Check the redirects.'
  const output = normalizeSuggestions(JSON.stringify({ continuation }), snapshot('Please'))
  expect(output.text + (output.continuations?.join('') ?? '')).toBe('Please' + continuation)
})

test('real server normalization prepares multiple immediate Tabs beyond the first sentence', async () => {
  vi.useFakeTimers()
  const continuation = ' the changes for bugs. Pay particular attention to cancellation and stale results. Explain any issues before changing the code.'
  const request = vi.fn(async (input: SuggestInput) => input.text === 'Please review'
    ? normalizeSuggestions(JSON.stringify({ continuation }), input)
    : new Promise<never>(() => {}))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('Please review'))
  await vi.advanceTimersByTimeAsync(150)
  let text = 'Please review'
  for (const suffix of [' the changes for bugs.', ' Pay particular attention to cancellation and stale results.', ' Explain any issues before changing the code.']) {
    expect(controller.suffix).toBe(suffix)
    text += controller.suffix
    controller.accepted(text)
    controller.update(snapshot(text))
  }
  expect(text).toBe('Please review' + continuation)
  expect(request).toHaveBeenCalledTimes(2)
  controller.dispose()
})

test('acceptance reveals cached chunks immediately while one bounded refill runs', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string; continuations: string[] }>()
  const request = vi.fn(async (input: { text: string }) => input.text === 'run '
    ? { text: 'run the tests.', continuations: [' Review the diff.', ' Then commit.'] }
    : refill.promise)
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.suffix).toBe('the tests.')
  controller.accepted('run the tests.')
  expect(controller.suffix).toBe(' Review the diff.')
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]?.[0]).toEqual({
    sessionID: 'ses_current',
    situation: 'The tests pass.',
    previousUser: '',
    text: 'run the tests. Review the diff. Then commit.',
    mode: 'typing',
  })
  controller.accepted('run the tests. Review the diff.')
  expect(controller.suffix).toBe(' Then commit.')
  controller.accepted('run the tests. Review the diff. Then commit.')
  controller.update(snapshot('run the tests. Review the diff. Then commit.'))
  expect(request).toHaveBeenCalledTimes(2)
  expect(controller.suffix).toBe('')
  refill.resolve({ text: 'run the tests. Review the diff. Then commit. Push the branch.', continuations: [' Watch CI.'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe(' Push the branch.')
  controller.dispose()
})

test('an idle suggestion stays a single action until the user accepts it', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string; continuations: string[] }>()
  const request = vi.fn(async (input: SuggestInput) => {
    if (input.mode === 'next') return { text: 'Review the changes.' }
    if (input.text === 'Review the changes.') return refill.promise
    return { text: '' }
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('', { mode: 'next' }))
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.preview).toBe('Review the changes.')
  expect(request).toHaveBeenCalledTimes(1)
  controller.accepted('Review the changes.')
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ mode: 'typing', text: 'Review the changes.' }))
  refill.resolve({ text: 'Review the changes. Check cancellation.', continuations: [' Explain any issues.'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe(' Check cancellation.')
  controller.accepted('Review the changes. Check cancellation.')
  expect(controller.suffix).toBe(' Explain any issues.')
  controller.dispose()
})

test('editing before the first acceptance cancels short-reply lookahead', async () => {
  vi.useFakeTimers()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input, signal: AbortSignal) => {
    signals.push(signal)
    return signals.length === 1 ? { text: 'run the tests.' } : new Promise<never>(() => {})
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  expect(request).toHaveBeenCalledTimes(2)
  controller.update(snapshot('different'))
  expect(signals[1]?.aborted).toBe(true)
  controller.dispose()
})

test('a synchronous view change prevents eager lookahead after eligibility or context is lost', async () => {
  vi.useFakeTimers()
  for (const change of [{ eligible: false }, { situation: 'A different reply.' }]) {
    const reply = Promise.withResolvers<{ text: string }>()
    const request = vi.fn(async () => reply.promise)
    let loseContext = false
    const controller = new AutocompleteController(request, () => {
      if (!loseContext) return
      loseContext = false
      controller.update(snapshot('run ', change))
    })
    controller.update(snapshot())
    await vi.advanceTimersByTimeAsync(150)
    loseContext = true
    reply.resolve({ text: 'run the tests.' })
    await vi.advanceTimersByTimeAsync(0)
    expect(request).toHaveBeenCalledTimes(1)
    expect(controller.suffix).toBe('')
    controller.dispose()
  }
})

test('editing or dismissing a chain cancels speculative work and ignores late responses', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string }>()
  const calls: AbortSignal[] = []
  const request = vi.fn(async (_input, signal: AbortSignal) => {
    calls.push(signal)
    return calls.length === 1 ? { text: 'run the tests.', continuations: [' Review the diff.'] } : refill.promise
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  controller.accepted('run the tests.')
  controller.update(snapshot('something different'))
  expect(calls[1]?.aborted).toBe(true)
  refill.resolve({ text: 'run the tests. Review the diff. Push changes.' })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('')
  controller.dispose()
})

test('backspacing cancels refill while retaining a compatible cached continuation', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string }>()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input, signal: AbortSignal) => {
    signals.push(signal)
    return signals.length === 1 ? { text: 'run the tests.', continuations: [' Review the diff.'] } : refill.promise
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  controller.accepted('run the tests.')
  controller.update(snapshot('run the test'))
  expect(signals[1]?.aborted).toBe(true)
  expect(controller.suffix).toBe('s.')
  refill.resolve({ text: 'run the tests. Review the diff. Push changes.' })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('s.')
  controller.dispose()
})

test('a refill failure notifies the view after the cached chain is consumed', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string }>()
  const changed = vi.fn()
  const request = vi.fn(async (input: { text: string }) => input.text === 'run '
    ? { text: 'run the tests.' } : refill.promise)
  const controller = new AutocompleteController(request, changed)
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  controller.accepted('run the tests.')
  expect(controller.suffix).toBe('')
  const notifications = changed.mock.calls.length
  refill.reject(new Error('Generation unavailable'))
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.error).toBe('Generation unavailable')
  expect(changed.mock.calls.length).toBeGreaterThan(notifications)
  controller.dispose()
})

test('generation state includes an awaited refill but excludes debounce and finished work', async () => {
  vi.useFakeTimers()
  const foreground = Promise.withResolvers<{ text: string; continuations: string[] }>()
  const refill = Promise.withResolvers<{ text: string }>()
  const request = vi.fn(async (input: SuggestInput) => input.text === 'run ' ? foreground.promise : refill.promise)
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  expect(controller.generating).toBe(false)
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.generating).toBe(true)
  expect(controller.suffix).toBe('')
  foreground.resolve({ text: 'run the tests.', continuations: [' Review the diff.'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.loading).toBe(false)
  expect(controller.generating).toBe(true)
  expect(controller.suffix).toBe('the tests.')
  controller.accepted('run the tests.')
  controller.accepted('run the tests. Review the diff.')
  expect(controller.suffix).toBe('')
  expect(controller.generating).toBe(true)
  refill.resolve({ text: 'run the tests. Review the diff. Explain any issues.' })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.generating).toBe(false)
  expect(controller.suffix).toBe(' Explain any issues.')
  controller.dispose()
  expect(controller.generating).toBe(false)
})

test('typing is debounced and a fresh request supersedes an old response', async () => {
  vi.useFakeTimers()
  const calls: { signal: AbortSignal; resolve: (output: { text: string }) => void }[] = []
  const request = vi.fn((_input, signal: AbortSignal) => new Promise<{ text: string }>((resolve) => calls.push({ signal, resolve })))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('r'))
  await vi.advanceTimersByTimeAsync(100)
  controller.update(snapshot('run '))
  await vi.advanceTimersByTimeAsync(149)
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(controller.loading).toBe(true)
  controller.update(snapshot('review '))
  expect(calls[0]?.signal.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(150)
  calls[0]?.resolve({ text: 'run the tests' })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('')
  calls[1]?.resolve({ text: 'review the diff' })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('the diff')
  expect(controller.loading).toBe(false)
  controller.dispose()
})

test('a trailing space preserves the original debounce deadline and request draft', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: '' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('Please review'))
  await vi.advanceTimersByTimeAsync(100)
  controller.update(snapshot('Please review '))
  await vi.advanceTimersByTimeAsync(49)
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Please review' }), expect.any(AbortSignal))
  controller.update(snapshot('Please review  '))
  await vi.advanceTimersByTimeAsync(300)
  expect(request).toHaveBeenCalledTimes(1)
  expect(controller.suffix).toBe('')
  controller.dispose()
})

test('spaces preserve an in-flight request and align its result with the actual buffer', async () => {
  vi.useFakeTimers()
  const response = Promise.withResolvers<{ text: string; continuations: string[] }>()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
    signals.push(signal)
    return signals.length === 1 ? response.promise : new Promise<never>(() => {})
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('Please review'))
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('Please review '))
  controller.update(snapshot('Please review  '))
  expect(signals[0]?.aborted).toBe(false)
  expect(controller.loading).toBe(true)
  response.resolve({ text: 'Please review the changes.', continuations: [' Check cancellation.', ' Explain any issues.'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('the changes.')
  expect(request).toHaveBeenCalledTimes(1)
  controller.accepted('Please review  the changes.')
  expect(controller.suffix).toBe(' Check cancellation.')
  controller.dispose()
})

test('all trailing-space edits preserve the original deadline and request draft', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: '' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('Please review   '))
  for (const text of ['Please review ', 'Please review', 'Please review    ', 'Please review']) {
    await vi.advanceTimersByTimeAsync(30)
    controller.update(snapshot(text))
  }
  await vi.advanceTimersByTimeAsync(29)
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Please review   ' }), expect.any(AbortSignal))
  controller.update(snapshot('Please review '))
  controller.update(snapshot('Please review'))
  await vi.advanceTimersByTimeAsync(300)
  expect(request).toHaveBeenCalledTimes(1)
  controller.dispose()
})

test('deleting trailing spaces preserves active generation and its word boundary', async () => {
  vi.useFakeTimers()
  const response = Promise.withResolvers<{ text: string; continuations: string[] }>()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
    signals.push(signal)
    return signals.length === 1 ? response.promise : new Promise<never>(() => {})
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('Please review   '))
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('Please review '))
  controller.update(snapshot('Please review'))
  expect(signals[0]?.aborted).toBe(false)
  response.resolve({ text: 'Please review   the changes.', continuations: [' Check cancellation.', ' Explain any issues.'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe(' the changes.')
  expect(request).toHaveBeenCalledTimes(1)
  controller.accepted('Please review the changes.')
  expect(controller.suffix).toBe(' Check cancellation.')
  controller.dispose()
})

test('cached token continuations survive repeated trailing-space undo and redo', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string }>()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
    signals.push(signal)
    if (signals.length === 1) return { text: 'package.json scripts' }
    if (signals.length === 2) return refill.promise
    return new Promise<never>(() => {})
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('package.'))
  await vi.advanceTimersByTimeAsync(150)
  for (const text of ['package. ', 'package.   ', 'package. ', 'package.', 'package.  ', 'package.']) {
    controller.update(snapshot(text))
    expect(controller.suffix).toBe('json scripts')
    expect(signals[1]?.aborted).toBe(false)
  }
  refill.resolve({ text: 'package.json scripts Check the commands.' })
  await vi.advanceTimersByTimeAsync(0)
  controller.update(snapshot('package. '))
  controller.update(snapshot('package.'))
  expect(controller.suffix).toBe('json scripts')
  expect(request).toHaveBeenCalledTimes(2)
  controller.accepted('package.json scripts')
  expect(controller.suffix).toBe(' Check the commands.')
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[2]?.[0].text).toBe('package.json scripts Check the commands.')
  controller.dispose()
})

test('token separators survive focus changes and cache reuse after trailing-space edits', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string }>()
  const request = vi.fn(async (_input: SuggestInput) => {
    if (request.mock.calls.length === 1) return { text: 'package.json' }
    if (request.mock.calls.length === 2) return refill.promise
    return { text: '' }
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('package.'))
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('package. '))
  controller.update(snapshot('package. ', { eligible: false }))
  controller.update(snapshot('package. '))
  controller.update(snapshot('package.'))
  expect(controller.suffix).toBe('json')
  controller.dispose()

  const pending = Promise.withResolvers<{ text: string }>()
  const cachedRequest = vi.fn(async (_input: SuggestInput) => {
    if (cachedRequest.mock.calls.length === 1) return { text: 'package.json' }
    if (cachedRequest.mock.calls.length === 2) return pending.promise
    return { text: '' }
  })
  const cached = new AutocompleteController(cachedRequest, () => {})
  cached.update(snapshot('package.'))
  await vi.advanceTimersByTimeAsync(150)
  cached.accepted('package.json')
  cached.update(snapshot('package.json '))
  pending.resolve({ text: 'package.jsonc' })
  await vi.advanceTimersByTimeAsync(0)
  expect(cached.suffix).toBe('c')
  cached.update(snapshot('package.json'))
  expect(cached.suffix).toBe('c')
  cached.update(snapshot('different'))
  cached.update(snapshot('package.json'))
  expect(cached.suffix).toBe('c')
  cached.dispose()
})

test('cached word separators and empty refill outcomes survive space deletion', async () => {
  vi.useFakeTimers()
  for (const timing of ['during', 'after']) {
    const refill = Promise.withResolvers<{ text: string }>()
    const signals: AbortSignal[] = []
    const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
      signals.push(signal)
      return signals.length === 1
        ? { text: 'Please review   the changes.', continuations: [' Check cancellation.'] }
        : refill.promise
    })
    const controller = new AutocompleteController(request, () => {})
    controller.update(snapshot('Please review   '))
    await vi.advanceTimersByTimeAsync(150)
    if (timing === 'during') {
      controller.update(snapshot('Please review '))
      controller.update(snapshot('Please review'))
    }
    refill.resolve({ text: '' })
    await vi.advanceTimersByTimeAsync(0)
    if (timing === 'after') {
      controller.update(snapshot('Please review '))
      controller.update(snapshot('Please review'))
    }
    expect(controller.suffix).toBe(' the changes.')
    controller.accepted('Please review the changes.')
    controller.update(snapshot('Please review the changes.  '))
    controller.update(snapshot('Please review the changes.'))
    expect(controller.suffix).toBe(' Check cancellation.')
    controller.accepted('Please review the changes. Check cancellation.')
    await vi.advanceTimersByTimeAsync(300)
    expect(request).toHaveBeenCalledTimes(2)
    expect(signals[1]?.aborted).toBe(false)
    controller.dispose()
  }
})

test('removing whitespace-only input restores next mode without cancelling the pending action', async () => {
  vi.useFakeTimers()
  for (const start of ['', '   ']) {
    const response = Promise.withResolvers<{ text: string; continuations: string[] }>()
    const signals: AbortSignal[] = []
    const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
      signals.push(signal)
      return response.promise
    })
    const controller = new AutocompleteController(request, () => {})
    controller.update(snapshot(start, { mode: start.length === 0 ? 'next' : 'typing' }))
    await vi.advanceTimersByTimeAsync(start.length === 0 ? 0 : 150)
    controller.update(snapshot(' '))
    controller.update(snapshot('', { mode: 'next' }))
    controller.update(snapshot('  '))
    controller.update(snapshot('', { mode: 'next' }))
    expect(signals[0]?.aborted).toBe(false)
    response.resolve({ text: start + 'Review the changes.', continuations: [' Check the tests.', ' Explain any issues.'] })
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.suffix).toBe('Review the changes.')
    expect(request).toHaveBeenCalledTimes(1)
    controller.dispose()
  }
})

test('internal spaces, line breaks and deleted letters still supersede generation', async () => {
  vi.useFakeTimers()
  for (const text of ['Please  review', 'Please review\n', 'Please revie']) {
    let signal: AbortSignal | undefined
    const request = vi.fn(async (_input: SuggestInput, value: AbortSignal) => {
      signal = value
      return new Promise<never>(() => {})
    })
    const controller = new AutocompleteController(request, () => {})
    controller.update(snapshot('Please review '))
    await vi.advanceTimersByTimeAsync(150)
    controller.update(snapshot(text))
    expect(signal?.aborted).toBe(true)
    controller.dispose()
  }
})

test('a space preserves cached chunks and rebases the active refill without restarting it', async () => {
  vi.useFakeTimers()
  const refill = Promise.withResolvers<{ text: string }>()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
    signals.push(signal)
    return signals.length === 1 ? { text: 'Please review the changes.', continuations: [' Check cancellation.'] } : refill.promise
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('Please review'))
  await vi.advanceTimersByTimeAsync(150)
  expect(request).toHaveBeenCalledTimes(2)
  controller.update(snapshot('Please review  '))
  expect(signals[1]?.aborted).toBe(false)
  expect(controller.suffix).toBe('the changes.')
  refill.resolve({ text: 'Please review the changes. Check cancellation. Explain any issues.' })
  await vi.advanceTimersByTimeAsync(0)
  controller.accepted('Please review  the changes.')
  expect(controller.suffix).toBe(' Check cancellation.')
  controller.accepted('Please review  the changes. Check cancellation.')
  expect(controller.suffix).toBe(' Explain any issues.')
  controller.dispose()
})

test('spaces preserve cached empty refills both during generation and after it completes', async () => {
  vi.useFakeTimers()
  for (const timing of ['during', 'after']) {
    const refill = Promise.withResolvers<{ text: string }>()
    const signals: AbortSignal[] = []
    const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
      signals.push(signal)
      return signals.length === 1
        ? { text: 'Please review the changes.', continuations: [' Check cancellation.'] }
        : refill.promise
    })
    const controller = new AutocompleteController(request, () => {})
    controller.update(snapshot('Please review'))
    await vi.advanceTimersByTimeAsync(150)
    expect(request).toHaveBeenCalledTimes(2)
    if (timing === 'during') controller.update(snapshot('Please review  '))
    refill.resolve({ text: '' })
    await vi.advanceTimersByTimeAsync(0)
    if (timing === 'after') controller.update(snapshot('Please review  '))
    controller.accepted('Please review  the changes.')
    expect(controller.suffix).toBe(' Check cancellation.')
    controller.accepted('Please review  the changes. Check cancellation.')
    await vi.advanceTimersByTimeAsync(300)
    expect(request).toHaveBeenCalledTimes(2)
    expect(signals[1]?.aborted).toBe(false)
    expect(controller.suffix).toBe('')
    controller.dispose()
  }
})

test('a space carries an empty-input next request into typing without cancelling it', async () => {
  vi.useFakeTimers()
  const response = Promise.withResolvers<{ text: string }>()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
    signals.push(signal)
    return signals.length === 1 ? response.promise : new Promise<never>(() => {})
  })
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('', { mode: 'next' }))
  await vi.advanceTimersByTimeAsync(0)
  controller.update(snapshot(' '))
  expect(signals[0]?.aborted).toBe(false)
  response.resolve({ text: 'Review the changes.' })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('Review the changes.')
  expect(request.mock.calls[0]?.[0].mode).toBe('next')
  controller.dispose()
})

test('spaces do not preserve work after a conversation change or loss of eligibility', async () => {
  vi.useFakeTimers()
  const signals: AbortSignal[] = []
  const request = vi.fn(async (_input: SuggestInput, signal: AbortSignal) => {
    signals.push(signal)
    return new Promise<never>(() => {})
  })
  for (const change of [{ situation: 'Different reply.' }, { eligible: false }, { scope: 'other:reply' }]) {
    const controller = new AutocompleteController(request, () => {})
    controller.update(snapshot('Please review'))
    await vi.advanceTimersByTimeAsync(150)
    const signal = signals.at(-1)
    controller.update(snapshot('Please review ', change))
    expect(signal?.aborted).toBe(true)
    controller.dispose()
  }
})

test('a space does not turn a missing next suggestion into another request', async () => {
  vi.useFakeTimers()
  const response = Promise.withResolvers<{ text: string }>()
  const request = vi.fn(async () => response.promise)
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('', { mode: 'next' }))
  await vi.advanceTimersByTimeAsync(0)
  controller.update(snapshot(' '))
  response.resolve({ text: '' })
  await vi.advanceTimersByTimeAsync(300)
  expect(controller.suffix).toBe('')
  expect(request).toHaveBeenCalledTimes(1)
  controller.dispose()
})

test('a matching continuation stays instant; menus, cursor moves and sessions suppress it', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async (input: { text: string }) => ({ text: input.text === 'run ' ? 'run the tests' : '' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.suffix).toBe('the tests')
  controller.update(snapshot('run the '))
  expect(controller.suffix).toBe('tests')
  await vi.advanceTimersByTimeAsync(150)
  expect(request).toHaveBeenCalledTimes(2)
  controller.update(snapshot('run the ', { eligible: false }))
  expect(controller.suffix).toBe('')
  controller.update(snapshot('run the '))
  expect(controller.suffix).toBe('tests')
  controller.dismiss()
  controller.update(snapshot('run the '))
  expect(controller.suffix).toBe('')
  controller.update(snapshot('run ', { scope: 'different:reply' }))
  expect(controller.suffix).toBe('')
  controller.dispose()
})

test('turn-end suggestions cancel as soon as typing starts and no-suggestion is cached', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async (input: { text: string }) => ({ text: input.text ? '' : 'run the tests' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('', { mode: 'next' }))
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe('run the tests')
  controller.update(snapshot('r'))
  expect(controller.suffix).toBe('')
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('r', { eligible: false }))
  controller.update(snapshot('r'))
  await vi.advanceTimersByTimeAsync(150)
  expect(request.mock.calls.map(([input]) => input.text)).toEqual(['', 'r'])
  controller.dispose()
})

test('explicit word acceptance preserves the rest of a next-action suggestion', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async (input: SuggestInput) => ({ text: input.mode === 'next' ? 'review and commit the changes' : '' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot('', { mode: 'next' }))
  await vi.advanceTimersByTimeAsync(0)
  controller.accepted('review')
  controller.update(snapshot('review'))
  expect(controller.suffix).toBe(' and commit the changes')
  controller.accepted('review and')
  controller.update(snapshot('review and'))
  expect(controller.suffix).toBe(' commit the changes')
  await vi.advanceTimersByTimeAsync(200)
  expect(request).toHaveBeenCalledTimes(2)
  controller.dispose()
})

test('streaming reply revisions invalidate requests, candidates and cached misses', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async (input: SuggestInput) => ({ text: input.situation === 'final' && input.text === 'run ' ? 'run the tests' : '' }))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot())
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.suffix).toBe('')
  controller.update(snapshot('run ', { situation: 'final' }))
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.suffix).toBe('the tests')
  controller.update(snapshot('run ', { situation: 'new context' }))
  expect(controller.suffix).toBe('')
  await vi.advanceTimersByTimeAsync(150)
  expect(request).toHaveBeenCalledTimes(4)
  controller.dispose()
})

test('typing includes the original preceding question and does not reuse another question\'s candidate', async () => {
  vi.useFakeTimers()
  expect(submittedText({ 'opencode-snippets:submitted': { text: '#pr explain this' } }, 'Expanded skill')).toBe('#pr explain this')
  const request = vi.fn(async (input: { text: string }) => ({ text: input.text === 'and why ' ? 'and why does it need that section?' : '' }))
  const controller = new AutocompleteController(request, () => {})
  const state = snapshot('and why ', { previousUser: 'what does pr do?' })
  expect(suggestionPrompt(state, [])).toContain('what does pr do?')
  expect(suggestionPrompt(state, [])).toContain('finish a coherent question')
  controller.update(state)
  await vi.advanceTimersByTimeAsync(150)
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ previousUser: 'what does pr do?' }), expect.any(AbortSignal))
  expect(controller.suffix).toBe('does it need that section?')
  controller.update({ ...state, previousUser: 'what does retro do?' })
  expect(controller.suffix).toBe('')
  await vi.advanceTimersByTimeAsync(150)
  expect(request).toHaveBeenCalledTimes(4)
  controller.dispose()
})

test('history keeps the human follow-up and discards quoted replies, pasted material and empty reactions', () => {
  expect(exampleText('↳ Loaded review\n> The tests passed.\n\n[Image 1] commit and push')).toBe('commit and push')
  expect(exampleText('try another approach ↳ Loaded opencode-db')).toBe('try another approach')
  for (const prompt of ['[Image 1]', '> let us deploy', 'ok!', 'continue', 'sounds good', 'https://example.org/1', '```sh\nrun it\n```', 'a '.repeat(220)]) {
    expect(exampleText(prompt)).toBeUndefined()
  }
})

test('merged examples include distinct follow-ups to a similar reply up to the limit', () => {
  const drafts = ['run tests', 'run lint', 'run both', 'run build', 'run all'].map((prompt) => ({
    prompt,
  }))
  const replies = [{ prompt: 'run tests' }, { prompt: 'open a PR' }, { prompt: 'ship it' }]
  expect(mergePromptExamples(drafts, replies)).toEqual([
    drafts[0],
    drafts[1],
    replies[1],
    replies[2],
    drafts[2],
  ])
  expect(mergePromptExamples(drafts, [])).toEqual(drafts)
})

test('native history finds original human prompts through synthetic turns and federates safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-autocomplete-'))
  const path = join(root, 'history.db')
  const source = new Database(path)
  source.exec(`
    create table session_v2(id text primary key, parent_id text, title text, directory text, time_updated integer);
    create table session_message(id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
    create index session_message_seq on session_message(session_id, seq);
    insert into session_v2 values ('ses_past', NULL, 'Past', '/project', 1),
      ('ses_later', NULL, 'Later', '/project', 80000),
      ('ses_auto', NULL, 'Automation', '/automation', 1), ('ses_current', NULL, 'Current', '/project', 1),
      ('ses_child', 'ses_past', 'Child', '/project', 1),
      ('ses_job', NULL, 'Scheduled job', '/projects/shepherd/topic-agent', 1);
    insert into session_message values
      ('msg_reply', 'ses_past', 'assistant', 1, 1, 1, '{"content":[{"type":"text","text":"Tests pass"}]}'),
      ('msg_idle', 'ses_past', 'idle', 2, 1, 1, '{}'),
      ('msg_user', 'ses_past', 'user', 3, 2, 2, '{"agents":[],"text":"Expanded review","metadata":{"opencode-snippets:submitted":{"text":"#review then commit"}}}'),
      ('msg_noise', 'ses_past', 'user', 4, 3, 3, '{"agents":[],"text":"[Image 1]"}'),
      ('msg_bot', 'ses_past', 'user', 5, 4, 4, '{"agents":[],"text":"#review then deploy","metadata":{"automation":{}}}'),
      ('msg_later_reply', 'ses_later', 'assistant', 1, 79000, 79000, '{"content":[{"type":"text","text":"Tests pass"}]}'),
      ('msg_later', 'ses_later', 'user', 2, 80000, 80000, '{"agents":[],"text":"#review another change"}'),
      ('msg_auto_reply', 'ses_auto', 'assistant', 1, 1, 1, '{"content":[{"type":"text","text":"Tests pass"}]}'),
      ('msg_auto_user', 'ses_auto', 'user', 2, 2, 2, '{"text":"automated message"}'),
      ('msg_current_reply', 'ses_current', 'assistant', 1, 1, 1, '{"content":[{"type":"text","text":"Tests pass"}]}'),
      ('msg_current_user', 'ses_current', 'user', 2, 2, 2, '{"agents":[],"text":"exclude current"}'),
      ('msg_child_reply', 'ses_child', 'assistant', 1, 1, 1, '{"content":[{"type":"text","text":"Tests pass"}]}'),
      ('msg_child_user', 'ses_child', 'user', 2, 2, 2, '{"agents":[],"text":"exclude child"}'),
      ('msg_job_reply', 'ses_job', 'assistant', 1, 1, 1, '{"content":[{"type":"text","text":"Tests pass"}]}'),
      ('msg_job_user', 'ses_job', 'user', 2, 2, 2, '{"agents":[],"text":"exclude scheduled job"}');
  `)
  const db = new HistoryDatabase(path)
  const history = new HistorySources({ sources: [{ id: 'fixture', path, indexPath: join(root, 'index.db') }] })
  const provider = { model: 'fixture', embed: async (texts: readonly string[]) => texts.map(() => new Float32Array([1, 0])) }
  try {
    expect(db.humanPrompt('msg_user')).toBe('#review then commit')
    expect(db.humanPrompt('msg_auto_user')).toBeUndefined()
    expect(db.humanPrompt('msg_bot')).toBeUndefined()
    expect(db.humanPrompt('msg_reply')).toBeUndefined()
    await history.sync(provider)
    const ordinary = await history.search('Tests pass', { limit: 40, excludeSubagents: true }, { semantic: true, lexical: false, sync: false }, provider)
    expect(ordinary.rows.some(row => row.sessionId === 'ses_job')).toBe(true)
    await expect(history.promptExamples('#review', 'fixture::ses_current', {
      model: provider.model, embed: async () => { throw new Error('Ollama unavailable') },
    })).rejects.toThrow(/lexical/i)
    expect(await history.promptExamples('#review', 'fixture::ses_current', provider, { at: 70_000 })).toEqual([
      { prompt: '#review then commit', assistant: 'Tests pass' },
    ])
    expect(await history.promptExamples('#review', 'fixture::ses_current', provider)).toContainEqual({
      prompt: '#review another change',
      assistant: 'Tests pass',
    })
    const embeddings = await history.embedPromptQueries('#review', 'Tests pass', provider)
    const sharded = (
      await Promise.all(
        [0, 1].map((index) =>
          history.promptExampleCandidates('#review', 'fixture::ses_current', provider, {
            at: 70_000,
            shard: { index, count: 2 },
            embeddings,
          }),
        ),
      )
    ).flat()
    expect(
      rankPromptExampleCandidates(sharded, { at: 70_000, hasDraft: true, hasSituation: true }),
    ).toEqual([{ prompt: '#review then commit', assistant: 'Tests pass' }])
  } finally { history.close(); db.close(); source.close(); rmSync(root, { recursive: true, force: true }) }
})

test('legacy history excludes synthetic parts and automation prompts', () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-autocomplete-legacy-'))
  const path = join(root, 'history.db')
  const source = new Database(path)
  source.exec(`
    create table session(id text primary key, title text, directory text, time_updated integer);
    create table message(id text primary key, session_id text, data text, time_created integer, time_updated integer);
    create table part(id text primary key, message_id text, session_id text, data text, time_updated integer);
    insert into session values ('ses_past', 'Past', '/project', 1);
    insert into message values ('msg_reply', 'ses_past', '{"role":"assistant"}', 1, 1), ('msg_user', 'ses_past', '{"role":"user"}', 2, 2);
    insert into part values ('part_wrapper', 'msg_user', 'ses_past', '{"type":"text","text":"wrapper","synthetic":true}', 2),
      ('part_user', 'msg_user', 'ses_past', '{"type":"text","text":"commit and push"}', 2);
  `)
  const history = new HistoryDatabase(path)
  try {
    expect(history.humanPrompt('msg_user')).toBe('commit and push')
    source.exec(`update part set data = '{"type":"text","text":"Reply exactly OK"}' where id = 'part_user'`)
    expect(history.humanPrompt('msg_user')).toBeUndefined()
  } finally { history.close(); source.close(); rmSync(root, { recursive: true, force: true }) }
})

test('situation windows, anchored queries, and assistant context compaction prepare retrieval inputs', () => {
  const longReply = [
    'Opening summary about deploying the worker pool.',
    'x '.repeat(140),
    'The fallback migration flag controls rollback safety during cutover.',
    'y '.repeat(140),
    'Ready to commit and push when you confirm.',
  ].join(' ')
  const windows = situationWindows(longReply, 'skip the rollback flag')
  expect(windows).toHaveLength(3)
  expect(windows[0]).toContain('Opening summary')
  expect(windows[1]).toContain('Ready to commit')
  expect(windows[2]).toContain('rollback safety')
  expect(anchoredDraftQuery('if you decide to open one, ', ['Should I open an upstream pull request?'])).toContain('upstream pull request')
  expect(compactAssistantContext('See https://example.com\n```ts\nconst x = 1\n```\n**Done** with `deploy`')).toBe('See Done with deploy')
})

test('followingTurnPair skips mid-turn narration with multiple later assistant messages', () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-turn-pair-'))
  const path = join(root, 'history.db')
  const source = new Database(path)
  source.exec(`
    create table session_v2(id text primary key, parent_id text, title text, directory text, time_updated integer);
    create table session_message(id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
    create index session_message_seq on session_message(session_id, seq);
    insert into session_v2 values ('ses_a', NULL, 'A', '/p', 1);
    insert into session_message values
      ('a1', 'ses_a', 'assistant', 1, 1, 1, '{"content":[{"type":"text","text":"Reading file one"}]}'),
      ('a2', 'ses_a', 'assistant', 2, 2, 2, '{"content":[{"type":"text","text":"Reading file two"}]}'),
      ('a3', 'ses_a', 'assistant', 3, 3, 3, '{"content":[{"type":"text","text":"All edits finished."}]}'),
      ('u1', 'ses_a', 'user', 4, 4, 4, '{"agents":[],"text":"commit and push"}');
  `)
  const db = new HistoryDatabase(path)
  try {
    expect(db.followingTurnPair('ses_a', 'a1')).toBeUndefined()
    expect(db.followingTurnPair('ses_a', 'a3')).toEqual({
      userId: 'u1',
      prompt: 'commit and push',
      assistantId: 'a3',
      assistantText: 'All edits finished.',
      isFinal: true,
    })
    expect(db.precedingAssistant('ses_a', 'u1')).toEqual({ id: 'a3', text: 'All edits finished.' })
  } finally {
    db.close()
    source.close()
    rmSync(root, { recursive: true, force: true })
  }
})
