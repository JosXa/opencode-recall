import { BoxRenderable, TextareaRenderable } from '@opentui/core'
import { createTestRenderer } from '@opentui/core/testing'
import { expect, test } from 'bun:test'
import { AutocompleteCaret } from '../src/autocomplete-caret.js'
import { AutocompleteGhost, mixGhostColor } from '../src/autocomplete-ghost.js'

async function mount(text: string) {
  const setup = await createTestRenderer({ width: 40, height: 8 })
  const box = new BoxRenderable(setup.renderer, { width: 30, flexDirection: 'column' })
  const editor = new TextareaRenderable(setup.renderer, {
    width: 30,
    minHeight: 1,
    maxHeight: 6,
    initialValue: text,
  })
  const ghost = new AutocompleteGhost(setup.renderer, {
    position: 'absolute',
    width: 1,
    height: 1,
    visible: false,
    fg: '#808080',
    zIndex: 50,
  })
  const caret = new AutocompleteCaret(setup.renderer, {
    position: 'absolute',
    width: 1,
    height: 1,
    content: '•',
    visible: false,
    fg: '#808080',
    zIndex: 51,
  })
  box.add(editor)
  box.add(ghost)
  box.add(caret)
  setup.renderer.root.add(box)
  editor.focus()
  editor.cursorOffset = text.length
  await setup.renderOnce()
  const rows = async () => {
    await setup.renderOnce()
    await setup.renderOnce()
    return setup
      .captureCharFrame()
      .split('\n')
      .map((row) => row.trimEnd())
  }
  return { ...setup, editor, ghost, caret, rows }
}

test('paints the first ghost row after the cursor and wraps later rows to the input edge', async () => {
  const { renderer, editor, ghost, rows } = await mount('Please review the')
  ghost.update(editor, ' pull/122/changes. First summarize the intent and motivation, then review')
  expect((await rows()).slice(0, 5)).toEqual([
    'Please review the pull/122/',
    'changes. First summarize the',
    'intent and motivation, then',
    'review',
    '',
  ])
  ghost.hide()
  expect((await rows()).slice(0, 2)).toEqual(['Please review the', ''])
  expect(editor.getMinHeight()).toEqual({ unit: 1, value: 1 })
  renderer.destroy()
})

test('a list preview scrolls a full prompt and dismissal restores the draft viewport', async () => {
  const draft = 'one\ntwo\nthree\nfour\nfive\nsix\nLighting:\n- Shadows'
  const { renderer, editor, ghost, rows } = await mount(draft)
  const before = await rows()
  ghost.update(editor, '\n- Soft light\n- Reflections')
  expect((await rows()).slice(2, 6)).toEqual(['Lighting:', '- Shadows', '- Soft light', '- Reflections'])
  expect(editor.plainText).toBe(draft)
  expect(editor.cursorOffset).toBe(draft.length)
  ghost.hide()
  expect(await rows()).toEqual(before)
  renderer.destroy()
})

test('paints the generation dot in the caret cell', async () => {
  const { renderer, editor, caret, rows } = await mount('Review')
  caret.update(editor, true)
  expect((await rows())[0]).toBe('Review•')
  caret.update(editor, false)
  expect((await rows())[0]).toBe('Review')
  renderer.destroy()
})

test('a middle insertion never covers a later line or shifts the prompt', async () => {
  const draft = '界 [Image 1] run \n\nalso lint'
  const { renderer, editor, ghost, rows } = await mount(draft)
  editor.cursorOffset = editor.editBuffer.measureText('界 [Image 1] run ')
  const initial = await rows()
  const height = editor.height
  ghost.update(editor, 'the tests', false, 9, '\n\nalso lint')
  expect((await rows()).slice(0, 3)).toEqual(['界 [Image 1] run the tests', '', 'also lint'])
  expect(editor.height).toBe(height)
  expect(editor.plainText).toBe(draft)
  ghost.hide()
  expect(await rows()).toEqual(initial)
  renderer.destroy()
})

