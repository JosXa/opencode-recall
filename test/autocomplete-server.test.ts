import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Model, type Plugin, Provider } from '@opencode/plugin'
import { afterEach, expect, test, vi } from 'vitest'
import { autocompleteFormat, autocompleteVariant } from '../src/autocomplete-format.js'
import {
  endsWithSentenceTerminator,
  extractPartialContinuation,
  normalizePartialSuggestion,
  normalizeSuggestions,
  parseForks,
  registerAutocomplete,
  suggestionPrompt,
  typingDraftPrompt,
  typingSystemPrompt,
  typingUserPrompt,
} from '../src/autocomplete.js'
import type {
  RefineInput,
  SetPresenceInput,
  SuggestInput,
  SuggestOutput,
  WarmExamplesInput,
} from '../src/autocomplete-rpc.js'
import { executeNodeWorker } from '../src/node-worker-client.js'
import { clearRepoAgentsCache, readRepoAgentsMd } from '../src/repo-agents.js'

const examples = [{ prompt: '#review then commit' }]
vi.mock('../src/node-worker-client.js', () => ({ executeNodeWorker: vi.fn() }))
afterEach(() => vi.mocked(executeNodeWorker).mockReset())

type Call = ReturnType<typeof call>
type Handler = (input: SuggestInput, call: Call) => Promise<SuggestOutput>
type Editor = Parameters<Parameters<Plugin.Context['model']['transform']>[0]>[0]
type Draft = NonNullable<ReturnType<Editor['get']>>
type HttpEvent = Extract<Parameters<Parameters<Plugin.Context['session']['hook']>[1]>[0], { request: Request }>
const unavailable = async (
  _request?: { readonly streamID?: string },
): Promise<{ text: string; error?: string }> => {
  throw { type: 'rpc.unavailable', message: 'No handler' }
}
async function harness(
  providerPackage = '@opencode/ai/providers/openai',
  options: Record<string, unknown> = {},
  exampleShards?: number,
) {
  vi.mocked(executeNodeWorker).mockResolvedValue(JSON.stringify(examples))
  let handlers:
    | {
        suggest: Handler
        refine: (input: RefineInput, call: Call) => Promise<SuggestOutput>
        warmExamples: (input: WarmExamplesInput, call: Call) => Promise<{ ready: boolean }>
        setPresence: (input: SetPresenceInput, call: Call) => Promise<{ ok: boolean }>
        prepare: () => Promise<unknown>
      }
    | undefined
  const model = Model.Info.default(Provider.ID.make('openai'), Model.ID.make('gpt-6-luna-fast')) as Draft
  model.body = { service_tier: 'priority' }
  model.variants = [{ id: Model.VariantID.make('low'), settings: { reasoningEffort: 'low' } }]
  const provider = { provider: { ...Provider.Info.empty(Provider.ID.make('openai')), package: providerPackage }, models: new Map() }
  const editor: Editor = {
    get: () => model, list: () => [model], remove: () => {},
    update: (_provider, _model, update) => update(model),
    default: { get: () => undefined, set: () => {} },
    provider: { get: () => provider, list: () => [provider] },
  }
  let transform: Parameters<Plugin.Context['model']['transform']>[0] = () => {}
  let httpHook: (event: HttpEvent) => Promise<void> | void = () => {}
  const requests: Request[] = []
  const formattingDispose = vi.fn(async () => {})
  const hookDispose = vi.fn(async () => {})
  const generate = vi.fn(async (_request: { prompt: string }) => ({ text: '{"continuation":"the tests"}' }))
  const get = vi.fn(async (): Promise<{revert?: { messageID: string }}> => ({}))
  const next = vi.fn(async (input: { sessionID: string; prompt: string }) => {
    const event = { sessionID: input.sessionID, kind: 'generate', request: new Request('https://example.com/v1/responses', {
      method: 'POST', body: JSON.stringify({ input: [{ role: 'user', content: input.prompt }] }),
    }) } as HttpEvent
    await httpHook(event)
    requests.push(event.request)
    return { text: '{"continuation":"review and commit the changes"}' }
  })
  const dispose = vi.fn()
  const providerText = vi.fn(unavailable)
  const providerTextWithSystem = vi.fn(unavailable)
  const providerTextWithCache = vi.fn(unavailable)
  const providerDeltaHandlers: Array<(event: { data: { streamID: string; delta: string } }) => void> = []
  const emittedDeltas: Array<{ streamID: string; text: string }> = []
  const emittedPresence: Array<{ sessionID: string; presence: string }> = []
  const rpcIDs: string[] = []
  const rpc = Object.assign((definition: { id: string }) => {
    rpcIDs.push(definition.id)
    return {
      text: providerText,
      textWithSystem: providerTextWithSystem,
      textWithCache: providerTextWithCache,
      events: {
        on: (_name: string, handler: (event: { data: { streamID: string; delta: string } }) => void) => {
          providerDeltaHandlers.push(handler)
          return () => {
            const index = providerDeltaHandlers.indexOf(handler)
            if (index >= 0) providerDeltaHandlers.splice(index, 1)
          }
        },
      },
    }
  }, { register: async (_definition: unknown, value: NonNullable<typeof handlers>) => {
    handlers = value
    return {
      dispose,
      events: {
        emit: async (name: string, data: Record<string, unknown>) => {
          if (name === 'delta') emittedDeltas.push(data as { streamID: string; text: string })
          if (name === 'presence')
            emittedPresence.push(data as { sessionID: string; presence: string })
        },
      },
    }
  } })
  const context = {
    options, generate: { text: generate },
    model: {
      transform: async (callback: typeof transform) => { transform = callback; return { dispose: formattingDispose } },
      list: async () => { transform(editor); return { data: [model] } },
    },
    session: { get, generate: next, hook: async (name: string, callback: typeof httpHook) => {
      expect(name).toBe('http.request'); httpHook = callback; return { dispose: hookDispose }
    } },
    rpc,
  } as unknown as Plugin.Context
  const stop = await registerAutocomplete(
    context,
    '/fixture',
    undefined,
    exampleShards === undefined ? undefined : { exampleShards },
  )
  if (!handlers) throw new Error('RPC was not registered')
  const emitProviderDelta = (streamID: string, delta: string) => {
    for (const handler of providerDeltaHandlers) handler({ data: { streamID, delta } })
  }
  return { ...handlers, generate, next, get, dispose, stop, model, requests, httpHook, providerText, providerTextWithSystem, providerTextWithCache, rpcIDs,
    emitProviderDelta, emittedDeltas, emittedPresence, replay: () => transform(editor), formattingDispose, hookDispose }
}
const input: SuggestInput = { sessionID: 'ses_current', situation: 'Tests pass', text: 'run ', mode: 'typing' }
const call = (signal = new AbortController().signal) => ({
  signal, error: (type: string, message: string, data: unknown) => ({ type, message, data }),
})

