import {
  type ColorInput,
  type OptimizedBuffer,
  parseColor,
  Renderable,
  type RenderableOptions,
  type RenderContext,
  RGBA,
  StyledText,
  stringToStyledText,
  type TextareaRenderable,
  TextBuffer,
  TextBufferView,
  type TextChunk,
  Yoga,
} from '@opentui/core'

type HeightConstraint = ReturnType<TextareaRenderable['getMinHeight']>

function origin(editor: TextareaRenderable) {
  const cursor = editor.visualCursor
  const extra = cursor.visualCol >= editor.width ? 1 : 0
  return { column: extra ? 0 : cursor.visualCol, row: cursor.visualRow + extra, extra }
}

function heightInput(constraint: HeightConstraint) {
  if (constraint.unit === Yoga.Unit.Point) return constraint.value
  if (constraint.unit === Yoga.Unit.Percent) return `${constraint.value}%` as const
  return undefined
}

function coloredChunk(text: string, fg: RGBA): TextChunk {
  const base = stringToStyledText(text).chunks[0]
  return { ...base, text, fg } as TextChunk
}

export function mixGhostColor(muted: RGBA, base: RGBA, ratio = 0.38): RGBA {
  return RGBA.fromValues(
    muted.r + (base.r - muted.r) * ratio,
    muted.g + (base.g - muted.g) * ratio,
    muted.b + (base.b - muted.b) * ratio,
    muted.a,
  )
}

export interface AutocompleteGhostOptions extends RenderableOptions<AutocompleteGhost> {
  fg: ColorInput
  primaryFg?: ColorInput
}

/** Native wrapping keeps terminal columns, wide glyphs, and word boundaries consistent. */
export class AutocompleteGhost extends Renderable {
  readonly #text: TextBuffer
  readonly #firstRow: TextBufferView
  readonly #nextRows: TextBufferView
  readonly #fg: RGBA
  readonly #primaryFg: RGBA
  #content = ''
  #splitAt = -1
  #firstLineOffset = 0
  #scrolled = false
  #space: { editor: TextareaRenderable; minimum: HeightConstraint; reserved: number } | undefined

