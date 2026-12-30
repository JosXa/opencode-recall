import { Buffer } from 'node:buffer'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import type { HistoryWorkerRequest, HistoryWorkerResponse } from './worker-protocol.js'

const MAX_WORKER_OUTPUT_BYTES = 10 * 1024 * 1024
const ABORT_KILL_GRACE_MS = 500
const DEFAULT_WORKER_TIMEOUT_MS = 120_000
const PERSISTENT_IDLE_MS = 5 * 60_000

interface WorkerCommand {
  readonly command: string
  readonly args: readonly string[]
}

export function executeNodeWorker(
  workerDir: string,
  request: HistoryWorkerRequest,
  signal: AbortSignal,
  timeoutMs: number | false = DEFAULT_WORKER_TIMEOUT_MS,
): Promise<string> {
  if (signal.aborted) return Promise.reject(new Error('opencode-recall Node worker was aborted'))
  const worker = resolveWorkerCommand(workerDir)

  return new Promise((resolve, reject) => {
    const child = spawn(worker.command, worker.args, {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // A version-manager launcher (such as Volta) can spawn the actual Node process.
      // Keep both in one worker-owned group so cancellation also stops its database work.
      detached: process.platform !== 'win32',
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined

    const settle = (result: { readonly value: string } | { readonly error: Error }) => {
      if (settled) {
        return
      }

      settled = true
      signal.removeEventListener('abort', abort)
      if (deadline !== undefined) clearTimeout(deadline)

      if ('error' in result) {
        reject(result.error)
        return
      }

      resolve(result.value)
    }

    const kill = (processSignal: NodeJS.Signals) => {
      if (process.platform === 'win32') {
        child.kill(processSignal)
        return
      }
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, processSignal)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
      }
    }

    const terminate = (error: Error) => {
      kill('SIGTERM')
      // The launcher may exit before a child that ignores SIGTERM; kill the whole group.
      forceKillTimer = setTimeout(() => kill('SIGKILL'), ABORT_KILL_GRACE_MS)
      forceKillTimer.unref()
      settle({ error })
    }
    const abort = () => terminate(new Error('opencode-recall Node worker was aborted'))

    if (timeoutMs !== false) {
      deadline = setTimeout(
        () => terminate(new Error(`opencode-recall Node worker timed out after ${timeoutMs} ms`)),
        timeoutMs,
      )
      deadline.unref()
    }
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', (error) => settle({ error }))
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_WORKER_OUTPUT_BYTES) {
        kill('SIGKILL')
        settle({ error: new Error('opencode-recall Node worker exceeded stdout limit') })
        return
      }

      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes <= MAX_WORKER_OUTPUT_BYTES) {
        stderr.push(chunk)
      }
    })
    child.on('close', (code) => {
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      settle(parseWorkerResult(code, stdout, stderr))
    })
    child.stdin.end(JSON.stringify(request))
  })
}

interface PendingJob {
  readonly request: HistoryWorkerRequest
  readonly signal: AbortSignal
  readonly timeoutMs: number | false
  readonly resolve: (value: string) => void
  readonly reject: (error: Error) => void
}

interface WorkerSlot {
  readonly child: ChildProcess
  busy: boolean
  buffer: string
  stderr: string
  idleTimer: ReturnType<typeof setTimeout> | undefined
  onLine: ((line: string) => void) | undefined
  onExit: ((error: Error) => void) | undefined
}

export class PersistentWorkerPool {
  readonly #workerDir: string
  readonly #maxWorkers: number
  readonly #slots = new Set<WorkerSlot>()
  readonly #queue: PendingJob[] = []
  #disposed = false

  public constructor(workerDir: string, maxWorkers = 2) {
    this.#workerDir = workerDir
    this.#maxWorkers = Math.max(1, maxWorkers)
  }

