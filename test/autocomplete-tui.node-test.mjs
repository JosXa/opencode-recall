import assert from 'node:assert/strict'
import { test } from 'node:test'
import plugin, { acceptSuggestion, buildPromptSnapshot } from '../dist/tui.js'
import { AutocompleteController } from '../dist/src/autocomplete-controller.js'
import { normalizeSuggestions } from '../dist/src/autocomplete.js'

const UNAVAILABLE = { type: 'rpc.unavailable', message: 'RPC is unavailable: josxa.recall.autocomplete' }
const settle = () => new Promise((resolve) => setImmediate(resolve))

for (const [afterCursor, separator] of [
  ['before lunch', ' '],
  [' before lunch', ''],
  [', then merge.', ''],
  ['\n\nAlso lint.', ''],
]) {
  test(`word and phrase acceptance preserve the cursor and ${JSON.stringify(afterCursor)}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const editor = {
      plainText: 'run ' + afterCursor,
      cursorOffset: 4,
      getTextRange(start, end) { return this.plainText.slice(start, end) },
      insertText(chunk) {
        this.plainText = this.plainText.slice(0, this.cursorOffset) + chunk + this.plainText.slice(this.cursorOffset)
        this.cursorOffset += chunk.length
      },
    }
    const controller = new AutocompleteController(
      async input => normalizeSuggestions('{"continuation":"the tests¦ in staging"}', input),
      () => {},
    )
    t.after(() => controller.dispose())
    const state = { scope: 'home', sessionID: '', situation: '', text: 'run ', afterCursor, mode: 'typing', eligible: true }
    controller.update(state)
    t.mock.timers.tick(150)
    await settle()
    for (const [key, prefix] of [
      ['word', 'run the'],
      ['all', 'run the tests'],
      ['word', 'run the tests in'],
      ['word', 'run the tests in staging'],
    ]) {
      acceptSuggestion(editor, controller, key)
      const text = editor.getTextRange(0, editor.cursorOffset)
      assert.equal(text, prefix + separator)
      assert.equal(editor.plainText, text + afterCursor)
      controller.update({ ...state, text })
    }
    assert.equal(controller.preview, '')
  })
}

test('undo restores the visible debrief, human prompt and next action even in a fork', () => {
  const reply = `Config deployed.\n${'details '.repeat(900)}\nNeeds you: push the relay to the fork.`
  const messages = [
    { type: 'user', id: 'm_7', text: 'check the relay' },
    { type: 'user', id: 'm_8', text: 'timer fired', metadata: { automation: {} } },
    { type: 'user', id: 'm_8a', text: '↳ Loaded opencode-config ' },
    { type: 'assistant', id: 'm_9', content: [{ type: 'text', text: reply }] },
    { type: 'user', id: 'm_10', text: 'change the flag' },
    { type: 'assistant', id: 'm_11', content: [{ type: 'text', text: 'Changing the flag.' }] },
    { type: 'user', id: 'm_12', text: 'stop' },
  ]
  const session = { revert: { messageID: 'm_10' } }
  const context = { data: {
    session: { get: () => session, message: { list: () => messages }, status: () => 'idle' },
    location: { default: () => undefined },
  } }
  const editor = { traits: {}, hasSelection: () => false, plainText: '', cursorOffset: 0, getTextRange: () => '' }
  const state = buildPromptSnapshot(context, 'fork', editor)
  assert.equal(state.scope, 'fork:m_9')
  assert.equal(state.visibleOnly, true)
  assert.equal(state.previousUser, 'check the relay')
  assert.equal(state.recentUsers, undefined)
  assert.equal(state.eligible, true)
  assert.match(state.situation, /^Config deployed\./)
  assert.match(state.situation, /push the relay to the fork\.$/)
  assert.ok(state.situation.length <= 6000)
  delete session.revert
  const restored = buildPromptSnapshot(context, 'fork', editor)
  assert.equal(restored.visibleOnly, undefined)
  assert.equal(restored.situation, 'Changing the flag.')
  assert.equal(restored.eligible, false)
  session.fork = { sessionID: 'parent' }
  assert.equal(buildPromptSnapshot(context, 'fork', editor).visibleOnly, true)
})

test('prompt splits at the native cursor before whitespace or another paragraph and respects menus', () => {
  const context = { data: { location: { default: () => undefined } } }
  const prefix = '界 [Image 1] Then, '
  for (const tail of ['\n \t\n', '\n\nAlso keep this.', 'here']) {
    const editor = {
      traits: {}, plainText: prefix + tail, cursorOffset: prefix.length + 1,
      getTextRange: (start, end) => {
        assert.deepEqual([start, end], [0, prefix.length + 1])
        return prefix
      },
      hasSelection: () => false,
    }
    const snapshot = () => buildPromptSnapshot(context, '', editor)
    assert.equal(snapshot().text, prefix)
    assert.equal(snapshot().afterCursor, tail)
    assert.equal(snapshot().eligible, true)
    editor.traits.capture = ['navigate']
    assert.equal(snapshot().eligible, false)
    editor.traits = {}
    editor.hasSelection = () => true
    assert.equal(snapshot().eligible, false)
  }
})

async function advance(t, retries) {
  for (let retry = 0; retry < retries; retry++) {
    await settle()
    t.mock.timers.tick(2_000)
  }
  await settle()
}

test('built CLI stays silent when the server never registers Recall autocomplete', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  const result = plugin.setup({
    options: {},
    client: {
      rpc: () => ({
        prepare: async () => {
          attempts++
          throw UNAVAILABLE
        },
      }),
    },
    ui: {
      toast: { show: () => assert.fail('A server without Recall autocomplete must not produce a toast') },
      slot: () => assert.fail('A server without Recall autocomplete must not install the prompt slot'),
    },
  })
  await advance(t, 45)
  assert.equal(typeof result, 'function')
  assert.equal(attempts, 30)
  result()
})

for (const options of [{}, { autocomplete: true }, { autocomplete: false }]) {
  test(`built CLI stays silent when the server disables autocomplete (TUI options ${JSON.stringify(options)})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let attempts = 0
    const result = plugin.setup({
      options,
      client: {
        rpc: () => ({
          prepare: async () => {
            attempts++
            return { enabled: false }
          },
        }),
      },
      ui: {
        toast: { show: () => assert.fail('Disabled autocomplete must not produce a toast') },
        slot: () => assert.fail('Disabled autocomplete must not install the prompt slot'),
      },
    })
    await advance(t, 45)
    assert.equal(attempts, 1)
    result()
  })
}

