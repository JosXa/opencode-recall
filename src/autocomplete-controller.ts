import type { KeyEvent } from '@opentui/core'
import { inListItem } from './autocomplete-list.js'
import {
  type AutocompletePresence,
  autocompleteErrorMessage,
  type RefineInput,
  type SuggestInput,
  type SuggestOutput,
  type WarmExamplesInput,
} from './autocomplete-rpc.js'
import { promptPrefix } from './prompt-example.js'

export function hasTextAfterOnLine(afterCursor = ''): boolean {
  const lineEnd = afterCursor.indexOf('\n')
  const restOfLine = lineEnd < 0 ? afterCursor : afterCursor.slice(0, lineEnd)
  return restOfLine.trim().length > 0
}

export function acceptKey(
  event: Pick<KeyEvent, 'name' | 'shift' | 'ctrl' | 'meta'> &
    Partial<Pick<KeyEvent, 'option' | 'super' | 'hyper'>>,
  midLine = false,
): 'word' | 'all' | undefined {
  if (event.shift || event.super || event.hyper) return
  const alt = event.meta || event.option === true
  const name = event.name.toLowerCase()
  if (name === 'y') {
    if (event.ctrl && !alt) return 'all'
    if (alt && !event.ctrl) return 'word'
    return
  }
  if (midLine || name !== 'right') return
  return event.ctrl || alt ? 'word' : 'all'
}

export interface PromptSnapshot extends SuggestInput {
  readonly scope: string
  readonly eligible: boolean
  readonly presence?: AutocompletePresence
  readonly idle?: boolean
}

type Request = (input: SuggestInput, signal: AbortSignal) => Promise<SuggestOutput>
type Refinement = (input: RefineInput, signal: AbortSignal) => Promise<SuggestOutput>
type WarmExamples = (input: WarmExamplesInput, signal: AbortSignal) => Promise<unknown>
type CachedOutput = SuggestOutput & { readonly separator: boolean }

export interface AutocompleteControllerOptions {
  readonly stream?: boolean
  readonly warmExamples?: WarmExamples
  readonly warmThrottleMs?: number
  readonly now?: () => number
}

const DEFAULT_WARM_THROTTLE_MS = 600
const WARM_MIN_CHARS = 3

type Candidate = {
  scope: string
  visibleOnly: boolean
  situation: string
  previousUser: string
  afterCursor: string
  mode: SuggestInput['mode']
  text: string
  ends: readonly number[]
  forks: readonly number[]
  separator: boolean
  refined: boolean
}

const trailingSpaces = / +$/u
const leadingSpaces = /^ +/u
const leadingClausePunct = /^[,;.!?]+\s*/u
const trailingClausePunct = /[,;.!?]+$/u
const wordBoundary = /\s/u
const wordChunk = /^\s*\S+(?:\s+$)?/u
const startsWithWord = /^[\p{Script=Latin}\d]/u
const endsWithWord = /[\p{Script=Latin}\d]$/u
const clauseBreak = /[,;](?=\s+\S)/u
const finalPunctuation = /^[,;.!?]+\s*$/u
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })

function separatingSpace(text: string, prefix: string): boolean {
  return text.charAt(prefix.replace(trailingSpaces, '').length) === ' '
}

function trimTrailingPunctEnd(text: string, minEnd: number, end: number): number {
  const punct = trailingClausePunct.exec(text.slice(minEnd, end))
  return punct && end - punct[0].length > minEnd ? end - punct[0].length : end
}

function sameSnapshot(previous: PromptSnapshot | undefined, state: PromptSnapshot): boolean {
  return (
    sameContext(previous, state) &&
    samePresence(previous, state) &&
    previous?.text === state.text &&
    previous.mode === state.mode
  )
}

function samePresence(previous: PromptSnapshot | undefined, state: PromptSnapshot): boolean {
  return (
    (previous?.presence ?? 'unknown') === (state.presence ?? 'unknown') &&
    previous?.idle === state.idle
  )
}

function sameContext(previous: PromptSnapshot | undefined, state: PromptSnapshot): boolean {
  return (
    previous?.scope === state.scope &&
    previous.sessionID === state.sessionID &&
    previous.visibleOnly === state.visibleOnly &&
    previous.situation === state.situation &&
    previous.previousUser === state.previousUser &&
    previous.afterCursor === state.afterCursor &&
    previous.eligible === state.eligible
  )
}