  public execute(
    request: HistoryWorkerRequest,
    signal: AbortSignal,
    timeoutMs: number | false = DEFAULT_WORKER_TIMEOUT_MS,
  ): Promise<string> {
    if (this.#disposed || signal.aborted) {
      return Promise.reject(new Error('opencode-recall Node worker was aborted'))
    }
    return new Promise((resolve, reject) => {
      const job: PendingJob = { request, signal, timeoutMs, resolve, reject }
      const slot = this.#acquireSlot()
      if (slot !== undefined) {
        this.#dispatch(slot, job)
        return
      }
      const onAbort = () => {
        const index = this.#queue.indexOf(job)
        if (index >= 0) this.#queue.splice(index, 1)
        reject(new Error('opencode-recall Node worker was aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.#queue.push({
        ...job,
        resolve: (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      })
    })
  }

  public dispose(): void {
    this.#disposed = true
    while (this.#queue.length > 0) {
      this.#queue.shift()?.reject(new Error('opencode-recall Node worker was aborted'))
    }
    for (const slot of [...this.#slots]) {
      this.#dropSlot(slot, new Error('opencode-recall Node worker was aborted'))
    }
  }

  #acquireSlot(): WorkerSlot | undefined {
    for (const slot of this.#slots) {
      if (!slot.busy) {
        if (slot.idleTimer !== undefined) {
          clearTimeout(slot.idleTimer)
          slot.idleTimer = undefined
        }
        slot.busy = true
        return slot
      }
    }
    if (this.#slots.size >= this.#maxWorkers) return undefined
    const slot = this.#spawnSlot()
    slot.busy = true
    this.#slots.add(slot)
    return slot
  }

  #spawnSlot(): WorkerSlot {
    const worker = resolveWorkerCommand(this.#workerDir)
    const child = spawn(worker.command, [...worker.args, '--persistent'], {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    child.unref()
    const slot: WorkerSlot = {
      child,
      busy: false,
      buffer: '',
      stderr: '',
      idleTimer: undefined,
      onLine: undefined,
      onExit: undefined,
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      slot.buffer += chunk.toString('utf-8')
      if (Buffer.byteLength(slot.buffer, 'utf-8') > MAX_WORKER_OUTPUT_BYTES) {
        this.#dropSlot(slot, new Error('opencode-recall Node worker exceeded stdout limit'))
        return
      }
      const newline = slot.buffer.indexOf('\n')
      if (newline < 0) return
      const line = slot.buffer.slice(0, newline)
      slot.buffer = slot.buffer.slice(newline + 1)
      slot.onLine?.(line)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (slot.stderr.length < 16_384) slot.stderr += chunk.toString('utf-8')
    })
    child.on('error', (error) => this.#dropSlot(slot, error))
    child.on('close', (code) => {
      const error = new Error(
        nonEmpty(slot.stderr) ?? `opencode-recall persistent Node worker exited ${code}`,
      )
      this.#slots.delete(slot)
      if (slot.idleTimer !== undefined) clearTimeout(slot.idleTimer)
      const onExit = slot.onExit
      slot.onExit = undefined
      slot.onLine = undefined
      onExit?.(error)
      this.#drainQueue()
    })
    return slot
  }

  #dispatch(slot: WorkerSlot, job: PendingJob): void {
    let settled = false
    let deadline: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      job.signal.removeEventListener('abort', onAbort)
      if (deadline !== undefined) clearTimeout(deadline)
      slot.onLine = undefined
      slot.onExit = undefined
    }
    const finish = (outcome: { readonly value: string } | { readonly error: Error }) => {
      if (settled) return
      settled = true
      cleanup()
      if ('error' in outcome) {
        job.reject(outcome.error)
        return
      }
      job.resolve(outcome.value)
    }
    const onAbort = () => {
      const error = new Error('opencode-recall Node worker was aborted')
      this.#dropSlot(slot, error)
      finish({ error })
    }
    if (job.timeoutMs !== false) {
      deadline = setTimeout(() => {
        const error = new Error(`opencode-recall Node worker timed out after ${job.timeoutMs} ms`)
        this.#dropSlot(slot, error)
        finish({ error })
      }, job.timeoutMs)
      deadline.unref()
    }
    job.signal.addEventListener('abort', onAbort, { once: true })
    slot.onExit = (error) => finish({ error })
    slot.onLine = (line) => {
      const parsed = parseWorkerResponse(line)
      slot.busy = false
      if (parsed === undefined) {
        const error = new Error(nonEmpty(slot.stderr) ?? 'Node worker returned invalid JSON')
        this.#dropSlot(slot, error)
        finish({ error })
        return
      }
      if (parsed.ok) {
        finish({ value: parsed.data })
      } else {
        finish({ error: new Error(parsed.error.message) })
      }
      this.#releaseSlot(slot)
    }
    slot.child.stdin?.write(`${JSON.stringify(job.request)}\n`)
  }

  #releaseSlot(slot: WorkerSlot): void {
    if (!this.#slots.has(slot)) return
    const next = this.#queue.shift()
    if (next !== undefined) {
      slot.busy = true
      this.#dispatch(slot, next)
      return
    }
    slot.idleTimer = setTimeout(() => {
      if (!slot.busy) this.#closeGracefully(slot)
    }, PERSISTENT_IDLE_MS)
    slot.idleTimer.unref()
  }

  #drainQueue(): void {
    while (this.#queue.length > 0 && !this.#disposed) {
      const slot = this.#acquireSlot()
      if (slot === undefined) return
      const next = this.#queue.shift()
      if (next === undefined) {
        slot.busy = false
        return
      }
      this.#dispatch(slot, next)
    }
  }

  #closeGracefully(slot: WorkerSlot): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
    this.#slots.delete(slot)
    slot.child.stdin?.end()
  }

  #dropSlot(slot: WorkerSlot, error: Error): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
    this.#slots.delete(slot)
    const onExit = slot.onExit
    slot.onExit = undefined
    slot.onLine = undefined
    killProcessGroup(slot.child, 'SIGTERM')
    const force = setTimeout(() => killProcessGroup(slot.child, 'SIGKILL'), ABORT_KILL_GRACE_MS)
    force.unref()
    onExit?.(error)
    this.#drainQueue()
  }
}