test('suggest retrieves history once and deduplicates concurrent warmExamples lookups', async () => {
  const h = await harness()
  const worker = Promise.withResolvers<string>()
  vi.mocked(executeNodeWorker).mockReturnValue(worker.promise)
  try {
    const warmed = h.warmExamples({ sessionID: input.sessionID, text: input.text, situation: input.situation }, call())
    const suggested = h.suggest(input, call())
    expect(executeNodeWorker).toHaveBeenCalledTimes(1)
    expect(executeNodeWorker).toHaveBeenCalledWith('/fixture', {
      kind: 'prompt-examples', args: { prefix: 'run', situation: input.situation }, context: { sessionID: 'ses_current' },
    }, expect.any(AbortSignal))
    worker.resolve(JSON.stringify(examples))
    expect(await warmed).toEqual({ ready: true })
    expect(await suggested).toEqual({ text: 'run the tests', refined: true })
    expect(h.generate).toHaveBeenCalledTimes(1)
    expect(h.generate.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      model: { providerID: 'openai', id: 'gpt-6-luna-fast', variant: autocompleteVariant },
      prompt: expect.stringContaining('#review then commit'),
    }))
  } finally { await h.stop() }
})

test('cached prefix examples inform the fast call without a second paid generation', async () => {
  const h = await harness()
  try {
    await h.refine(input, call())
    await h.suggest({ ...input, text: 'run    ' }, call())
    expect(await h.refine({ ...input, text: 'run    ' }, call())).toEqual({ text: '' })
    expect(executeNodeWorker).toHaveBeenCalledTimes(1)
    expect(h.generate).toHaveBeenCalledTimes(2)
    expect(h.generate.mock.calls[1]?.[0].prompt).toContain('#review then commit')
    await h.suggest({ ...input, text: 'run the ' }, call())
    expect(h.generate.mock.calls[2]?.[0].prompt).toContain('#review then commit')
    await h.refine({ ...input, text: 'run the ' }, call())
    expect(executeNodeWorker).toHaveBeenCalledTimes(2)
    const long = { ...input, text: 'x'.repeat(256) + 'first' }
    await h.refine(long, call())
    await h.refine({ ...long, text: 'x'.repeat(256) + 'second' }, call())
    expect(executeNodeWorker).toHaveBeenCalledTimes(3)
  } finally { await h.stop() }
})

