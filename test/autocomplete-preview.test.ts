import { afterEach, expect, test, vi } from 'vitest'
import { AutocompleteController, type PromptSnapshot } from '../src/autocomplete-controller.js'
import type { SuggestInput } from '../src/autocomplete-rpc.js'
import { normalizeSuggestions } from '../src/autocomplete.js'

const snapshot = (text: string, mode: 'typing' | 'next' = 'typing'): PromptSnapshot => ({
  scope: 'session:reply', sessionID: 'ses_current', situation: 'Tests pass.',
  text, mode, eligible: true,
})
afterEach(() => vi.useRealTimers())

test.each([
  [snapshot('Wait '), 'for the build to finish¦ before merging.', ['for the build to finish', ' before merging.']],
  [snapshot('Explain '), 'the difference between reads and writes, then give an example.', ['the difference between reads and writes', ', then give an example.']],
  [snapshot('Check '), 'the logs¦ for all five failed jobs¦, then retry¦.', ['the logs', ' for all five failed jobs', ', then retry.']],
  [snapshot('', 'next'), '  Review both patches¦ and run the tests.', ['Review both patches', ' and run the tests.']],
  [{ ...snapshot('Run '), afterCursor: 'before lunch' }, ' both test suites¦ in staging before lunch', ['both test suites ', 'in staging ']],
  [{ ...snapshot('Run '), afterCursor: ' before lunch' }, 'the tests¦ in staging', ['the tests', ' in staging']],
  [snapshot('Open '), 'https://example.com/?page=2¦ and check version 1.2.', ['https://example.com/?page=2', ' and check version 1.2.']],
] as const)('Right keeps each thought intact in %j and preserves all text', async (initial, continuation, expected) => {
  vi.useFakeTimers()
  const controller = new AutocompleteController(async input => input.text === initial.text
    ? normalizeSuggestions(JSON.stringify({ continuation }), input)
    : { text: '' }, () => {})
  controller.update(initial)
  await vi.advanceTimersByTimeAsync(150)
  let text = initial.text
  for (const fragment of expected) {
    expect(controller.fragment).toBe(fragment)
    text += controller.fragment
    controller.accepted(text)
    controller.update({ ...initial, mode: 'typing', text })
  }
  expect(controller.preview).toBe('')
  controller.dispose()
})

test.each([
  ['For the environment: \n', ['- Dark floor. Keep it matte.', '\n- Soft light', '\n- Fog']],
  ['For the environment: ', ['\n- Dark floor', '\n- Soft light', '\n- Fog']],
  ['Lighting:\n1. ', ['Use warm light. Avoid glare.', '\n2. Add shadows', '\n3. Dim the background']],
  ['Lighting:\n  * Soft light', ['\n  * Shadows', '\n  * Reflections', '\n  * Bloom']],
] as const)('Right accepts one complete item at a time after %j', async (draft, items) => {
  vi.useFakeTimers()
  const continuation = items.join('') + '\n- Extra item'
  const request = vi.fn(async (input: SuggestInput) => normalizeSuggestions(JSON.stringify({ continuation }), input))
  const controller = new AutocompleteController(request, () => {})
  controller.update(snapshot(draft))
  await vi.advanceTimersByTimeAsync(150)
  let text: string = draft
  for (const [index, item] of items.entries()) {
    expect(controller.preview).toBe(items.slice(index).join(''))
    expect(controller.sentence).toBe(item)
    expect(controller.fragment).toBe(item)
    text += controller.fragment
    controller.accepted(text)
    controller.update(snapshot(text))
  }
  expect(controller.preview).toBe('')
  expect(request).toHaveBeenCalledTimes(1)
  controller.dispose()
})

test('all prepared sentences are visible while each acceptance inserts only one', async () => {
  vi.useFakeTimers()
  const continuation = ' the changes for bugs. Check cancellation. Explain any issues.'
  const controller = new AutocompleteController(async input => input.text === 'Review'
    ? normalizeSuggestions(JSON.stringify({ continuation }), input)
    : new Promise<never>(() => {}), () => {})
  controller.update(snapshot('Review'))
  await vi.advanceTimersByTimeAsync(150)
  let text = 'Review'
  let remaining = continuation
  for (const sentence of [' the changes for bugs.', ' Check cancellation.', ' Explain any issues.']) {
    expect(controller.preview).toBe(remaining)
    expect(controller.sentence).toBe(sentence)
    text += controller.sentence
    controller.accepted(text)
    controller.update(snapshot(text))
    remaining = remaining.slice(sentence.length)
  }
  expect(controller.preview).toBe('')
  expect(controller.sentence).toBe('')
  expect(text).toBe('Review' + continuation)
  controller.dispose()
})

