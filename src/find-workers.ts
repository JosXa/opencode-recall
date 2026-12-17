import type { JudgeConfig } from './config.js'
import type { FindDependencies, FindScanResult, FindSearchResult } from './find.js'
import type { FocusedReadDependencies } from './focus.js'
import type { FocusTranscript } from './focus-transcript.js'
import { executeNodeWorker } from './node-worker-client.js'
import type { SessionDigest } from './passages.js'
import type {
  CurrentSessionScope,
  HistorySearchWorkerArgs,
  SessionScanWorkerArgs,
  SessionScopeContext,
} from './worker-protocol.js'

export type HistoryWorkerDependencies = Pick<
  FindDependencies,
  'search' | 'scan' | 'digest' | 'transcripts'
> &
  Pick<FocusedReadDependencies, 'read'>

export interface HistoryWorkerScope {
  readonly workerDir: string
  readonly context: SessionScopeContext
  readonly currentSession?: CurrentSessionScope | undefined
  readonly directory?: string | undefined
  readonly signal: AbortSignal
  readonly runWorker?: (
    request: Parameters<typeof executeNodeWorker>[1],
    signal: AbortSignal,
  ) => Promise<string>
}

export function historyWorkers(
  judge: JudgeConfig,
  scope: HistoryWorkerScope,
): HistoryWorkerDependencies {
  const worker = (payload: Parameters<typeof executeNodeWorker>[1]) =>
    scope.runWorker === undefined
      ? executeNodeWorker(scope.workerDir, payload, scope.signal)
      : scope.runWorker(payload, scope.signal)
  const context = scope.context
  return {
    search: async (queries, window) => {
      const count = judge.find.searchShards
      const shards = await Promise.all(
        Array.from({ length: count }, async (_, index) => {
          const args = {
            queries,
            shard: { index, count },
            n: judge.find.queryHits,
            maxSearchLimit: judge.find.queryHits,
            excludeSubagents: true,
            directory: scope.directory,
            currentSession: scope.currentSession,
            ...window,
            sync: false,
            format: 'json',
          } as HistorySearchWorkerArgs
          return JSON.parse(await worker({ kind: 'search', args, context })) as FindSearchResult
        }),
      )
      return {
        lists: shards.flatMap((shard) => shard.lists),
        notice: shards.find((shard) => shard.notice !== undefined)?.notice,
      }
    },
    scan: async (window) => {
      const args = {
        ...window,
        directory: scope.directory,
        maxSessions: judge.scan.maxSessions,
        maxInputTokens: judge.scan.maxInputTokens,
        digestChars: judge.scan.digestChars,
        promptSamples: judge.scan.promptSamples,
        sessionsPerDirectory: judge.scan.sessionsPerDirectory,
        excludeDirectories: judge.scan.excludeDirectories,
        currentSession: scope.currentSession,
      } as SessionScanWorkerArgs
      return JSON.parse(await worker({ kind: 'scan-sessions', args, context })) as FindScanResult
    },
    digest: async (sessions, terms) => {
      const args = {
        sessions,
        queries: terms,
        passagesPerSession: judge.find.passagesPerSession,
        passageChars: judge.find.passageChars,
      }
      return JSON.parse(await worker({ kind: 'session-digest', args })) as readonly SessionDigest[]
    },
    transcripts: async (cursors) => {
      const args = { cursors, textChars: judge.focus.textChars, toolChars: judge.focus.toolChars }
      return JSON.parse(
        await worker({ kind: 'focus-transcripts', args }),
      ) as readonly FocusTranscript[]
    },
    read: (cursor) => worker({ kind: 'read', args: { cursor, mode: 'around' } }),
  }
}