test('turn-end uses the session model and empty drafts never retrieve style', async () => {
  const h = await harness()
  try {
    expect(await h.suggest({ ...input, text: '', mode: 'next' }, call())).toEqual({ text: 'review and commit the changes' })
    expect(await h.refine({ ...input, text: '', mode: 'next' }, call())).toEqual({ text: '' })
    expect(await h.refine({ ...input, text: '   ' }, call())).toEqual({ text: '' })
    expect(h.next).toHaveBeenCalledOnce()
    expect((await h.requests[0]?.json()).text.format).toEqual(autocompleteFormat)
    expect(h.generate).not.toHaveBeenCalled()
    expect(executeNodeWorker).not.toHaveBeenCalled()
  } finally { await h.stop() }
})

test('undo uses only the visible turn for idle generation instead of replaying hidden messages', async () => {
  const h = await harness()
  try {
    h.get.mockResolvedValueOnce({ revert: { messageID: 'm_10' } })
    h.generate.mockResolvedValueOnce({ text: '{"continuation":"push the relay to the fork"}' })
    const result = await h.suggest({ ...input, situation: 'The relay is local.', text: '', mode: 'next' }, call())
    expect(result.text).toBe('push the relay to the fork')
    expect(h.generate.mock.calls[0]?.[0].prompt).toContain('The relay is local.')
    expect(h.next).not.toHaveBeenCalled()
  } finally { await h.stop() }
})

test('a repeated prefix after a turn change gets the current situation examples', async () => {
  const h = await harness()
  try {
    vi.mocked(executeNodeWorker)
      .mockResolvedValueOnce(JSON.stringify([{ prompt: 'publish the old branch' }]))
      .mockResolvedValueOnce(JSON.stringify([{ prompt: 'update the docs' }]))
    await h.suggest({ ...input, situation: 'The old branch is ready to publish.' }, call())
    await h.suggest({ ...input, situation: 'The branch is live. Only the docs remain.' }, call())
    const prompt = h.generate.mock.calls[1]?.[0].prompt
    expect(prompt).toContain('update the docs')
    expect(prompt).not.toContain('publish the old branch')
  } finally { await h.stop() }
})

test('a fork cannot retrieve a later prompt from the source conversation', async () => {
  const h = await harness()
  try {
    const fork = { ...input, visibleOnly: true }
    await h.suggest(fork, call())
    await h.refine(fork, call())
    expect(executeNodeWorker).not.toHaveBeenCalled()
    expect(h.generate.mock.calls[0]?.[0].prompt).toContain(input.situation)
  } finally { await h.stop() }
})

test('schema variant preserves model defaults and existing variants across registry rebuilds', async () => {
  const h = await harness()
  h.replay()
  expect(h.model.body).toEqual({ service_tier: 'priority' })
  expect(h.model.variants).toEqual([
    { id: 'low', settings: { reasoningEffort: 'low' } },
    { id: autocompleteVariant, body: { text: { format: autocompleteFormat } } },
  ])
  await h.stop()
})

test('other provider protocols retain their configured model selection', async () => {
  const h = await harness('@opencode/ai/providers/anthropic')
  await h.suggest(input, call())
  expect(h.model.variants).toHaveLength(1)
  expect(h.generate.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ model: { providerID: 'openai', id: 'gpt-6-luna-fast' } }))
  await h.stop()
})