function rebaseText(
  text: string,
  from: string,
  to: string,
  separator = separatingSpace(text, from),
): string {
  if (text.length === 0 || from === to || !text.startsWith(from)) return text
  const suffix = text.slice(from.length).replace(leadingSpaces, '')
  // Keep the generated word boundary when the last typed space is deleted.
  const gap = to.length > 0 && !to.endsWith(' ') && separator && suffix.length > 0 ? ' ' : ''
  return to + gap + suffix
}

function rebaseCandidate(candidate: Candidate, from: string, to: string): Candidate {
  const text = rebaseText(candidate.text, from, to, candidate.separator)
  const delta = text.length - candidate.text.length
  return {
    ...candidate,
    text,
    ends: candidate.ends.map((end) => (end > from.length ? end + delta : end)),
    forks: candidate.forks.map((fork) => (fork > from.length ? fork + delta : fork)),
  }
}

const cacheKey = (state: PromptSnapshot) =>
  `${state.scope}\0${!!state.visibleOnly}\0${state.situation}\0${state.previousUser ?? ''}\0${state.mode}\0${state.text}\0${state.afterCursor ?? ''}`

function requestInput(state: PromptSnapshot): SuggestInput {
  return {
    sessionID: state.sessionID,
    ...(state.visibleOnly ? { visibleOnly: true } : {}),
    situation: state.situation,
    previousUser: state.previousUser ?? '',
    ...(state.recentUsers && state.recentUsers.length > 0
      ? { recentUsers: state.recentUsers }
      : {}),
    ...(state.directory ? { directory: state.directory } : {}),
    text: state.text,
    ...(state.afterCursor ? { afterCursor: state.afterCursor } : {}),
    mode: state.mode,
  }
}

function makeCandidate(
  state: PromptSnapshot,
  result: SuggestOutput,
  separator = separatingSpace(result.text, state.text),
): Candidate {
  const chunks = [result.text, ...(result.continuations ?? [])]
  return {
    scope: state.scope,
    visibleOnly: !!state.visibleOnly,
    situation: state.situation,
    previousUser: state.previousUser ?? '',
    afterCursor: state.afterCursor ?? '',
    mode: state.mode,
    text: chunks.join(''),
    ends: chunks.map((_chunk, index) => chunks.slice(0, index + 1).join('').length),
    forks: result.forks ?? [],
    separator,
    refined: result.refined === true,
  }
}

/** Owns request cancellation and render-only state; the editor is never passed in. */
export class AutocompleteController {
  readonly #request: Request
  readonly #refine: Refinement | undefined
  readonly #changed: () => void
  readonly #debounce: number
  readonly #streamEnabled: boolean
  readonly #warmExamples: WarmExamples | undefined
  readonly #warmThrottleMs: number
  readonly #now: () => number
  #snapshot: PromptSnapshot | undefined
  #navigating = false
  #beforeWord = false
  #pending: AbortController | undefined
  #pendingStreamID: string | undefined
  #pendingState: PromptSnapshot | undefined
  #warmController: AbortController | undefined
  #lastWarmedSession: string | undefined
  #lastWarmedPrefix: string | undefined
  #lastWarmedSituationKey: string | undefined
  #lastWarmedAt = 0
  #refinement: AbortController | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #candidate: Candidate | undefined
  #prefetch: { controller: AbortController; text: string } | undefined
  readonly #cache = new Map<string, CachedOutput>()
  #loading = false
  #error: string | undefined

  public constructor(
    request: Request,
    changed: () => void,
    debounce = 150,
    refine?: Refinement,
    options?: AutocompleteControllerOptions,
  ) {
    this.#request = request
    this.#refine = refine
    this.#changed = changed
    this.#debounce = debounce
    this.#streamEnabled = options?.stream === true
    this.#warmExamples = options?.warmExamples
    this.#warmThrottleMs = options?.warmThrottleMs ?? DEFAULT_WARM_THROTTLE_MS
    this.#now = options?.now ?? Date.now
  }

  public get loading(): boolean {
    return this.#loading
  }
  public get generating(): boolean {
    return this.#loading || !!this.#prefetch || !!this.#refinement
  }
  public get error(): string | undefined {
    return this.#error
  }
  public get suffix(): string {
    const state = this.#snapshot
    const candidate = this.#candidate
    return state?.eligible && candidate && this.#compatible(state)
      ? candidate.text.slice(
          state.text.length,
          candidate.ends.find((end) => end > state.text.length) ?? state.text.length,
        )
      : ''
  }

