import { Buffer } from 'node:buffer'

const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]+(?:_[0-9]+)?$/
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/
const QUALIFIED_CURSOR_PATTERN = /^([A-Za-z0-9_-]+)::(.+)$/
export const SOURCE_ID_PATTERN = /^[A-Za-z0-9_-]+$/

export interface HistoryCursor {
  readonly version: 1
  readonly sourceId?: string
  readonly messageId?: string
  readonly sessionId?: string
  readonly partId?: string
  readonly timeCreated?: number
}

export function encodeCursor(cursor: HistoryCursor): string {
  return cursor.messageId === undefined
    ? qualifyCursor(cursor.sessionId ?? '', cursor.sourceId)
    : encodeMessageCursor(cursor.messageId, cursor.sourceId)
}

export function encodeMessageCursor(messageId: string, sourceId?: string): string {
  const value = MESSAGE_ID_PATTERN.test(messageId)
    ? messageId
    : Buffer.from(JSON.stringify({ version: 1, messageId })).toString('base64url')
  return qualifyCursor(value, sourceId)
}

export function qualifyCursor(value: string, sourceId: string | undefined): string {
  return sourceId === undefined ? value : `${sourceId}::${value}`
}

export function decodeCursor(value: string): HistoryCursor {
  const qualified = QUALIFIED_CURSOR_PATTERN.exec(value)
  if (qualified !== null) {
    const cursor = decodeCursor(qualified[2] ?? '')
    if (cursor.sourceId !== undefined) throw new Error('Invalid nested history source cursor')
    return { ...cursor, sourceId: qualified[1] ?? '' }
  }
  if (MESSAGE_ID_PATTERN.test(value)) {
    return { version: 1, messageId: value }
  }

  if (SESSION_ID_PATTERN.test(value)) {
    return { version: 1, sessionId: value }
  }

  const parsed = parseEncodedCursor(value)

  if (!isHistoryCursor(parsed)) {
    throw new Error('Invalid history cursor')
  }

  return parsed
}

function parseEncodedCursor(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw new Error(
      'Invalid history cursor. Expected msg_..., ses_..., or an encoded cursor from history_search.',
    )
  }
}

function isHistoryCursor(value: unknown): value is HistoryCursor {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as Partial<HistoryCursor>
  return (
    candidate.version === 1 &&
    (candidate.sourceId === undefined ||
      (typeof candidate.sourceId === 'string' && SOURCE_ID_PATTERN.test(candidate.sourceId))) &&
    (candidate.messageId === undefined || typeof candidate.messageId === 'string') &&
    (typeof candidate.messageId === 'string' || typeof candidate.sessionId === 'string') &&
    (candidate.sessionId === undefined || typeof candidate.sessionId === 'string') &&
    (candidate.partId === undefined || typeof candidate.partId === 'string') &&
    (candidate.timeCreated === undefined || typeof candidate.timeCreated === 'number')
  )
}