test('a configured variant carries into the schema variant', async () => {
  const h = await harness(undefined, { autocompleteModel: 'openai/gpt-6-luna-fast#low' })
  try {
    expect(h.model.variants[1]).toEqual({
      id: autocompleteVariant, settings: { reasoningEffort: 'low' }, body: { text: { format: autocompleteFormat } },
    })
    await h.suggest(input, call())
    expect(h.providerTextWithCache).toHaveBeenCalledWith(
      {
        model: { id: 'gpt-6-luna-fast', variant: 'low' },
        system: expect.any(String),
        cachedContext: expect.stringContaining('Tests pass'),
        prompt: expect.any(String),
      },
      expect.anything(),
    )
    expect(h.generate.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      model: { providerID: 'openai', id: 'gpt-6-luna-fast', variant: autocompleteVariant },
    }))
  } finally { await h.stop() }
})

test('a provider generation RPC replaces stateless generation and streams deltas to clients', async () => {
  const h = await harness('@opencode/ai/providers/anthropic', { autocompleteModel: 'claude/sonnet-5.5#low' })
  try {
    expect(h.rpcIDs).toEqual(['josxa.generate.claude'])
    h.providerTextWithCache.mockImplementationOnce(async (request?: { streamID?: string }) => {
      if (request?.streamID) {
        h.emitProviderDelta(request.streamID, '{"continuation":"the ')
        h.emitProviderDelta(request.streamID, 'tests"}')
      }
      return { text: '{"continuation":"the tests"}' }
    })
    expect(await h.suggest({ ...input, streamID: 'client_1' }, call())).toEqual({
      text: 'run the tests',
      refined: true,
    })
    expect(h.emittedDeltas).toEqual([
      { streamID: 'client_1', text: 'run the' },
      { streamID: 'client_1', text: 'run the tests' },
    ])
    expect(h.providerTextWithCache).toHaveBeenCalledWith(
      {
        model: { id: 'sonnet-5.5', variant: 'low' },
        system: expect.any(String),
        cachedContext: expect.stringContaining('Tests pass'),
        prompt: expect.stringContaining('run '),
        streamID: expect.any(String),
      },
      expect.anything(),
    )
    h.providerTextWithCache.mockResolvedValueOnce({ text: '', error: 'Claude 429: rate limited' })
    expect(await h.suggest(input, call())).toEqual({ type: 'generation', message: 'Claude 429: rate limited', data: null })
    expect(h.generate).not.toHaveBeenCalled()
  } finally { await h.stop() }
})

test('older provider RPC lacking textWithCache and textWithSystem falls back cleanly', async () => {
  const h = await harness('@opencode/ai/providers/anthropic', { autocompleteModel: 'claude/sonnet-5.5#none' })
  try {
    h.providerTextWithCache.mockRejectedValueOnce({
      type: 'rpc.method_not_found',
      message: 'Unknown RPC method: josxa.generate.claude.textWithCache',
    })
    h.providerTextWithSystem.mockRejectedValueOnce({
      type: 'rpc.method_not_found',
      message: 'Unknown RPC method: josxa.generate.claude.textWithSystem',
    })
    h.providerText.mockResolvedValue({ text: '{"continuation":"the tests"}' })
    expect(await h.suggest(input, call())).toEqual({ text: 'run the tests', refined: true })
    expect(h.providerTextWithCache).toHaveBeenCalledTimes(1)
    expect(h.providerTextWithSystem).toHaveBeenCalledTimes(1)
    expect(h.providerText).toHaveBeenCalledWith(
      {
        model: { id: 'sonnet-5.5', variant: 'none' },
        prompt: expect.stringContaining('Complete the human utterance'),
      },
      expect.anything(),
    )
    expect(await h.suggest(input, call())).toEqual({ text: 'run the tests', refined: true })
    expect(h.providerTextWithCache).toHaveBeenCalledTimes(1)
    expect(h.providerTextWithSystem).toHaveBeenCalledTimes(1)
    expect(h.providerText).toHaveBeenCalledTimes(2)
  } finally { await h.stop() }
})