  public get preview(): string {
    if (this.#snapshot?.afterCursor?.trim()) return this.suffix
    return this.#continuation(3)
  }

  public get midLine(): boolean {
    return hasTextAfterOnLine(this.#snapshot?.afterCursor)
  }

  public get sentence(): string {
    return this.#continuation(1)
  }

  public get word(): string {
    const preview = this.preview
    return this.#withSeparator(preview, preview.match(wordChunk)?.[0].length ?? preview.length)
  }

  #withSeparator(text: string, end: number): string {
    const after = this.#snapshot?.afterCursor ?? ''
    const keepSpace = startsWithWord.test(after) && text[end] === ' '
    return text.slice(0, keepSpace ? end + 1 : end)
  }

  public get fragment(): string {
    const state = this.#snapshot
    const candidate = this.#candidate
    if (!(state?.eligible && candidate && this.#compatible(state))) return ''
    if (inListItem(candidate.text)) return state.afterCursor?.trim() ? this.suffix : this.sentence
    const start = state.text.length
    const remaining = candidate.text.slice(start)
    if (!remaining) return ''
    const lead = leadingClausePunct.exec(remaining)?.[0].length ?? 0
    const bodyStart = start + lead
    const rawSentenceEnd = state.afterCursor?.trim()
      ? candidate.text.length
      : this.#sentenceEndAfter(candidate.text, bodyStart)
    const sentenceEnd =
      rawSentenceEnd < candidate.text.length
        ? trimTrailingPunctEnd(candidate.text, bodyStart, rawSentenceEnd)
        : rawSentenceEnd
    const nextFork = candidate.forks.find(
      (fork) =>
        fork > bodyStart &&
        fork < sentenceEnd &&
        !finalPunctuation.test(candidate.text.slice(fork, sentenceEnd)),
    )
    const clause = clauseBreak.exec(candidate.text.slice(bodyStart, sentenceEnd))
    const end = Math.min(nextFork ?? sentenceEnd, clause ? bodyStart + clause.index : sentenceEnd)
    return this.#withSeparator(remaining, end - start)
  }

  #sentenceEndAfter(text: string, from: number): number {
    for (const part of sentences.segment(text)) {
      const end = part.index + part.segment.trimEnd().length
      if (end <= from || (end !== text.length && !wordBoundary.test(text.charAt(end)))) continue
      if (end < text.length && text[end] !== '\n' && inListItem(text, end)) continue
      return end
    }
    return text.length
  }

  #continuation(limit: number): string {
    const state = this.#snapshot
    const candidate = this.#candidate
    if (!(state?.eligible && candidate && this.#compatible(state))) return ''
    const text = candidate.text
    let count = 0
    for (const part of sentences.segment(text)) {
      const end = part.index + part.segment.trimEnd().length
      // Do not split URL query strings or identifiers at punctuation inside a token.
      if (end <= state.text.length || (end !== text.length && !wordBoundary.test(text.charAt(end))))
        continue
      if (end < text.length && text[end] !== '\n' && inListItem(text, end)) continue
      if (++count === limit) return text.slice(state.text.length, end)
    }
    return text.slice(state.text.length)
  }

  #warmForState(state: PromptSnapshot): void {
    if (state.mode === 'next') this.#maybeWarmIdle(state)
    else this.#maybeWarm(state)
  }

  #trackCursor(state: PromptSnapshot): void {
    const previous = this.#snapshot
    if (previous?.scope === state.scope && previous.afterCursor === state.afterCursor) {
      if (previous.text !== state.text) this.#navigating = false
      return
    }
    if (previous?.afterCursor?.trim() && this.#candidate && this.suffix) {
      const { text, forks, refined } = this.#candidate
      this.#remember(previous, { text, forks, refined })
    }
    const after = state.afterCursor ?? ''
    this.#beforeWord = startsWithWord.test(after) && !endsWithWord.test(state.text)
    this.#navigating =
      !!after.trim() &&
      previous?.scope === state.scope &&
      previous.text + (previous.afterCursor ?? '') === state.text + after
  }

  #restoreInsertion(state: PromptSnapshot): void {
    if (!state.eligible) return
    const cached = this.#cache.get(cacheKey(state))
    if (!cached?.text) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#navigating = false
      this.#candidate = makeCandidate(state, cached, cached.separator)
      this.#changed()
    }, this.#debounce)
  }

  public update(state: PromptSnapshot): void {
    const previous = this.#snapshot
    if (sameSnapshot(previous, state)) return
    if (this.#carrySpaces(previous, state)) {
      this.#maybeWarm(state)
      return
    }
    this.#trackCursor(state)
    this.#cancel()
    this.#snapshot = state
    // accepted() updates the snapshot itself; other text changes are manual edits.
    if (previous?.text !== state.text || !(state.eligible && this.#compatible(state)))
      this.#cancelPrefetch()
    this.#error = undefined
    if (this.#navigating) {
      this.#candidate = undefined
      this.#restoreInsertion(state)
      this.#changed()
      return
    }
    if (!state.eligible) {
      this.#maybeWarmIdle(state)
      this.#changed()
      return
    }
    this.#warmForState(state)
    this.#suggest(state, previous)
  }

  #suggest(state: PromptSnapshot, previous: PromptSnapshot | undefined): void {
    if (this.suffix || this.#prefetch?.text === state.text) {
      if (
        this.#candidate &&
        previous?.text.replace(trailingSpaces, '') !== state.text.replace(trailingSpaces, '')
      )
        this.#candidate.separator = separatingSpace(this.#candidate.text, state.text)
      // Continuing to type along a ghost must still refine the newly written draft.
      this.#resumeRefinement(
        state,
        this.#candidate?.refined === true,
        previous?.text !== state.text,
      )
      this.#changed()
      return
    }
    const key = cacheKey(state)
    const cached = this.#cache.get(key)
    if (cached) {
      this.#candidate = makeCandidate(state, cached, cached.separator)
      this.#resumeRefinement(state, cached.refined === true)
      this.#changed()
      if (!this.#timer) this.#prefetchMore()
      return
    }
    this.#candidate = undefined
    this.#schedule(state)
    this.#changed()
  }

  public stream(streamID: string, text: string, forks?: readonly number[]): void {
    if (
      !(text && this.#pending) ||
      this.#pending.signal.aborted ||
      this.#pendingStreamID !== streamID ||
      !this.#pendingState ||
      !this.#snapshot
    )
      return
    const current = this.#snapshot
    const candidate = rebaseCandidate(
      makeCandidate(this.#pendingState, { text, ...(forks ? { forks } : {}), refined: true }),
      this.#pendingState.text,
      current.text,
    )
    if (!candidate.text.startsWith(current.text) || candidate.text.length <= current.text.length)
      return
    this.#candidate = { ...candidate, mode: current.mode }
    this.#changed()
  }

  #maybeWarmIdle(state: PromptSnapshot): void {
    if (state.visibleOnly) return
    if (
      !this.#warmExamples ||
      state.mode !== 'next' ||
      !state.sessionID ||
      state.idle === false ||
      state.presence === 'background'
    )
      return
    const tail = state.situation.trim().slice(-256)
    if (tail.length < 24) return
    const key = `${state.sessionID}\0${tail}`
    if (key === this.#lastWarmedSituationKey) return
    this.#lastWarmedSituationKey = key
    this.#warmController?.abort()
    const controller = new AbortController()
    this.#warmController = controller
    void this.#warmExamples(
      {
        sessionID: state.sessionID,
        text: '',
        ...(state.directory ? { directory: state.directory } : {}),
        situation: state.situation,
      },
      controller.signal,
    ).catch(() => undefined)
  }

  #maybeWarm(state: PromptSnapshot): void {
    if (state.visibleOnly || state.afterCursor?.trim()) return
    if (!this.#warmExamples || state.mode !== 'typing' || !state.eligible || !state.sessionID)
      return
    const prefix = promptPrefix(state.text)
    if (prefix.length < WARM_MIN_CHARS || prefix === this.#lastWarmedPrefix) return
    const now = this.#now()
    const newSession = this.#lastWarmedSession !== state.sessionID
    const firstWordReady =
      this.#lastWarmedPrefix === undefined || !prefix.startsWith(this.#lastWarmedPrefix)
    const boundary = state.text.endsWith(' ') && now - this.#lastWarmedAt >= this.#warmThrottleMs
    if (!(newSession || firstWordReady || boundary)) return
    this.#warmController?.abort()
    const controller = new AbortController()
    this.#warmController = controller
    this.#lastWarmedSession = state.sessionID
    this.#lastWarmedPrefix = prefix
    this.#lastWarmedAt = now
    void this.#warmExamples(
      {
        sessionID: state.sessionID,
        text: state.text,
        ...(state.directory ? { directory: state.directory } : {}),
        ...(state.situation ? { situation: state.situation } : {}),
      },
      controller.signal,
    ).catch(() => undefined)
  }

  #resumeRefinement(state: PromptSnapshot, refined: boolean, textChanged = false): void {
    if (state.mode === 'typing' && this.#refine && (!refined || textChanged))
      this.#schedule(state, true)
  }

  #schedule(state: PromptSnapshot, cachedSuggestion = false): void {
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined
        if (!cachedSuggestion) {
          const pending = new AbortController()
          const streamID =
            this.#streamEnabled && state.mode === 'typing' && !state.afterCursor?.trim()
              ? crypto.randomUUID()
              : undefined
          this.#pending = pending
          this.#pendingStreamID = streamID
          this.#pendingState = state
          this.#loading = true
          this.#changed()
          const payload =
            streamID === undefined ? requestInput(state) : { ...requestInput(state), streamID }
          void this.#request(payload, pending.signal)
            .then((result) => {
              if (pending.signal.aborted || this.#pending !== pending) return
              this.#showResult(state, result)
            })
            .catch((error: unknown) => {
              if (!pending.signal.aborted) this.#error = autocompleteErrorMessage(error)
            })
            .finally(() => {
              if (this.#pending !== pending) return
              this.#pending = undefined
              this.#pendingStreamID = undefined
              this.#pendingState = undefined
              this.#loading = false
              this.#changed()
              if (!this.#refinement) this.#prefetchMore()
            })
        }
        if (state.mode === 'typing' && this.#refine) {
          const refinement = new AbortController()
          this.#refinement = refinement
          void this.#refine({ ...requestInput(state), cachedSuggestion }, refinement.signal)
            .then((result) => {
              if (refinement.signal.aborted || this.#refinement !== refinement) return
              if (result.notice) this.#error = result.notice
              if (!result.text) return
              // Replace only unaccepted suggestions; acceptance cancels refinement.
              this.#cancelPrefetch()
              this.#pending?.abort()
              this.#pending = undefined
              this.#loading = false
              this.#showResult(state, result)
            })
            .catch((error: unknown) => {
              if (!refinement.signal.aborted) this.#error = autocompleteErrorMessage(error)
            })
            .finally(() => {
              if (this.#refinement !== refinement) return
              this.#refinement = undefined
              this.#changed()
              this.#prefetchMore()
            })
        }
        this.#changed()
      },
      state.mode === 'next' ? 0 : this.#debounce,
    )
  }

  /** Explicit word acceptance carries the remaining next action into typing. */
  public accepted(text: string): void {
    if (!(this.#snapshot && this.#candidate)) return
    this.#cancel()
    this.#snapshot = { ...this.#snapshot, text, mode: 'typing' }
    this.#candidate = {
      ...this.#candidate,
      mode: 'typing',
      separator: separatingSpace(this.#candidate.text, text),
    }
    this.#prefetchMore()
    this.#changed()
  }

  public dismiss(): void {
    this.#cancel()
    this.#cancelPrefetch()
    this.#candidate = undefined
    if (this.#snapshot) this.#remember(this.#snapshot, { text: '' })
    this.#changed()
  }

  public dispose(): void {
    this.#cancel()
    this.#cancelPrefetch()
    this.#warmController?.abort()
    this.#warmController = undefined
    this.#snapshot = undefined
  }

  #carrySpaces(previous: PromptSnapshot | undefined, state: PromptSnapshot): boolean {
    if (this.#navigating || !samePresence(previous, state)) return false
    if (!(previous && state.eligible && sameContext(previous, state))) return false
    const body = previous.text.replace(trailingSpaces, '')
    if (previous.text === state.text || state.text.replace(trailingSpaces, '') !== body)
      return false
    if (previous.mode !== state.mode && body.length > 0) return false
    // All edits to trailing spaces keep the pipeline and its original deadline.
    this.#carryCached(previous, state)
    this.#snapshot = state
    if (this.#candidate) {
      const future: PromptSnapshot = { ...previous, text: this.#candidate.text, mode: 'typing' }
      this.#candidate = {
        ...rebaseCandidate(this.#candidate, previous.text, state.text),
        mode: state.mode,
      }
      this.#carryCached(future, { ...state, text: this.#candidate.text, mode: 'typing' })
      if (this.#prefetch) this.#prefetch.text = this.#candidate.text
    }
    this.#changed()
    return true
  }

  #remember(
    state: PromptSnapshot,
    result: SuggestOutput,
    separator = separatingSpace(result.text, state.text),
  ): void {
    const key = cacheKey(state)
    if (this.#cache.size >= 20 && !this.#cache.has(key))
      this.#cache.delete(this.#cache.keys().next().value ?? '')
    this.#cache.set(key, { ...result, separator })
  }

  #showResult(state: PromptSnapshot, result: SuggestOutput): void {
    const output =
      this.#beforeWord && result.text.length > state.text.length && endsWithWord.test(result.text)
        ? { ...result, text: `${result.text} ` }
        : result
    this.#remember(state, output)
    const current = this.#snapshot ?? state
    this.#carryCached(state, current)
    this.#candidate = {
      ...rebaseCandidate(makeCandidate(state, output), state.text, current.text),
      mode: current.mode,
    }
    this.#error = result.notice
  }

  #carryCached(from: PromptSnapshot, to: PromptSnapshot): void {
    if (from.text === to.text) return
    const cached = this.#cache.get(cacheKey(from))
    if (!cached) return
    const text = rebaseText(cached.text, from.text, to.text, cached.separator)
    const delta = text.length - cached.text.length
    const forks = cached.forks?.map((fork) => fork + delta)
    this.#remember(to, { ...cached, text, ...(forks ? { forks } : {}) }, cached.separator)
  }

  #cancel(): void {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = undefined
    this.#pending?.abort()
    this.#pending = undefined
    this.#pendingStreamID = undefined
    this.#pendingState = undefined
    this.#refinement?.abort()
    this.#refinement = undefined
    this.#loading = false
  }

  #cancelPrefetch(): void {
    this.#prefetch?.controller.abort()
    this.#prefetch = undefined
  }

  #compatible(state: PromptSnapshot): boolean {
    const value = this.#candidate
    return (
      !!value &&
      value.scope === state.scope &&
      value.visibleOnly === !!state.visibleOnly &&
      value.situation === state.situation &&
      value.previousUser === (state.previousUser ?? '') &&
      value.afterCursor === (state.afterCursor ?? '') &&
      value.mode === state.mode &&
      value.text.startsWith(state.text)
    )
  }

  #append(
    state: PromptSnapshot,
    result: SuggestOutput,
    prefix = state.text,
    separator = separatingSpace(result.text, state.text),
  ): void {
    const current = this.#candidate
    if (!result.text || current?.text !== prefix) return
    const next = rebaseCandidate(makeCandidate(state, result, separator), state.text, prefix)
    this.#candidate = {
      ...next,
      mode: current.mode,
      ends: [...current.ends, ...next.ends],
      forks: [...current.forks, ...next.forks],
      // Preserve the original separator while later chunks are still unaccepted.
      separator: this.#snapshot?.text === prefix ? next.separator : current.separator,
      refined: current.refined,
    }
    this.#error = result.notice
    this.#changed()
  }

  #prefetchMore(): void {
    const state = this.#snapshot
    const current = this.#candidate
    if (
      !(state?.eligible && current && this.#compatible(state)) ||
      this.#prefetch ||
      state.afterCursor?.trim() ||
      state.mode === 'next' ||
      !current.text ||
      inListItem(current.text) ||
      current.text.length > 4000
    )
      return
    // Short model replies need lookahead before the first Tab, not after it.
    // Longer replies refill once acceptance leaves three cached chunks.
    const remaining = current.ends.filter((end) => end > state.text.length).length
    if (remaining > 3 || (remaining === 3 && state.text.length < (current.ends[0] ?? 0))) return
    const future: PromptSnapshot = { ...state, text: current.text, mode: 'typing' }
    const cached = this.#cache.get(cacheKey(future))
    if (cached) {
      this.#append(future, cached, future.text, cached.separator)
      return
    }
    const task = { controller: new AbortController(), text: current.text }
    this.#prefetch = task
    void this.#request(requestInput(future), task.controller.signal)
      .then((result) => {
        if (task.controller.signal.aborted || this.#prefetch !== task) return
        this.#remember(future, result)
        this.#carryCached(future, { ...future, text: task.text })
        this.#append(future, result, task.text)
      })
      .catch((error: unknown) => {
        if (task.controller.signal.aborted) return
        this.#error = autocompleteErrorMessage(error)
        this.#changed()
      })
      .finally(() => {
        if (this.#prefetch === task) this.#prefetch = undefined
      })
  }
}
