/** @jsxImportSource @opentui/solid */
import { Plugin } from '@opencode/plugin/tui'
import {
  type BoxRenderable,
  type EditBufferRenderable,
  type KeyEvent,
  RGBA,
  type TextareaRenderable,
} from '@opentui/core'
import { onCleanup, onMount } from 'solid-js'
import { AutocompleteCaret } from './src/autocomplete-caret.js'
import {
  AutocompleteController,
  acceptKey,
  type PromptSnapshot,
} from './src/autocomplete-controller.js'
import { AutocompleteGhost, mixGhostColor } from './src/autocomplete-ghost.js'
import { GenerationIndicator, generationGray } from './src/autocomplete-indicator.js'
import {
  Autocomplete,
  type AutocompletePresence,
  autocompleteErrorMessage,
  isRpcUnavailable,
  type SuggestOutput,
  situationText,
} from './src/autocomplete-rpc.js'
import { submittedText } from './src/prompt-example.js'

const isPrompt = (editor: EditBufferRenderable | null | undefined): editor is TextareaRenderable =>
  !!editor &&
  !editor.isDestroyed &&
  'owner' in editor.traits &&
  editor.traits.owner === 'opencode' &&
  'role' in editor.traits &&
  editor.traits.role === 'prompt'

const PREPARE_ATTEMPTS = 30
const PREPARE_RETRY_MS = 2_000
const reference = /(^|\s)[#@][^\s#@]*$/u
const command = /^\/\S*$/u
const skillOnly = /^(?:↳ Loaded [\w-]+\s*)+$/u

function suggestionKey(event: KeyEvent, midLine = false): 'word' | 'all' | 'dismiss' | undefined {
  if (event.name.toLowerCase() === 'escape') return 'dismiss'
  return acceptKey(event, midLine)
}

export function acceptSuggestion(
  editor: TextareaRenderable,
  controller: AutocompleteController,
  accept: 'word' | 'all',
) {
  editor.insertText(accept === 'word' ? controller.word : controller.fragment)
  controller.accepted(editor.getTextRange(0, editor.cursorOffset))
}

function previousUserText(
  user:
    | { readonly text: string; readonly metadata?: Readonly<Record<string, unknown>> }
    | undefined,
): string {
  return user ? submittedText(user.metadata, user.text).slice(-1000) : ''
}

function replySituation(
  reply:
    | {
        readonly type: string
        readonly content?: readonly { readonly type: string; readonly text?: string }[]
      }
    | undefined,
): string {
  if (reply?.type !== 'assistant' || !reply.content) return ''
  const text = reply.content
    .flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
    .join('\n')
  return situationText(text)
}

function visibleHistory(context: Plugin.Context, sessionID: string) {
  if (!sessionID) return { messages: [], visibleOnly: false }
  const session = context.data.session.get(sessionID)
  const reverted = session?.revert?.messageID
  const history = context.data.session.message.list(sessionID) ?? []
  const cutoff = reverted ? history.findIndex((message) => message.id === reverted) : -1
  return {
    messages: cutoff < 0 ? history : history.slice(0, cutoff),
    visibleOnly: !!(session?.fork || session?.revert),
  }
}

export function buildPromptSnapshot(
  context: Plugin.Context,
  sessionID: string,
  editor: TextareaRenderable | undefined,
  presence: AutocompletePresence = 'unknown',
): PromptSnapshot {
  const { messages, visibleOnly } = visibleHistory(context, sessionID)
  const reply = messages.findLast(
    (message) =>
      message.type === 'assistant' && message.content.some((part) => part.type === 'text'),
  )
  const latest = messages.findLast(
    (message) => message.type === 'user' || message.type === 'assistant',
  )
  const users = messages
    .filter((message) => message.type === 'user')
    .filter((message) => !(message.metadata && 'automation' in message.metadata))
    .filter((message) => !skillOnly.test(message.text))
  const recentUsers = recentUserTexts(users)
  const directory = context.data.location.default()?.directory ?? ''
  const draft = editor?.plainText ?? ''
  const text = editor?.getTextRange(0, editor.cursorOffset) ?? ''
  const afterCursor = draft.slice(text.length)
  const idle = !sessionID || context.data.session.status(sessionID) === 'idle'
  const turnIdle = latest?.type === 'assistant' && idle
  const nextAllowed = turnIdle && (presence === 'unknown' || presence === 'focused')
  return {
    scope: `${sessionID}:${reply?.id ?? 'home'}`,
    sessionID,
    ...(visibleOnly ? { visibleOnly } : {}),
    situation: replySituation(reply),
    previousUser: previousUserText(users.at(-1)),
    ...(recentUsers.length > 0 ? { recentUsers } : {}),
    ...(directory ? { directory } : {}),
    text,
    ...(afterCursor ? { afterCursor } : {}),
    mode: draft ? 'typing' : 'next',
    presence,
    idle: turnIdle,
    eligible:
      !!editor &&
      !editor.hasSelection() &&
      !foreign(editor, text) &&
      draft.length <= 4000 &&
      (draft.length > 0 || nextAllowed),
  }
}

function recentUserTexts(
  users: readonly {
    readonly text: string
    readonly metadata?: Readonly<Record<string, unknown>>
  }[],
): string[] {
  return users
    .slice(-3, -1)
    .map((item) => previousUserText(item).slice(0, 500))
    .filter((item) => item.length > 0)
}

const foreign = (editor: TextareaRenderable, text: string) =>
  ('completer' in editor.traits && editor.traits.completer === 'snippets') ||
  (editor.traits.capture ?? []).includes('navigate') ||
  reference.test(text) ||
  command.test(text)

export default Plugin.define({
  id: 'josxa.recall.autocomplete.tui',
  setup(context) {
    const rpc = context.client.rpc(Autocomplete)
    let disposed = false
    let stopPrompt: (() => void) | undefined
    async function start(attempt: number): Promise<void> {
      const outcome = await rpc.prepare({}).then(
        (result) => ({ enabled: (result as { enabled?: unknown }).enabled === true }),
        (error: unknown) => ({ error }),
      )
      if (disposed) return
      if (!('error' in outcome)) {
        if (outcome.enabled) stopPrompt = mountAutocomplete(context)
        return
      }
      if (isRpcUnavailable(outcome.error)) {
        if (attempt >= PREPARE_ATTEMPTS) return
        await new Promise((resolve) => setTimeout(resolve, PREPARE_RETRY_MS))
        if (!disposed) await start(attempt + 1)
        return
      }
      context.ui.toast.show({
        title: 'Recall autocomplete',
        message: autocompleteErrorMessage(outcome.error),
        variant: 'error',
      })
    }
    void start(1)
    return () => {
      disposed = true
      stopPrompt?.()
    }
  },
})

function mountAutocomplete(context: Plugin.Context) {
  const rpc = context.client.rpc(Autocomplete)
  return context.ui.slot({
    append: 'prompt.footer',
    render: (footer) => {
      let anchor: BoxRenderable | undefined
      const ghost = new AutocompleteGhost(context.renderer, {
        position: 'absolute',
        width: 1,
        height: 1,
        visible: false,
        fg: mixGhostColor(context.theme.text.muted, context.theme.background.raised.base, 0.32),
        primaryFg: mixGhostColor(context.theme.text.muted, context.theme.text.base, 0.42),
        zIndex: 50,
      })
      const caret = new AutocompleteCaret(context.renderer, {
        id: 'recall-autocomplete-caret',
        position: 'absolute',
        width: 1,
        height: 1,
        content: '•',
        visible: false,
        fg: context.theme.text.muted,
        selectable: false,
        zIndex: 51,
      })
      let hidden:
        | { editor: TextareaRenderable; placeholder: TextareaRenderable['placeholder'] }
        | undefined
      let reported: string | undefined
      const indicator = new GenerationIndicator()
      let pulseStarted: number | undefined
      let pulseGray: number | undefined
      const color = (busy: boolean) => {
        if (!busy) {
          pulseStarted = undefined
          pulseGray = undefined
          caret.fg = context.theme.text.muted
          return
        }
        const now = performance.now()
        pulseStarted ??= now
        const elapsed = Math.floor((now - pulseStarted) / 100) * 100
        const gray = generationGray(elapsed, context.theme.text.muted)
        if (gray === pulseGray) return
        pulseGray = gray
        caret.fg = RGBA.fromInts(gray, gray, gray)
      }
      const restore = () => {
        if (hidden && !hidden.editor.isDestroyed && !hidden.editor.placeholder)
          hidden.editor.placeholder = hidden.placeholder
        hidden = undefined
      }
      const active = () => {
        if (footer.mode !== 'normal' || context.keymap.mode.current() !== 'base') return
        const editor = context.renderer.currentFocusedEditor
        if (isPrompt(editor)) return editor
      }
      const controller = new AutocompleteController(
        async (input, signal) => (await rpc.suggest(input, { signal })) as SuggestOutput,
        () => {
          sync()
          if (controller.error && controller.error !== reported) {
            reported = controller.error
            context.ui.toast.show({
              title: 'Recall autocomplete',
              message: controller.error,
              variant: 'warning',
            })
          }
        },
        150,
        undefined,
        {
          stream: true,
          warmExamples: async (input, signal) => rpc.warmExamples(input, { signal }),
        },
      )
      const sessionPresence = new Map<string, AutocompletePresence>()
      const stopStream = rpc.events?.on('delta', (event) => {
        const data = event.data as { streamID?: string; text?: string; forks?: number[] }
        if (typeof data.streamID === 'string' && typeof data.text === 'string') {
          controller.stream(
            data.streamID,
            data.text,
            Array.isArray(data.forks) ? data.forks : undefined,
          )
        }
      })
      const stopPresence = rpc.events?.on('presence', (event) => {
        const data = event.data as { sessionID?: string; presence?: AutocompletePresence }
        if (typeof data.sessionID !== 'string' || !data.presence) return
        sessionPresence.set(data.sessionID, data.presence)
        if (data.sessionID === footer.sessionID) sync()
      })
      const snapshot = (editor: TextareaRenderable | undefined): PromptSnapshot => {
        const sessionID = footer.sessionID ?? ''
        return buildPromptSnapshot(
          context,
          sessionID,
          editor,
          sessionPresence.get(sessionID) ?? 'unknown',
        )
      }
      const syncPlaceholder = (editor: TextareaRenderable | undefined, content: string) => {
        const text = editor?.plainText ?? ''
        // The placeholder must be removed rather than painted over, including
        // transparent themes. Ghost text stays outside the edit buffer.
        if (hidden && (hidden.editor !== editor || !content || text)) restore()
        if (editor && content && !text && editor.placeholder && !hidden) {
          hidden = { editor, placeholder: editor.placeholder }
          editor.placeholder = null
        }
      }
      function sync() {
        const editor = active()
        const state = snapshot(editor)
        controller.update(state)
        const suffix = controller.preview
        const hint = editor
          ? indicator.update(editor.plainText, controller.generating, performance.now(), !!suffix)
          : false
        syncPlaceholder(editor, suffix || (hint ? '•' : ''))
        color(hint)
        caret.update(editor, hint && !!anchor && !state.afterCursor?.trim())
        if (!(editor && suffix && anchor)) return ghost.hide()
        ghost.update(editor, suffix, hint, controller.fragment.length, state.afterCursor)
      }
      const afterKey = (editor: TextareaRenderable | undefined) => {
        const text = editor?.plainText
        // Read edited text after the host handles the key, without waiting
        // for the fallback poll; trailing-space edits keep the pulse running.
        queueMicrotask(() => {
          if (editor?.isDestroyed || ghost.isDestroyed) return
          if (editor?.plainText === text) indicator.edited(performance.now())
          sync()
        })
      }
      const keypress = (event: KeyEvent) => {
        const editor = active()
        afterKey(editor)
        if (!(editor && ghost.hasRoom && suggestionKey(event))) return
        sync()
        const action = suggestionKey(event, controller.midLine)
        if (!(action && controller.suffix && ghost.hasRoom)) return
        event.preventDefault()
        event.stopPropagation()
        if (action === 'dismiss') {
          controller.dismiss()
          return
        }
        acceptSuggestion(editor, controller, action)
        sync()
      }
      const timer = setInterval(sync, 25)
      onMount(() => context.renderer.keyInput.prependListener('keypress', keypress))
      onCleanup(() => {
        clearInterval(timer)
        stopStream?.()
        stopPresence?.()
        context.renderer.keyInput.removeListener('keypress', keypress)
        controller.dispose()
        ghost.destroy()
        caret.destroy()
        restore()
      })
      return (
        <box
          ref={(box) => {
            anchor = box
            box.add(ghost)
            box.add(caret)
          }}
          width={0}
          height={0}
        />
      )
    },
  })
}