test('setPresence broadcasts presence updates and replays them on prepare', async () => {
  const h = await harness()
  try {
    expect(await h.setPresence({ sessionID: 'ses_current', presence: 'visible' }, call())).toEqual({
      ok: true,
    })
    expect(h.emittedPresence).toEqual([{ sessionID: 'ses_current', presence: 'visible' }])
    await h.prepare()
    expect(h.emittedPresence).toEqual([
      { sessionID: 'ses_current', presence: 'visible' },
      { sessionID: 'ses_current', presence: 'visible' },
    ])
  } finally {
    await h.stop()
  }
})

test('empty-draft warmExamples caches situation matches so the first keystroke skips situation lookup', async () => {
  const h = await harness()
  try {
    const longSituation = 'All unit tests passed and biome check reported zero warnings.'
    vi.mocked(executeNodeWorker).mockReset()
    vi.mocked(executeNodeWorker)
      .mockResolvedValueOnce(JSON.stringify([{ prompt: 'situation-matched prompt' }]))
      .mockResolvedValueOnce(JSON.stringify([{ prompt: 'prefix-matched prompt' }, { prompt: 'second' }, { prompt: 'third' }]))
    expect(
      await h.warmExamples({ sessionID: 'ses_current', text: '', situation: longSituation }, call()),
    ).toEqual({ ready: true })
    expect(executeNodeWorker).toHaveBeenNthCalledWith(
      1,
      '/fixture',
      {
        kind: 'prompt-examples',
        args: { prefix: '', situation: longSituation },
        context: { sessionID: 'ses_current' },
      },
      expect.any(AbortSignal),
    )
    await h.suggest({ ...input, situation: longSituation }, call())
    expect(executeNodeWorker).toHaveBeenNthCalledWith(
      2,
      '/fixture',
      { kind: 'prompt-examples', args: { prefix: 'run' }, context: { sessionID: 'ses_current' } },
      expect.any(AbortSignal),
    )
    expect(h.generate.mock.calls[0]?.[0].prompt).toContain('prefix-matched prompt')
    expect(h.generate.mock.calls[0]?.[0].prompt).toContain('situation-matched prompt')
  } finally {
    await h.stop()
  }
})

test('generation failures reach the client as typed errors with the provider message', async () => {
  const h = await harness()
  try {
    h.generate.mockResolvedValueOnce({ text: ' do you mean the part where the RPC returned an empty suggestion?"}' })
    expect(await h.suggest(input, call())).toEqual({ type: 'generation', message: 'Autocomplete model returned invalid JSON.', data: null })
    h.generate.mockRejectedValueOnce(new Error('Generation credentials are unavailable'))
    expect(await h.refine({ ...input, cachedSuggestion: true }, call())).toEqual({ type: 'generation', message: 'Generation credentials are unavailable', data: null })
    h.next.mockRejectedValueOnce(new Error('subscription_sharing_usage_limit_exceeded'))
    expect(await h.suggest({ ...input, text: '', mode: 'next' }, call())).toEqual({ type: 'generation', message: 'subscription_sharing_usage_limit_exceeded', data: null })
  } finally { await h.stop() }
})

test('fenced JSON output still yields a continuation', async () => {
  const h = await harness()
  try {
    h.generate.mockResolvedValueOnce({ text: '```json\n{"continuation":"the tests"}\n```' })
    expect(await h.suggest(input, call())).toEqual({ text: 'run the tests', refined: true })
  } finally { await h.stop() }
})

test('an aborted refinement does not start paid generation after retrieval', async () => {
  const h = await harness()
  const controller = new AbortController()
  controller.abort()
  try {
    await expect(h.refine(input, call(controller.signal))).rejects.toThrow()
    await expect(h.suggest(input, call(controller.signal))).rejects.toThrow()
    expect(h.generate).not.toHaveBeenCalled()
  } finally { await h.stop() }
})

test('empty or failed retrieval still yields a completion with a history notice', async () => {
  const h = await harness()
  try {
    vi.mocked(executeNodeWorker).mockRejectedValueOnce(new Error('history offline'))
    expect(await h.refine(input, call())).toEqual({ text: '', notice: 'Recall history: history offline' })
    vi.mocked(executeNodeWorker).mockRejectedValueOnce(new Error('history offline'))
    expect(await h.suggest(input, call())).toEqual({
      text: 'run the tests',
      refined: true,
      notice: 'Recall history: history offline',
    })
    vi.mocked(executeNodeWorker).mockResolvedValueOnce('[]')
    expect(await h.refine(input, call())).toEqual({ text: '' })
    expect(await h.refine(input, call())).toEqual({ text: '' })
    expect(h.generate).toHaveBeenCalledOnce()
    expect(executeNodeWorker).toHaveBeenCalledTimes(3)
  } finally { await h.stop() }
})

