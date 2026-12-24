import { afterEach, expect, test, vi } from 'vitest'
import { AutocompleteController, type PromptSnapshot } from '../src/autocomplete-controller.js'
import type { SuggestInput, SuggestOutput } from '../src/autocomplete-rpc.js'
import { promptPrefix } from '../src/prompt-example.js'

afterEach(() => vi.useRealTimers())
const state = (text = 'Review'): PromptSnapshot => ({
  scope: 'reply', sessionID: 'session', situation: 'Ready', text, mode: 'typing', eligible: true,
})
const output = (text: string): SuggestOutput => ({ text, continuations: [' Next.', ' More.', ' Last.'] })
function harness() {
  vi.useFakeTimers()
  const fast = Promise.withResolvers<SuggestOutput>()
  const styled = Promise.withResolvers<SuggestOutput>()
  const request = vi.fn((_input: SuggestInput, _signal: AbortSignal) => fast.promise)
  const refine = vi.fn((_input: SuggestInput, _signal: AbortSignal) => styled.promise)
  const controller = new AutocompleteController(request, vi.fn(), 150, refine)
  return { fast, styled, request, refine, controller }
}

test('prefix keys normalize whitespace and stop at the same 256 characters as the embedding', () => {
  expect(promptPrefix('  Please\n review   ')).toBe('Please review')
  expect(promptPrefix('x'.repeat(256) + ' rest')).toBe('x'.repeat(256))
  expect(promptPrefix(' \n ')).toBe('')
})