test('a same-line insertion previews separately with a ctrl+y hint and leaves the right side in place', async () => {
  const { renderer, editor, ghost, rows } = await mount('run  before merging')
  editor.cursorOffset = 4
  await rows()
  ghost.update(editor, ' the tests ', false, 11, ' before merging')
  expect((await rows()).slice(0, 2)).toEqual(['run  before merging', '↳ the tests  ctrl+y'])
  expect(editor.height).toBe(1)
  ghost.update(editor, 'the twenty four char text', false, 25, ' before merging')
  expect((await rows()).slice(0, 2)).toEqual(['run  before merging', '↳ the twenty four char text'])
  editor.insertText('the tests')
  ghost.hide()
  expect(editor.plainText).toBe('run the tests before merging')
  expect(editor.getTextRange(0, editor.cursorOffset)).toBe('run the tests')
  renderer.destroy()
})

test('a wrapped suggestion uses trailing blank rows without adding them twice', async () => {
  const { renderer, editor, ghost, rows } = await mount('Please review the\n\n')
  editor.cursorOffset = 17
  await rows()
  ghost.update(editor, ' tests and check the changes.', false, 6, '\n\n')
  expect((await rows()).slice(0, 3)).toEqual(['Please review the tests and', 'check the changes.', ''])
  expect(editor.height).toBe(3)
  expect(editor.plainText).toBe('Please review the\n\n')
  renderer.destroy()
})

test('paints the next Right-arrow fragment brighter than the remaining ghost preview', async () => {
  const setup = await createTestRenderer({ width: 40, height: 6 })
  const box = new BoxRenderable(setup.renderer, { width: 35, flexDirection: 'column' })
  const editor = new TextareaRenderable(setup.renderer, {
    width: 35,
    minHeight: 1,
    maxHeight: 4,
    initialValue: 'run ',
  })
  const ghost = new AutocompleteGhost(setup.renderer, {
    position: 'absolute',
    width: 1,
    height: 1,
    visible: false,
    fg: '#606060',
    primaryFg: '#b0b0b0',
    zIndex: 50,
  })
  box.add(editor)
  box.add(ghost)
  setup.renderer.root.add(box)
  editor.focus()
  editor.cursorOffset = 4
  await setup.renderOnce()
  ghost.update(editor, 'the tests and push', false, 9)
  await setup.renderOnce()
  await setup.renderOnce()
  const frame = setup.captureSpans()
  const line = frame.lines[0]?.spans ?? []
  const text = line.map((span) => span.text).join('').trimEnd()
  expect(text).toBe('run the tests and push')
  const primarySpan = line.find((span) => span.text.includes('the tests'))
  const secondarySpan = line.find((span) => span.text.includes('and push'))
  expect(primarySpan?.fg).toBeDefined()
  expect(secondarySpan?.fg).toBeDefined()
  expect(primarySpan?.fg).not.toEqual(secondarySpan?.fg)
  if (primarySpan && secondarySpan) {
    const mixed = mixGhostColor(primarySpan.fg, secondarySpan.fg, 0.5)
    expect(mixed.r).toBeGreaterThan(0)
  }
  setup.renderer.destroy()
})

test('paints the mid-line ctrl+y hint dimmer than the insertion text', async () => {
  const setup = await createTestRenderer({ width: 40, height: 6 })
  const box = new BoxRenderable(setup.renderer, { width: 35, flexDirection: 'column' })
  const editor = new TextareaRenderable(setup.renderer, {
    width: 35,
    minHeight: 1,
    maxHeight: 4,
    initialValue: 'check (xyz is true)',
  })
  const ghost = new AutocompleteGhost(setup.renderer, {
    position: 'absolute',
    width: 1,
    height: 1,
    visible: false,
    fg: '#606060',
    primaryFg: '#b0b0b0',
    zIndex: 50,
  })
  box.add(editor)
  box.add(ghost)
  setup.renderer.root.add(box)
  editor.focus()
  editor.cursorOffset = 'check (xyz is true'.length
  await setup.renderOnce()
  ghost.update(editor, ' and safe', false, 9, ')')
  await setup.renderOnce()
  await setup.renderOnce()
  const frame = setup.captureSpans()
  const row = frame.lines[1]?.spans ?? []
  expect(row.map((span) => span.text).join('').trimEnd()).toBe('↳ and safe  ctrl+y')
  const textSpan = row.find((span) => span.text.includes('and safe'))
  const hintSpan = row.find((span) => span.text.includes('ctrl+y'))
  expect(textSpan?.fg).toBeDefined()
  expect(hintSpan?.fg).toBeDefined()
  expect(textSpan?.fg).not.toEqual(hintSpan?.fg)
  setup.renderer.destroy()
})