test('built CLI installs autocomplete once a restarting server registers the RPC', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  const slots = []
  const result = plugin.setup({
    options: {},
    client: {
      rpc: () => ({
        prepare: async () => {
          attempts++
          if (attempts < 4) throw UNAVAILABLE
          return { enabled: true }
        },
      }),
    },
    ui: {
      toast: { show: () => assert.fail('A server that finishes starting must not report an error') },
      slot: (value) => { slots.push(value.append); return () => {} },
    },
  })
  await advance(t, 3)
  assert.equal(attempts, 4)
  assert.deepEqual(slots, ['prompt.footer'])
  result()
})

test('built CLI reports other preparation failures without retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const toasts = []
  let attempts = 0
  const result = plugin.setup({
    options: {},
    client: {
      rpc: () => ({
        prepare: async () => {
          attempts++
          throw { type: 'rpc.defect', message: 'Autocomplete model is not configured.' }
        },
      }),
    },
    ui: { toast: { show: (value) => toasts.push(value) }, slot: () => assert.fail('Failed preparation must not install autocomplete') },
  })
  await advance(t, 3)
  assert.equal(attempts, 1)
  assert.deepEqual(toasts.map((toast) => toast.message), ['Autocomplete model is not configured.'])
  result()
})

test('disposing the built CLI while it waits for a restarting server stops the retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  const dispose = plugin.setup({
    options: {},
    client: {
      rpc: () => ({
        prepare: async () => {
          attempts++
          throw UNAVAILABLE
        },
      }),
    },
    ui: {
      toast: { show: () => assert.fail('Disposed plugins must not show toasts') },
      slot: () => assert.fail('Disposed plugins must not register slots'),
    },
  })
  await advance(t, 2)
  dispose()
  await advance(t, 40)
  assert.equal(attempts, 3)
})

test('built CLI waits for server preparation before installing its owned autocomplete slot', async () => {
  const preparation = Promise.withResolvers()
  const slots = []
  const cleanup = () => {}
  const result = plugin.setup({
    options: {},
    client: { rpc: () => ({ prepare: () => preparation.promise }) },
    ui: {
      toast: { show: () => assert.fail('Successful preparation must not report an error') },
      slot: (value) => { slots.push(value.append); return cleanup },
    },
  })
  assert.deepEqual(slots, [])
  preparation.resolve({ enabled: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(slots, ['prompt.footer'])
  assert.equal(typeof result, 'function')
  result()
})

test('disposing the built CLI while preparation is pending prevents late installation or toasts', async () => {
  for (const fail of [false, true]) {
    const preparation = Promise.withResolvers()
    const dispose = plugin.setup({
      options: {},
      client: { rpc: () => ({ prepare: () => preparation.promise }) },
      ui: {
        toast: { show: () => assert.fail('Disposed plugins must not show toasts') },
        slot: () => assert.fail('Disposed plugins must not register slots'),
      },
    })
    dispose()
    if (fail) preparation.reject({ type: 'rpc.unavailable', message: 'Server unavailable' })
    else preparation.resolve({ enabled: true })
    await new Promise((resolve) => setImmediate(resolve))
  }
})