test('fast results remain usable while style is pending and are refined when it arrives', async () => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(149)
  expect(h.request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(h.request).toHaveBeenCalledOnce()
  expect(h.refine).toHaveBeenCalledOnce()
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' the changes.')
  expect(h.controller.generating).toBe(true)
  expect(h.request).toHaveBeenCalledOnce()
  h.styled.resolve(output('Review for bugs please.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' for bugs please.')
  expect(h.controller.generating).toBe(false)
  h.controller.dispose()
})

test('a refinement that finishes first cancels the fast call and cannot be overwritten', async () => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  h.styled.resolve(output('Review for bugs please.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.request.mock.calls[0]?.[1].aborted).toBe(true)
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' for bugs please.')
  h.controller.dispose()
})

test('acceptance cancels style refinement before it can replace the accepted message', async () => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  h.controller.accepted('Review the changes.')
  expect(h.refine.mock.calls[0]?.[1].aborted).toBe(true)
  h.styled.resolve(output('Review for bugs please.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' Next.')
  h.controller.dispose()
})

test('trailing-space edits preserve both calls and rebase style including last-space deletion', async () => {
  const h = harness()
  h.controller.update(state('Review '))
  await vi.advanceTimersByTimeAsync(150)
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  h.controller.update(state('Review   '))
  expect(h.controller.suffix).toBe('the changes.')
  h.controller.update(state('Review'))
  expect(h.controller.suffix).toBe(' the changes.')
  expect(h.refine.mock.calls[0]?.[1].aborted).toBe(false)
  h.styled.resolve(output('Review for bugs please.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' for bugs please.')
  expect(h.request).toHaveBeenCalledOnce()
  expect(h.refine).toHaveBeenCalledOnce()
  h.controller.dispose()
})

test.each(['edit', 'dismiss', 'dispose', 'ineligible', 'context'])('%s cancels both calls and rejects stale refinement', async action => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  if (action === 'edit') h.controller.update(state('Check'))
  if (action === 'dismiss') h.controller.dismiss()
  if (action === 'dispose') h.controller.dispose()
  if (action === 'ineligible') h.controller.update({ ...state(), eligible: false })
  if (action === 'context') h.controller.update({ ...state(), situation: 'Another reply' })
  expect(h.request.mock.calls[0]?.[1].aborted).toBe(true)
  expect(h.refine.mock.calls[0]?.[1].aborted).toBe(true)
  h.styled.resolve(output('Review for bugs please.'))
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe('')
  h.controller.dispose()
})

test.each(['empty', 'failure'])('%s refinement preserves the fast suggestion', async kind => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  if (kind === 'empty') h.styled.resolve({ text: '' })
  if (kind === 'failure') h.styled.reject(new Error('Style unavailable'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' the changes.')
  expect(h.controller.generating).toBe(false)
  h.controller.dispose()
})

test('typing along the fast suggestion keeps it visible and refines the updated draft after a pause', async () => {
  vi.useFakeTimers()
  const first = Promise.withResolvers<SuggestOutput>()
  const second = Promise.withResolvers<SuggestOutput>()
  const request = vi.fn(async (input: SuggestInput) => output(input.text + ' the changes.'))
  const refine = vi.fn((_input: SuggestInput, _signal: AbortSignal) => first.promise)
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise)
  const controller = new AutocompleteController(request, vi.fn(), 150, refine)
  controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  controller.update(state('Review the'))
  expect(controller.suffix).toBe(' changes.')
  expect(refine.mock.calls[0]?.[1].aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(149)
  expect(refine).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(refine).toHaveBeenCalledTimes(2)
  expect(refine.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ text: 'Review the', cachedSuggestion: true }))
  expect(request).toHaveBeenCalledOnce()
  second.resolve(output('Review the code for bugs please.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.suffix).toBe(' code for bugs please.')
  controller.dispose()
})

test('an unrefined client cache hit resumes refinement without another fast generation', async () => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  h.fast.resolve(output('Review the changes.'))
  await vi.advanceTimersByTimeAsync(0)
  h.controller.update(state('Check'))
  h.controller.update(state())
  expect(h.controller.suffix).toBe(' the changes.')
  await vi.advanceTimersByTimeAsync(150)
  expect(h.request).toHaveBeenCalledOnce()
  expect(h.refine).toHaveBeenCalledTimes(2)
  h.styled.resolve(output('Review for bugs please.'))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.controller.suffix).toBe(' for bugs please.')
  h.controller.dispose()
})

test('a refined client cache hit does not generate the same wording again', async () => {
  const h = harness()
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  h.styled.resolve({ ...output('Review for bugs please.'), refined: true })
  await vi.advanceTimersByTimeAsync(0)
  h.controller.update(state('Check'))
  h.controller.update(state())
  await vi.advanceTimersByTimeAsync(150)
  expect(h.controller.suffix).toBe(' for bugs please.')
  expect(h.refine).toHaveBeenCalledOnce()
  expect(h.request).toHaveBeenCalledOnce()
  h.controller.dispose()
})

test('streaming updates ghost text live before completion and ignores stale stream IDs', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<SuggestOutput>()
  const request = vi.fn((_input: SuggestInput, _signal: AbortSignal) => pending.promise)
  const controller = new AutocompleteController(request, vi.fn(), 150, undefined, { stream: true })
  controller.update(state('Review '))
  await vi.advanceTimersByTimeAsync(150)
  const streamID = request.mock.calls[0]?.[0].streamID
  expect(streamID).toBeTruthy()
  controller.stream('wrong_stream', 'Review wrong')
  expect(controller.suffix).toBe('')
  controller.stream(streamID!, 'Review the')
  expect(controller.suffix).toBe('the')
  expect(controller.generating).toBe(true)
  controller.stream(streamID!, 'Review the changes')
  expect(controller.suffix).toBe('the changes')
  controller.stream(streamID!, 'Review the changes for bugs', [18])
  expect(controller.fragment).toBe('the changes')
  pending.resolve({ ...output('Review the changes for bugs.'), forks: [18], refined: true })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.fragment).toBe('the changes')
  expect(controller.suffix).toBe('the changes for bugs.')
  expect(controller.generating).toBe(false)
  controller.dispose()
})

test('speculative warmExamples throttles fast typing bursts and avoids keystroke thrashing', () => {
  let clock = 1000
  const warmExamples = vi.fn(async () => ({ ready: true }))
  const controller = new AutocompleteController(
    vi.fn(async () => ({ text: '' })),
    vi.fn(),
    150,
    undefined,
    { stream: true, warmExamples, warmThrottleMs: 350, now: () => clock },
  )
  const typed = 'can you check why recall is slow'
  for (let i = 1; i <= typed.length; i++) {
    clock += 80
    controller.update(state(typed.slice(0, i)))
  }
  expect(warmExamples.mock.calls.length).toBeLessThanOrEqual(4)
  expect(warmExamples.mock.calls.length).toBeGreaterThanOrEqual(2)
  controller.dispose()
})