test('extractPartialContinuation decodes streaming JSON safely and ignores NONE prefixes', () => {
  expect(extractPartialContinuation('{"cont')).toBeUndefined()
  expect(extractPartialContinuation('{"continuation":"N')).toBeUndefined()
  expect(extractPartialContinuation('{"continuation":"NO')).toBeUndefined()
  expect(extractPartialContinuation('{"continuation":"NONE"}')).toBeUndefined()
  expect(extractPartialContinuation('{"continuation":"the tests\\')).toBe('the tests')
  expect(extractPartialContinuation('{"continuation":"line1\\nline2\\u0021')).toBe('line1\nline2!')
  expect(normalizePartialSuggestion(' the tests¦ and push', input)).toEqual({
    text: 'run the tests and push',
    forks: [13],
  })
})

test('parseForks strips markers without double spaces, shifts markers before punctuation, and exposes fork offsets', () => {
  expect(parseForks(' the tests ¦ and if they pass¦, commit¦ ')).toEqual({
    text: ' the tests and if they pass, commit',
    forks: [10, 27],
  })
  expect(parseForks(' in the handler,¦ what next.¦ Add tests.')).toEqual({
    text: ' in the handler, what next. Add tests.',
    forks: [15, 26],
  })
  expect(parseForks('¦leading and trailing¦')).toEqual({
    text: 'leading and trailing',
    forks: [],
  })
  const out = normalizeSuggestions(
    '{"continuation":" the tests¦ and if they pass¦, commit and push."}',
    input,
  )
  expect(out.text).toBe('run the tests and if they pass, commit and push.')
  expect(out.forks).toEqual([13, 30])
})

test('endsWithSentenceTerminator detects finished sentences while ignoring ellipses, paths, versions, abbreviations, and URLs', () => {
  expect(endsWithSentenceTerminator('fill that in, no details. ')).toBe(true)
  expect(endsWithSentenceTerminator('fill that in, no details.')).toBe(true)
  expect(endsWithSentenceTerminator('check the logs! ')).toBe(true)
  expect(endsWithSentenceTerminator('did it pass?')).toBe(true)
  expect(endsWithSentenceTerminator('I tuned ...')).toBe(false)
  expect(endsWithSentenceTerminator('I tuned ... ')).toBe(false)
  expect(endsWithSentenceTerminator('open src/autocomplete.')).toBe(false)
  expect(endsWithSentenceTerminator('package.')).toBe(false)
  expect(endsWithSentenceTerminator('bump to 2.4.')).toBe(false)
  expect(endsWithSentenceTerminator('for example e.g. ')).toBe(false)
  expect(endsWithSentenceTerminator('open https://example.com?')).toBe(false)
  expect(
    typingUserPrompt({ ...input, text: 'fill that in, no details. ' }, examples),
  ).toContain('start a brand-new, standalone, capitalized sentence')
  const gapInput = { ...input, text: 'fill that in, no details.' }
  expect(normalizeSuggestions('{"continuation":"Keep it short¦ and casual."}', gapInput)).toEqual({
    text: 'fill that in, no details. Keep it short and casual.',
    forks: [39],
  })
  expect(normalizePartialSuggestion('Keep it short¦ and casual', gapInput)).toEqual({
    text: 'fill that in, no details. Keep it short and casual',
    forks: [39],
  })
})