function killProcessGroup(child: ChildProcess, processSignal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    child.kill(processSignal)
    return
  }
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, processSignal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

export class SessionWorkerAbortRegistry {
  readonly #active = new Map<string, Set<AbortController>>()

  run<T>(sessionID: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const controllers = this.#active.get(sessionID) ?? new Set<AbortController>()
    controllers.add(controller)
    this.#active.set(sessionID, controllers)

    return operation(controller.signal).finally(() => {
      controllers.delete(controller)
      if (controllers.size === 0) this.#active.delete(sessionID)
    })
  }

  interrupt(sessionID: string): void {
    for (const controller of this.#active.get(sessionID) ?? []) controller.abort()
  }

  dispose(): void {
    for (const controllers of this.#active.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.#active.clear()
  }
}

export const SESSION_END_EVENTS = [
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.deleted',
] as const

export async function forwardSessionInterruptions(
  events: AsyncIterable<{ type: string; data?: unknown }>,
  workers: SessionWorkerAbortRegistry,
  onSessionEnd: (sessionID: string) => void = () => undefined,
): Promise<void> {
  for await (const event of events) {
    if (!SESSION_END_EVENTS.some((type) => type === event.type)) continue
    const data = event.data
    if (typeof data !== 'object' || data === null || !('sessionID' in data)) continue
    if (typeof data.sessionID !== 'string') continue
    if (event.type === 'session.execution.interrupted') workers.interrupt(data.sessionID)
    onSessionEnd(data.sessionID)
  }
}

export function executeNodeWorkerSync(workerDir: string, request: HistoryWorkerRequest): string {
  const worker = resolveWorkerCommand(workerDir)
  const result = spawnSync(worker.command, worker.args, {
    env: process.env,
    input: JSON.stringify(request),
    maxBuffer: MAX_WORKER_OUTPUT_BYTES,
  })

  if (result.error !== undefined) {
    throw result.error
  }

  const parsed = parseWorkerResult(result.status, [result.stdout], [result.stderr])

  if ('error' in parsed) {
    throw parsed.error
  }

  return parsed.value
}

function resolveWorkerCommand(workerDir: string): WorkerCommand {
  const builtWorkerPath = join(workerDir, 'node-worker.js')

  if (existsSync(builtWorkerPath)) {
    return { command: 'node', args: [builtWorkerPath] }
  }

  const sourceWorkerPath = join(workerDir, 'node-worker.ts')
  if (!existsSync(sourceWorkerPath)) {
    throw new Error(`opencode-recall worker entry not found in ${workerDir}`)
  }

  // Source checkouts need tsx, but resolve it here so Node never searches from the consumer cwd.
  const tsxLoaderPath = createRequire(import.meta.url).resolve('tsx')
  return { command: 'node', args: ['--import', tsxLoaderPath, sourceWorkerPath] }
}

function parseWorkerResult(
  code: number | null,
  stdout: readonly Buffer[],
  stderr: readonly Buffer[],
): { readonly value: string } | { readonly error: Error } {
  const stdoutText = Buffer.concat(stdout).toString('utf-8')
  const stderrText = Buffer.concat(stderr).toString('utf-8')

  if (code !== 0) {
    return {
      error: new Error(
        nonEmpty(stderrText) ?? nonEmpty(stdoutText) ?? `Node worker exited ${code}`,
      ),
    }
  }

  const response = parseWorkerResponse(stdoutText)

  if (response === undefined) {
    return { error: new Error(nonEmpty(stderrText) ?? 'Node worker returned invalid JSON') }
  }

  if (!response.ok) {
    return { error: new Error(response.error.message) }
  }

  return { value: response.data }
}

function parseWorkerResponse(value: string): HistoryWorkerResponse | undefined {
  try {
    const parsed = JSON.parse(value) as unknown
    return isHistoryWorkerResponse(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isHistoryWorkerResponse(value: unknown): value is HistoryWorkerResponse {
  if (!isHistoryWorkerResponseShape(value) || typeof value.ok !== 'boolean') {
    return false
  }

  if (value.ok) {
    return typeof value.data === 'string'
  }

  const error = value.error
  return isHistoryWorkerErrorShape(error) && typeof error.message === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isHistoryWorkerResponseShape(value: unknown): value is {
  readonly ok?: unknown
  readonly data?: unknown
  readonly error?: unknown
} {
  return isRecord(value)
}

function isHistoryWorkerErrorShape(value: unknown): value is { readonly message?: unknown } {
  return isRecord(value)
}

function nonEmpty(value: string): string | undefined {
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}