test('fragment stops at model-emitted fork boundaries before full sentence end and rebases on trailing spaces', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<SuggestOutput>()
  const request = vi.fn((_input: SuggestInput, _signal: AbortSignal) => pending.promise)
  const controller = new AutocompleteController(request, vi.fn(), 150, undefined, { stream: true })
  controller.update(state('run '))
  await vi.advanceTimersByTimeAsync(150)
  pending.resolve({
    text: 'run the tests and if they pass, commit and push.',
    forks: [13, 30],
    refined: true,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.preview).toBe('the tests and if they pass, commit and push.')
  expect(controller.fragment).toBe('the tests')
  controller.accepted('run the tests')
  expect(controller.fragment).toBe(' and if they pass')
  controller.accepted('run the tests and if they pass')
  expect(controller.fragment).toBe(', commit and push.')
  controller.dispose()
})

test('restoring a cached suggestion after a space edit keeps the model stop at the same word', async () => {
  vi.useFakeTimers()
  const controller = new AutocompleteController(async input => input.text === 'Run '
    ? { text: 'Run both test suites.', forks: [8] }
    : { text: '' }, vi.fn())
  controller.update(state('Run '))
  await vi.advanceTimersByTimeAsync(150)
  controller.update(state('Run  '))
  expect(controller.fragment).toBe('both')
  controller.update(state('Other'))
  controller.update(state('Run  '))
  expect(controller.fragment).toBe('both')
  controller.dispose()
})

test('fragment stops before intermediate periods and accepts punctuation with the following fragment', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<SuggestOutput>()
  const request = vi.fn((_input: SuggestInput, _signal: AbortSignal) => pending.promise)
  const controller = new AutocompleteController(request, vi.fn(), 150, undefined, { stream: true })
  controller.update(state('Check '))
  await vi.advanceTimersByTimeAsync(150)
  pending.resolve({
    text: 'Check the tests. Add a regression test for streaming. Then commit and push.',
    forks: [38, 65],
    refined: true,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(controller.fragment).toBe('the tests')
  controller.accepted('Check the tests')
  expect(controller.fragment).toBe('. Add a regression test')
  controller.accepted('Check the tests. Add a regression test')
  expect(controller.fragment).toBe(' for streaming')
  controller.accepted('Check the tests. Add a regression test for streaming')
  expect(controller.fragment).toBe('. Then commit')
  controller.accepted('Check the tests. Add a regression test for streaming. Then commit')
  expect(controller.fragment).toBe(' and push.')
  controller.dispose()
})

test('presence pauses idle pre-warming in background, pre-warms situation when visible, and fires next on focused', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => ({ text: 'run the tests' }))
  const warmExamples = vi.fn(async () => ({ ready: true }))
  const controller = new AutocompleteController(request, vi.fn(), 150, undefined, {
    stream: true,
    warmExamples,
  })
  const baseIdle = {
    scope: 'ses_1:msg_2',
    sessionID: 'ses_1',
    situation: 'All tests pass and biome check reported zero warnings.',
    previousUser: 'check status',
    text: '',
    mode: 'next' as const,
    idle: true,
  }
  controller.update({ ...baseIdle, presence: 'background', eligible: false })
  await vi.advanceTimersByTimeAsync(100)
  expect(warmExamples).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()

  controller.update({ ...baseIdle, presence: 'visible', eligible: false })
  await vi.advanceTimersByTimeAsync(100)
  expect(warmExamples).toHaveBeenCalledTimes(1)
  expect(warmExamples).toHaveBeenCalledWith(
    expect.objectContaining({ sessionID: 'ses_1', text: '', situation: baseIdle.situation }),
    expect.any(AbortSignal),
  )
  expect(request).not.toHaveBeenCalled()

  controller.update({ ...baseIdle, presence: 'focused', eligible: true })
  await vi.advanceTimersByTimeAsync(0)
  expect(warmExamples).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ sessionID: 'ses_1', mode: 'next' }),
    expect.any(AbortSignal),
  )
  controller.dispose()
})