test('sharded autocomplete fans out candidate scans in parallel and reuses cached situation embeddings', async () => {
  const calls: Array<{ phase?: string; shard?: { index: number; count: number }; reuse?: boolean }> = []
  const h = await harness('@opencode/ai/providers/openai', {}, 3)
  vi.mocked(executeNodeWorker).mockImplementation(async (_dir, request) => {
    if (request.kind !== 'prompt-examples') return '[]'
    const args = request.args
    calls.push({
      ...(args.phase ? { phase: args.phase } : {}),
      ...(args.shard ? { shard: args.shard } : {}),
      reuse: args.reuseSituation !== undefined,
    })
    if (args.phase === 'embed') {
      return JSON.stringify({
        model: 'all-minilm',
        userQueries: args.prefix ? [args.prefix] : [],
        userVectors: args.prefix ? [[1, 0]] : [],
        situationQueries: args.reuseSituation?.queries ?? ['The skill edits are done.'],
        situationVectors: args.reuseSituation?.vectors ?? [[0, 1]],
      })
    }
    const index = args.shard?.index ?? 0
    return JSON.stringify([
      {
        key: `v2:ses_${index}:msg_${index}`,
        sessionId: `v2:ses_${index}`,
        directory: '/project',
        time: 1000 + index,
        prompt: `push shard ${index}`,
        assistant: 'Edits are ready.',
        uSem: 0.7 + index * 0.05,
        aSem: 0.6,
        uLex: 0,
        aLex: 0,
      },
    ])
  })
  try {
    const sit = 'The skill edits are done and ready to commit.'
    await h.warmExamples({ sessionID: 'ses_live', text: '', situation: sit, directory: '/project' }, call())
    await h.suggest(
      { sessionID: 'ses_live', mode: 'typing', text: 'if you make changes,', situation: sit, directory: '/project' },
      call(),
    )
    const embeds = calls.filter((c) => c.phase === 'embed')
    const shards = calls.filter((c) => c.phase === 'candidates')
    expect(embeds).toEqual([
      { phase: 'embed', reuse: false },
      { phase: 'embed', reuse: true },
    ])
    expect(shards).toHaveLength(7)
    const sent = h.generate.mock.calls[0]?.[0]?.prompt ?? ''
    expect(sent).toContain('"priorExchanges"')
    expect(sent).toContain('"priorAssistant":"Edits are ready."')
    expect(sent).toContain('"humanPrompt":"push shard 2"')
  } finally {
    await h.stop()
  }
})