test('a long next-action sentence accepts across the old eight-word and sixteen-word chunks', async () => {
  vi.useFakeTimers()
  const first = 'Review the implementation for cancellation bugs and stale results while preserving the existing typing behavior and native menus.'
  const continuation = first + ' Add a regression test.'
  const controller = new AutocompleteController(async input => input.mode === 'next'
    ? normalizeSuggestions(JSON.stringify({ continuation }), input)
    : new Promise<never>(() => {}), () => {})
  controller.update(snapshot('', 'next'))
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.preview).toBe(continuation)
  expect(controller.sentence).toBe(first)
  controller.accepted(first)
  expect(controller.preview).toBe(' Add a regression test.')
  expect(controller.sentence).toBe(' Add a regression test.')
  controller.update({ ...snapshot(first), eligible: false })
  expect(controller.preview).toBe('')
  expect(controller.sentence).toBe('')
  controller.dispose()
})

test('word acceptance and trailing spaces retain the complete remaining preview', async () => {
  vi.useFakeTimers()
  const controller = new AutocompleteController(async input => input.text === 'Please review'
    ? { text: 'Please review the changes.', continuations: [' Check the tests.'] }
    : new Promise<never>(() => {}), () => {})
  controller.update(snapshot('Please review'))
  await vi.advanceTimersByTimeAsync(150)
  controller.update(snapshot('Please review  '))
  expect(controller.preview).toBe('the changes. Check the tests.')
  controller.accepted('Please review  the')
  expect(controller.preview).toBe(' changes. Check the tests.')
  expect(controller.sentence).toBe(' changes.')
  controller.dismiss()
  expect(controller.preview).toBe('')
  controller.dispose()
})

test('URL punctuation stays intact during sentence acceptance', async () => {
  vi.useFakeTimers()
  const first = ' open https://example.com/?page=2 and report the results.'
  const continuation = first + ' Check the redirects.'
  const controller = new AutocompleteController(async input => input.text === 'Please'
    ? normalizeSuggestions(JSON.stringify({ continuation }), input)
    : new Promise<never>(() => {}), () => {})
  controller.update(snapshot('Please'))
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.preview).toBe(continuation)
  expect(controller.sentence).toBe(first)
  controller.dispose()
})

test('preview caps upcoming sentences at three and reveals the next one after acceptance', async () => {
  vi.useFakeTimers()
  const continuation = ' the changes. Check cancellation. Explain issues. Add tests. Report results.'
  const controller = new AutocompleteController(async input => input.text === 'Review'
    ? normalizeSuggestions(JSON.stringify({ continuation }), input)
    : new Promise<never>(() => {}), () => {})
  controller.update(snapshot('Review'))
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.preview).toBe(' the changes. Check cancellation. Explain issues.')
  expect(controller.sentence).toBe(' the changes.')
  controller.accepted('Review the changes.')
  expect(controller.preview).toBe(' Check cancellation. Explain issues. Add tests.')
  expect(controller.sentence).toBe(' Check cancellation.')
  controller.accepted('Review the changes. Check cancellation.')
  expect(controller.preview).toBe(' Explain issues. Add tests. Report results.')
  controller.dispose()
})

test('preview counts only upcoming sentences and preserves dots inside URLs and numbers', async () => {
  vi.useFakeTimers()
  const draft = 'Tests pass. Please'
  const first = ' open https://example.com/?page=2 and check version 1.2.'
  const controller = new AutocompleteController(async input => input.text === draft
    ? { text: draft + first, continuations: [' Check redirects.', ' Add tests.', ' Report results.'] }
    : new Promise<never>(() => {}), () => {})
  controller.update(snapshot(draft))
  await vi.advanceTimersByTimeAsync(150)
  expect(controller.preview).toBe(first + ' Check redirects. Add tests.')
  expect(controller.sentence).toBe(first)
  controller.update(snapshot(draft + ' '))
  expect(controller.preview).toBe(first.trimStart() + ' Check redirects. Add tests.')
  controller.dispose()
})
