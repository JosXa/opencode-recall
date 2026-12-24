import type { SourceOptions } from './sources.js'

export type CurrentSessionScope = 'exclude' | 'include' | 'only'

export interface SessionScopeContext {
  readonly sessionID: string
  readonly recallSessionID?: string | undefined
}

export interface HistorySearchWorkerArgs extends SourceOptions {
  readonly excludeSubagents?: boolean | undefined
  readonly q?: string | undefined
  readonly queries?: readonly string[] | undefined
  readonly shard?: { readonly index: number; readonly count: number } | undefined
  readonly n?: number | undefined
  readonly maxSearchLimit?: number | undefined
  readonly directory?: string | undefined
  readonly currentSession?: CurrentSessionScope | undefined
  readonly excludeSessionId?: string | undefined
  readonly after?: string | undefined
  readonly before?: string | undefined
  readonly withinDays?: number | undefined
  readonly historyDbPath?: string | undefined
  readonly sidecarDbPath?: string | undefined
  readonly semantic?: boolean | undefined
  readonly lexical?: boolean | undefined
  readonly sync?: boolean | undefined
  readonly format?: 'text' | 'json' | undefined
}

export interface HistoryReadWorkerArgs extends SourceOptions {
  readonly cursor?: string | undefined
  readonly mode?: string | undefined
  readonly n?: number | undefined
  readonly historyDbPath?: string | undefined
}

export interface SessionIndexWorkerArgs extends SourceOptions {
  readonly excludeSubagents?: boolean | undefined
  readonly n?: number | undefined
  readonly title?: string | undefined
  readonly directory?: string | undefined
  readonly currentSession?: CurrentSessionScope | undefined
  readonly excludeSessionId?: string | undefined
  readonly after?: string | undefined
  readonly before?: string | undefined
  readonly historyDbPath?: string | undefined
  readonly format?: 'text' | 'json' | undefined
}

export interface SessionSaveWorkerArgs extends SourceOptions {
  readonly cursor?: string | undefined
  readonly path?: string | undefined
  readonly format?: 'chatml' | 'markdown' | 'jsonl' | undefined
  readonly historyDbPath?: string | undefined
}

export interface SessionDigestWorkerArgs extends SourceOptions {
  readonly sessions: readonly SessionDigestTarget[]
  readonly queries: readonly string[]
  readonly passagesPerSession: number
  readonly passageChars: number
}

export interface SessionDigestTarget {
  readonly cursor: string
  readonly hitPartIds: readonly string[]
}

export interface SessionScanWorkerArgs extends SourceOptions {
  readonly after?: string | undefined
  readonly before?: string | undefined
  readonly withinDays?: number | undefined
  readonly directory?: string | undefined
  readonly maxSessions: number
  readonly maxInputTokens: number
  readonly digestChars: number
  readonly promptSamples: number
  readonly sessionsPerDirectory: number
  readonly excludeDirectories: readonly string[]
  readonly currentSession?: CurrentSessionScope | undefined
}

export interface FocusTranscriptsWorkerArgs extends SourceOptions {
  readonly cursors: readonly string[]
  readonly textChars: number
  readonly toolChars: number
}

export interface SerializedPromptEmbeddings {
  readonly model: string
  readonly userQueries: readonly string[]
  readonly userVectors: readonly (readonly number[])[]
  readonly situationQueries: readonly string[]
  readonly situationVectors: readonly (readonly number[])[]
}

export interface PromptExamplesWorkerArgs extends SourceOptions {
  readonly prefix: string
  readonly directory?: string | undefined
  readonly situation?: string | undefined
  readonly sync?: boolean
  readonly phase?: 'embed' | 'candidates'
  readonly shard?: { readonly index: number; readonly count: number }
  readonly lanes?: readonly ('user' | 'assistant' | 'lexical')[]
  readonly embeddings?: SerializedPromptEmbeddings
  readonly reuseSituation?: {
    readonly queries: readonly string[]
    readonly vectors: readonly (readonly number[])[]
  }
}

export type HistoryWorkerRequest =
  | {
      readonly kind: 'scan-sessions'
      readonly args: SessionScanWorkerArgs
      readonly context: SessionScopeContext
    }
  | {
      readonly kind: 'focus-transcripts'
      readonly args: FocusTranscriptsWorkerArgs
    }
  | {
      readonly kind: 'sync-lexical'
      readonly args: SourceOptions
    }
  | {
      readonly kind: 'warm'
      readonly args: SourceOptions
    }
  | {
      readonly kind: 'warm-chunks'
      readonly args: SourceOptions
    }
  | {
      readonly kind: 'session-digest'
      readonly args: SessionDigestWorkerArgs
    }
  | {
      readonly kind: 'prompt-examples'
      readonly args: PromptExamplesWorkerArgs
      readonly context: { readonly sessionID: string }
    }
  | {
      readonly kind: 'search'
      readonly args: HistorySearchWorkerArgs
      readonly context: SessionScopeContext
    }
  | {
      readonly kind: 'session-index'
      readonly args: SessionIndexWorkerArgs
      readonly context: SessionScopeContext
    }
  | {
      readonly kind: 'session-save'
      readonly args: SessionSaveWorkerArgs
      readonly context: {
        readonly directory: string
      }
    }
  | {
      readonly kind: 'read'
      readonly args: HistoryReadWorkerArgs
    }
  | {
      readonly kind: 'read-window'
      readonly args: HistoryReadWorkerArgs
    }

export type HistoryWorkerResponse =
  | {
      readonly ok: true
      readonly data: string
    }
  | {
      readonly ok: false
      readonly error: {
        readonly message: string
      }
    }