test('readRepoAgentsMd handles worktree .git files, excludes symlinked global config, preserves nested rules over large roots, and refreshes after TTL', async () => {
  clearRepoAgentsCache()
  vi.useFakeTimers()
  const root = mkdtempSync(join(tmpdir(), 'recall-repo-agents-'))
  try {
    const globalConfig = join(root, 'global-opencode')
    const outer = join(root, 'outer')
    const worktree = join(outer, 'my-worktree')
    const nested = join(worktree, 'packages', 'sub')
    const symlinkRepo = join(root, 'symlink-repo')
    mkdirSync(globalConfig, { recursive: true })
    mkdirSync(nested, { recursive: true })
    mkdirSync(join(symlinkRepo, '.git'), { recursive: true })
    writeFileSync(join(globalConfig, 'AGENTS.md'), 'GLOBAL SECRET RULE')
    writeFileSync(join(outer, 'AGENTS.md'), 'OUTER SHOULD NOT BE READ')
    writeFileSync(join(worktree, '.git'), 'gitdir: ../bare/worktrees/my-worktree\n')
    writeFileSync(join(worktree, 'AGENTS.md'), `ROOT_HEADER ${'x'.repeat(13_000)}`)
    writeFileSync(join(nested, 'AGENTS.md'), 'Subpackage rule.')
    symlinkSync(join(globalConfig, 'AGENTS.md'), join(symlinkRepo, 'AGENTS.md'))
    vi.stubEnv('OPENCODE_CONFIG_DIR', globalConfig)

    const loaded = readRepoAgentsMd(nested)
    expect(loaded).toBeDefined()
    expect(loaded).toContain('ROOT_HEADER')
    expect(loaded).toContain('Subpackage rule.')
    expect(loaded?.indexOf('ROOT_HEADER')).toBeLessThan(loaded?.indexOf('Subpackage rule.') ?? -1)
    expect(loaded).not.toContain('OUTER SHOULD NOT BE READ')
    expect(readRepoAgentsMd(outer)).toBeUndefined()
    expect(readRepoAgentsMd(globalConfig)).toBeUndefined()
    expect(readRepoAgentsMd(symlinkRepo)).toBeUndefined()

    const h = await harness('@opencode/ai/providers/anthropic', { autocompleteModel: 'claude/sonnet-5.5#none' })
    try {
      h.providerTextWithCache.mockResolvedValueOnce({ text: '{"continuation":"ai:check"}' })
      await h.suggest({ ...input, directory: nested }, call())
      expect(h.providerTextWithCache).toHaveBeenCalledWith(
        expect.objectContaining({ system: expect.stringContaining('Subpackage rule.') }),
        expect.anything(),
      )
    } finally {
      await h.stop()
    }

    writeFileSync(join(nested, 'AGENTS.md'), 'Updated subpackage rule.')
    expect(readRepoAgentsMd(nested)).toContain('Subpackage rule.')
    vi.advanceTimersByTime(31_000)
    expect(readRepoAgentsMd(nested)).toContain('Updated subpackage rule.')
  } finally {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    clearRepoAgentsCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('superseded drafts cancel retrieval; disposal bounds and cancels remaining workers', async () => {
  const h = await harness()
  const signals: AbortSignal[] = []
  vi.mocked(executeNodeWorker).mockImplementation((_directory, _request, signal) => {
    if (!signal) throw new Error('Worker cancellation signal is required')
    signals.push(signal)
    return new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  })
  const controller = new AbortController()
  const superseded = h.refine(input, call(controller.signal))
  controller.abort()
  await expect(superseded).rejects.toThrow()
  const results = Promise.allSettled(Array.from({ length: 9 }, (_, index) => h.refine({ ...input, sessionID: `ses_${index}` }, call())))
  expect(signals[1]?.aborted).toBe(true)
  await h.stop()
  expect(signals.every(signal => signal.aborted)).toBe(true)
  expect((await results).every(result => result.status === 'rejected')).toBe(true)
  expect(h.dispose).toHaveBeenCalledOnce()
  expect(h.formattingDispose).toHaveBeenCalledOnce()
  expect(h.hookDispose).toHaveBeenCalledOnce()
})

test('warming invalidates early matches so later refinements see updated history', async () => {
  const h = await harness()
  const warm = Promise.withResolvers<string>()
  let queries = 0
  vi.mocked(executeNodeWorker).mockImplementation(async (_directory, request) => {
    if (request.kind === 'prompt-examples' && request.args.sync) return warm.promise
    return ++queries === 1 ? '[]' : JSON.stringify(examples)
  })
  try {
    await h.prepare()
    await h.refine(input, call())
    warm.resolve('[]')
    await new Promise<void>(resolve => setImmediate(resolve))
    await h.refine(input, call())
    expect(queries).toBe(2)
    expect(h.generate.mock.calls[0]?.[0].prompt).toContain('#review then commit')
  } finally { await h.stop() }
})

test('a carried suggestion can use cached examples without assuming a new fast call already used them', async () => {
  const h = await harness()
  try {
    await h.refine(input, call())
    expect(await h.refine({ ...input, cachedSuggestion: true }, call())).toEqual({ text: 'run the tests', refined: true })
    expect(executeNodeWorker).toHaveBeenCalledOnce()
    expect(h.generate).toHaveBeenCalledTimes(2)
  } finally { await h.stop() }
})

test('typing and next prompts enforce human voice, DRY forward motion, fenced drafts, and compact uncached tails', () => {
  const system = typingSystemPrompt()
  expect(system).toContain('HUMAN’s perspective')
  expect(system).toContain('Be DRY and move forward')
  expect(system).toContain('bold concrete next steps')
  expect(system).not.toContain('Honor the human’s limits')

  const midSentence = typingDraftPrompt(input, [])
  expect(midSentence).toContain('<user_draft>\nrun \n</user_draft>')
  expect(midSentence).not.toContain('priorExchanges')
  expect(midSentence).not.toContain('Identify the reason the assistant gave')

  const withExamples = typingDraftPrompt(input, examples)
  expect(withExamples).toContain('"priorExchanges"')

  const finishedSentence = typingDraftPrompt({ ...input, text: 'Ship it. ' }, [])
  expect(finishedSentence).toContain('start a brand-new, standalone, capitalized sentence in the HUMAN’s voice')

  const next = suggestionPrompt({ ...input, text: '', mode: 'next' }, [])
  expect(next).toContain('HUMAN’s perspective')
  expect(next).toContain('Be DRY and move forward')
  expect(next).not.toContain('"priorExchanges"')
})