  constructor(ctx: RenderContext, { fg, primaryFg, ...options }: AutocompleteGhostOptions) {
    super(ctx, options)
    this.#text = TextBuffer.create(ctx.widthMethod, ctx.nativeScene)
    this.#firstRow = TextBufferView.create(this.#text)
    this.#nextRows = TextBufferView.create(this.#text)
    for (const view of this.#views) view.setWrapMode('word')
    this.#fg = parseColor(fg)
    this.#primaryFg = primaryFg === undefined ? this.#fg : parseColor(primaryFg)
    this.#text.setDefaultFg(this.#fg)
  }

  get #views() {
    return [this.#firstRow, this.#nextRows]
  }

  get plainText() {
    return this.#content
  }

  get hasRoom() {
    const editor = this.#space?.editor
    return (
      !!editor &&
      !editor.isDestroyed &&
      this.visible &&
      editor.width > 0 &&
      origin(editor).row + Number(this.#content.startsWith('\n')) < editor.height
    )
  }

  hide() {
    this.visible = false
    this.#restore()
  }

  #scroll(editor: TextareaRenderable, rows = 0) {
    if (rows === 0 && !this.#scrolled) return
    const bottom = editor.editorView.getTotalVirtualLineCount() - editor.height
    const offset = Math.max(0, rows ? bottom + rows : Math.min(editor.scrollY, bottom))
    if (offset !== editor.scrollY) {
      editor.editorView.setViewport(0, offset, editor.width, editor.height, false)
      editor.requestRender()
    }
    this.#scrolled = offset > Math.max(0, bottom)
  }

  #restore() {
    const space = this.#space
    this.#space = undefined
    if (!space || space.editor.isDestroyed) {
      this.#scrolled = false
      return
    }
    this.#scroll(space.editor)
    const current = space.editor.getMinHeight()
    if (current.unit !== Yoga.Unit.Point || current.value !== space.reserved) return
    space.editor.minHeight = heightInput(space.minimum)
    space.editor.requestRender()
  }

  #setContent(content: string, splitAt: number) {
    if (content === this.#content && splitAt === this.#splitAt) return
    this.#content = content
    this.#splitAt = splitAt
    if (splitAt <= 0 || this.#primaryFg === this.#fg) {
      this.#text.setText(content)
      return
    }
    const chunks =
      splitAt >= content.length
        ? [coloredChunk(content, this.#primaryFg)]
        : [
            coloredChunk(content.slice(0, splitAt), this.#primaryFg),
            coloredChunk(content.slice(splitAt), this.#fg),
          ]
    this.#text.setStyledText(new StyledText(chunks))
  }

  update(editor: TextareaRenderable, suffix: string, caretVisible = false, primaryLength = 0) {
    if (this.#space?.editor !== editor) this.#restore()
    const start = origin(editor)
    const width = Math.max(1, editor.width)
    // Keep the renderable's layout bounds over the input so the renderer visits
    // it; painting still reads the final editor coordinates after layout.
    this.left = editor.x - (this.parent?.x ?? 0)
    this.width = width
    // Reserve a cell only for a visible dot on this row, never for an idle caret.
    const pad = caretVisible && !start.extra && !suffix.startsWith(' ') ? 1 : 0
    const content = pad ? ` ${suffix}` : suffix
    const splitAt = primaryLength > 0 ? Math.min(content.length, primaryLength + pad) : 0
    this.#setContent(content, splitAt)
    if (start.column !== this.#firstLineOffset) {
      this.#firstLineOffset = start.column
      for (const view of this.#views) view.setFirstLineOffset(start.column)
    }
    for (const view of this.#views) view.setWrapWidth(width)
    const lines = this.#reserveHeight(editor, start.extra, suffix.includes('\n'))
    const row = origin(editor).row
    this.top = editor.y + row - (this.parent?.y ?? 0)
    this.visible = true
    this.height = Math.max(1, Math.min(lines, editor.height - row))
    this.requestRender()
  }

  #reserveHeight(editor: TextareaRenderable, extra: number, multiline: boolean) {
    const minimum = this.#space?.minimum ?? editor.getMinHeight()
    const maximum = editor.getMaxHeight()
    const maximumHeight = maximum.unit === Yoga.Unit.Point ? maximum.value : editor.ctx.height
    const draftRows = editor.editorView.getTotalVirtualLineCount()
    const available = Math.max(1, maximumHeight - (multiline ? 1 : draftRows) + 1 - extra)
    const lines = Math.min(
      available,
      this.#firstRow.measureForDimensions(editor.width, available)?.lineCount ?? 1,
    )
    // Reserve display rows inside the card, without inserting newlines into the prompt.
    const reserved = Math.min(
      maximumHeight,
      Math.max(minimum.unit === Yoga.Unit.Point ? minimum.value : 1, draftRows + lines - 1 + extra),
    )
    if (this.#space?.reserved !== reserved) {
      this.#space = { editor, minimum, reserved }
      editor.minHeight = reserved
    }
    this.#scroll(editor, multiline && editor.height >= maximumHeight ? lines - 1 + extra : 0)
    return lines
  }

  override destroy() {
    this.#restore()
    super.destroy()
  }

  protected override destroyOwnedResources() {
    for (const view of this.#views) view.destroy()
    this.#text.destroy()
    super.destroyOwnedResources()
  }

  override renderSelf(buffer: OptimizedBuffer) {
    const editor = this.#space?.editor
    if (!(editor && this.hasRoom)) return
    const start = origin(editor)
    const height = editor.height - start.row
    // Read coordinates after layout because reserving rows can move the prompt.
    // First-line offset controls wrapping, not painting. Subsequent rows start
    // at the input's left edge. This overlay must not capture mouse selections.
    this.#firstRow.setViewport(0, 0, editor.width, 1)
    buffer.pushScissorRect(
      editor.screenX + start.column,
      editor.screenY + start.row,
      editor.width - start.column,
      1,
    )
    buffer.drawTextBuffer(this.#firstRow, editor.screenX + start.column, editor.screenY + start.row)
    buffer.popScissorRect()
    if (height > 1) {
      this.#nextRows.setViewport(0, 1, editor.width, height - 1)
      buffer.drawTextBuffer(this.#nextRows, editor.screenX, editor.screenY + start.row + 1)
    }
  }
}
