import { BoxRenderable, TextareaRenderable } from '@opentui/core'
import { createTestRenderer } from '@opentui/core/testing'
import { expect, test } from 'bun:test'
import { AutocompleteCaret } from '../src/autocomplete-caret.js'
import { AutocompleteGhost } from '../src/autocomplete-ghost.js'

async function mountPrompt(draft: string) {
  const setup = await createTestRenderer({ width: 60, height: 10 })
  const card = new BoxRenderable(setup.renderer, { width: 50, flexDirection: 'column' })
  const prompt = new TextareaRenderable(setup.renderer, {
    width: 50,
    minHeight: 1,
    maxHeight: 6,
    initialValue: draft,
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
    selectable: false,
    zIndex: 51,
  })
  card.add(prompt)
  card.add(ghost)
  card.add(caret)
  setup.renderer.root.add(card)
  prompt.focus()
  prompt.cursorOffset = draft.length
  await setup.renderOnce()
  const frame = async () => {
    await setup.renderOnce()
    await setup.renderOnce()
  }
  return { ...setup, prompt, ghost, caret, frame }
}

for (const draft of ['Please review the', 'First line of the draft\nPlease review the']) {
  test(`clicking earlier prompt text while a suggestion streams moves the caret there (${JSON.stringify(draft)})`, async () => {
    const { renderer, mockMouse, mockInput, captureCharFrame, prompt, ghost, caret, frame } = await mountPrompt(draft)
    // The user has typed a draft; Recall streams its suggestion in chunk by
    // chunk while the generation dot pulses at the caret.
    const streamed = [' pull', ' pull/122/changes.', ' pull/122/changes. First summarize the intent']
    for (const suggestion of streamed) {
      caret.update(prompt, true)
      ghost.update(prompt, suggestion, true)
      await frame()
    }
    const lastLine = draft.split('\n').length - 1
    // The suggestion is on screen right after the draft, so this is the
    // moment the user sees and reacts to.
    expect(captureCharFrame().split('\n')[prompt.y + lastLine]).toContain(
      'Please review the•pull/122/changes.',
    )

    // The user clicks on the "r" of "review" in text they already typed.
    const reviewColumn = 'Please '.length
    await mockMouse.click(prompt.x + reviewColumn, prompt.y + lastLine)
    await frame()

    // The caret must jump to the clicked character, as it does without a
    // suggestion on screen.
    const lineStart = draft.lastIndexOf('\n') + 1
    expect(prompt.cursorOffset).toBe(lineStart + reviewColumn)

    // Typing continues at the clicked spot, so the input box stayed responsive.
    await mockInput.typeText('X')
    await frame()
    expect(prompt.plainText).toBe(`${draft.slice(0, lineStart)}Please Xreview the`)
    renderer.destroy()
  })
}
