import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const DEFAULT_OPENCODE_DATA_DIR_RELATIVE = '.local/share/opencode'
const DEFAULT_OPENCODE_DB_FILENAME = 'opencode.db'
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'
const DEFAULT_EMBED_MODEL = 'all-minilm'
const CONFIG_FILENAME_PRIMARY = 'recall.jsonc'
const CONFIG_FILENAME_FALLBACK = 'recall.json'

export interface RecallSource {
  readonly id: string
  readonly path: string
  readonly indexPath?: string | undefined
}

export interface RecallConfig {
  readonly database: {
    readonly path: string
    readonly indexPath: string
    readonly legacyPath?: string | undefined
    readonly sources?: readonly RecallSource[] | undefined
  }
  readonly embeddings: {
    readonly ollamaUrl: string
    readonly model: string
  }
  readonly judge?: JudgeConfig | undefined
}

export interface JudgeModel {
  readonly providerID: string
  readonly id: string
}

export interface JudgeConfig {
  readonly model: JudgeModel
  readonly models: readonly JudgeModel[]
  readonly maxRunTokens: number
  readonly timeoutMs: number
  readonly find: FindSettings
  readonly scan: ScanSettings
  readonly focus: FocusSettings
}

export interface FindSettings {
  readonly queryHits: number
  readonly candidateSessions: number
  readonly carriedSessions: number
  readonly passagesPerSession: number
  readonly passageChars: number
  readonly judgePack: number
  readonly maxSessions: number
  readonly maxPassagesPerSession: number
  readonly sessionThreshold: number
  readonly passageThreshold: number
  readonly outputChars: number
  readonly concurrency: number
  readonly searchShards: number
  readonly weakMatch: number
  readonly partialMatch: number
  readonly pickMargin: number
  readonly pickSessions: number
}

export interface ScanSettings {
  readonly maxSessions: number
  readonly maxInputTokens: number
  readonly pack: number
  readonly candidates: number
  readonly minProbability: number
  readonly fallbackDays: number
  readonly digestChars: number
  readonly promptSamples: number
  readonly sessionsPerDirectory: number
  readonly excludeDirectories: readonly string[]
}

export interface FocusSettings {
  readonly sessions: number
  readonly segmentTokens: number
  readonly windowTokens: number
  readonly maxScanTokens: number
  readonly readScanTokens: number
  readonly minScore: number
  readonly segmentsPerSession: number
  readonly segmentChars: number
  readonly textChars: number
  readonly toolChars: number
  readonly topSegments: number
  readonly topNeighbours: number
  readonly topSegmentChars: number
}

export const DEFAULT_FIND_SETTINGS: FindSettings = {
  queryHits: 40,
  candidateSessions: 24,
  carriedSessions: 6,
  passagesPerSession: 6,
  passageChars: 600,
  judgePack: 6,
  maxSessions: 6,
  maxPassagesPerSession: 3,
  sessionThreshold: 0.5,
  passageThreshold: 0.5,
  outputChars: 16_000,
  concurrency: 24,
  searchShards: 2,
  weakMatch: 0.5,
  partialMatch: 0.7,
  pickMargin: 0.1,
  pickSessions: 3,
}

export const DEFAULT_SCAN_SETTINGS: ScanSettings = {
  maxSessions: 1_000,
  maxInputTokens: 300_000,
  pack: 40,
  candidates: 12,
  minProbability: 0.2,
  fallbackDays: 14,
  digestChars: 700,
  promptSamples: 4,
  sessionsPerDirectory: 40,
  excludeDirectories: ['/shepherd/topic-agent/', '/oca/jobs/'],
}

export const DEFAULT_FOCUS_SETTINGS: FocusSettings = {
  sessions: 3,
  segmentTokens: 1_000,
  windowTokens: 24_000,
  maxScanTokens: 36_000,
  readScanTokens: 120_000,
  minScore: 0.5,
  segmentsPerSession: 2,
  segmentChars: 2_200,
  textChars: 4_000,
  toolChars: 800,
  topSegments: 4,
  topNeighbours: 1,
  topSegmentChars: 5_000,
}

export const DEFAULT_MAX_RUN_TOKENS = 1_500_000
export const DEFAULT_JUDGE_TIMEOUT_MS = 15_000

interface RawConfig {
  readonly database?: {
    readonly path?: string
    readonly indexPath?: string
    readonly legacyPath?: string
    readonly sources?: readonly RecallSource[]
  }
  readonly embeddings?: {
    readonly ollamaUrl?: string
    readonly model?: string
  }
  readonly judge?: {
    readonly model?: string | readonly string[]
    readonly maxRunTokens?: number
    readonly timeoutMs?: number
    readonly find?: Partial<FindSettings>
    readonly scan?: Partial<ScanSettings>
    readonly focus?: Partial<FocusSettings>
  }
}

/**
 * Loads recall config with this resolution order (lowest to highest precedence):
 *
 *   1. Built-in defaults
 *   2. <opencode-config>/recall.jsonc (auto-created on first load)
 *   3. Environment variables (OPENCODE_DB_PATH, OPENCODE_RECALL_*)
 *
 * The file is the canonical surface. Env vars stay supported so CI / MCP /
 * sandbox runners can override without writing to disk.
 */
export function loadConfig(): RecallConfig {
  const defaults = defaultConfig()
  ensureGlobalConfigExists()
  const fileConfig = readConfigFile()
  const merged = mergeConfig(defaults, fileConfig)
  return applyEnvOverrides(merged)
}

export function getConfigFilePath(): string {
  return join(openCodeConfigDir(), CONFIG_FILENAME_PRIMARY)
}

function defaultConfig(): RecallConfig {
  const dataDir = openCodeDataDir()
  const { OPENCODE_DB } = process.env
  const hostDatabase = nonEmptyString(OPENCODE_DB) ?? DEFAULT_OPENCODE_DB_FILENAME
  return {
    database: {
      path: isAbsolute(hostDatabase) ? hostDatabase : join(dataDir, hostDatabase),
      indexPath: defaultIndexPath(
        isAbsolute(hostDatabase) ? hostDatabase : join(dataDir, hostDatabase),
      ),
    },
    embeddings: {
      ollamaUrl: DEFAULT_OLLAMA_URL,
      model: DEFAULT_EMBED_MODEL,
    },
  }
}

export function hostDatabasePath(): string {
  const { OPENCODE_DB } = process.env
  const value = nonEmptyString(OPENCODE_DB) ?? DEFAULT_OPENCODE_DB_FILENAME
  return canonicalPath(isAbsolute(value) ? value : join(openCodeDataDir(), value))
}

function readConfigFile(): RawConfig {
  const configDir = openCodeConfigDir()
  const primaryPath = join(configDir, CONFIG_FILENAME_PRIMARY)
  const fallbackPath = join(configDir, CONFIG_FILENAME_FALLBACK)

  const path = existsSync(primaryPath)
    ? primaryPath
    : existsSync(fallbackPath)
      ? fallbackPath
      : undefined

  if (path === undefined) {
    return {}
  }

  const raw = readFileSync(path, 'utf-8')
  return parseJsonc(raw, path)
}

function ensureGlobalConfigExists(): void {
  const configDir = openCodeConfigDir()
  const primaryPath = join(configDir, CONFIG_FILENAME_PRIMARY)
  const fallbackPath = join(configDir, CONFIG_FILENAME_FALLBACK)

  if (existsSync(primaryPath) || existsSync(fallbackPath)) {
    return
  }

  mkdirSync(configDir, { recursive: true })
  writeFileSync(primaryPath, DEFAULT_CONFIG_CONTENT, 'utf-8')
}

function mergeConfig(base: RecallConfig, raw: RawConfig): RecallConfig {
  const legacyPath = expandPath(raw.database?.legacyPath)
  const path = expandPath(raw.database?.path) ?? base.database.path
  return {
    database: {
      path,
      indexPath: expandPath(raw.database?.indexPath) ?? defaultIndexPath(path),
      ...(raw.database?.sources === undefined ? {} : { sources: raw.database.sources }),
      ...(legacyPath === undefined ? {} : { legacyPath }),
    },
    embeddings: {
      ollamaUrl: nonEmptyString(raw.embeddings?.ollamaUrl) ?? base.embeddings.ollamaUrl,
      model: nonEmptyString(raw.embeddings?.model) ?? base.embeddings.model,
    },
    ...judgeConfig(raw.judge),
  }
}

export function loadJudgeConfig(): JudgeConfig | undefined {
  return judgeConfig(readConfigFile().judge).judge
}

export function judgeConfig(raw: RawConfig['judge']): { readonly judge?: JudgeConfig } {
  const models = [raw?.model ?? []].flat().flatMap(judgeModel)
  const [model] = models
  if (model === undefined) return {}
  return {
    judge: {
      model,
      models,
      maxRunTokens: raw?.maxRunTokens ?? DEFAULT_MAX_RUN_TOKENS,
      timeoutMs: raw?.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS,
      find: { ...DEFAULT_FIND_SETTINGS, ...raw?.find },
      scan: { ...DEFAULT_SCAN_SETTINGS, ...raw?.scan },
      focus: { ...DEFAULT_FOCUS_SETTINGS, ...raw?.focus },
    },
  }
}

export function availableJudge(
  judge: JudgeConfig | undefined,
  isAvailable: (model: JudgeModel) => boolean,
): JudgeConfig | undefined {
  const model = judge?.models.find(isAvailable)
  return judge === undefined || model === undefined ? undefined : { ...judge, model }
}

function judgeModel(value: string): JudgeModel[] {
  const model = nonEmptyString(value)
  const separator = model?.indexOf('/') ?? -1
  if (model === undefined || separator <= 0 || separator === model.length - 1) return []
  return [{ providerID: model.slice(0, separator), id: model.slice(separator + 1) }]
}

function applyEnvOverrides(config: RecallConfig): RecallConfig {
  const {
    OPENCODE_DB_PATH,
    OPENCODE_RECALL_DB_PATH,
    OPENCODE_RECALL_EMBED_MODEL,
    OPENCODE_RECALL_OLLAMA_URL,
  } = process.env
  const sourcePath = expandPath(OPENCODE_DB_PATH)
  return {
    ...config,
    database: {
      ...config.database,
      path: sourcePath ?? config.database.path,
      indexPath:
        expandPath(OPENCODE_RECALL_DB_PATH) ??
        (sourcePath === undefined ? config.database.indexPath : defaultIndexPath(sourcePath)),
      ...((nonEmptyString(OPENCODE_DB_PATH) ?? nonEmptyString(OPENCODE_RECALL_DB_PATH)) ===
      undefined
        ? {}
        : { sources: undefined, legacyPath: undefined }),
    },
    embeddings: {
      ollamaUrl: nonEmptyString(OPENCODE_RECALL_OLLAMA_URL) ?? config.embeddings.ollamaUrl,
      model: nonEmptyString(OPENCODE_RECALL_EMBED_MODEL) ?? config.embeddings.model,
    },
  }
}

function openCodeConfigDir(): string {
  const { OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME } = process.env
  const configured = nonEmptyString(OPENCODE_CONFIG_DIR)
  if (configured !== undefined) {
    return configured
  }

  const xdgConfigHome = nonEmptyString(XDG_CONFIG_HOME)
  const configHome = xdgConfigHome ?? join(homedirOrThrow(), '.config')

  return join(configHome, 'opencode')
}

function openCodeDataDir(): string {
  const { XDG_DATA_HOME } = process.env
  const dataHome = nonEmptyString(XDG_DATA_HOME)
  if (dataHome !== undefined) {
    return join(dataHome, 'opencode')
  }

  return join(homedirOrThrow(), DEFAULT_OPENCODE_DATA_DIR_RELATIVE)
}

function homedirOrThrow(): string {
  const home = homedir()
  if (home.length === 0) {
    throw new Error('Cannot resolve recall config: no home directory available')
  }

  return home
}

export function expandPath(value: string | undefined): string | undefined {
  const trimmed = nonEmptyString(value)
  if (trimmed === undefined) {
    return undefined
  }

  if (trimmed === '~') {
    return homedirOrThrow()
  }

  if (trimmed.startsWith('~/')) {
    return join(homedirOrThrow(), trimmed.slice(2))
  }

  return trimmed
}

/** Resolve existing ancestors too, so a not-yet-created index behind a symlink has one identity. */
export function canonicalPath(path: string): string {
  const absolute = resolve(expandPath(path) ?? path)
  if (existsSync(absolute)) return realpathSync(absolute)
  return join(canonicalPath(dirname(absolute)), basename(absolute))
}

export function defaultIndexPath(sourcePath: string): string {
  const identity = createHash('sha256').update(canonicalPath(sourcePath)).digest('hex').slice(0, 20)
  return join(openCodeDataDir(), `opencode-recall-${identity}.db`)
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined
  }

  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * Strips simple JSONC comments and trailing commas, then JSON.parse.
 * Good enough for this small config file; if recall ever needs full JSONC
 * fidelity, swap this for jsonc-parser.
 */
function parseJsonc(input: string, sourcePath: string): RawConfig {
  const stripped = stripJsoncComments(input)
  const withoutTrailingCommas = stripped.replace(/,\s*([}\]])/g, '$1')

  try {
    const parsed = JSON.parse(withoutTrailingCommas) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RawConfig
    }
    return {}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse recall config at ${sourcePath}: ${message}`)
  }
}

function stripJsoncComments(input: string): string {
  return input.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const DEFAULT_CONFIG_CONTENT = `{
  // JSON Schema for editor autocompletion.
  "$schema": "https://raw.githubusercontent.com/JosXa/opencode-recall/main/schema/config.schema.json",

  // Database locations.
  "database": {
    // OpenCode session database. Opened read-only; recall never writes here.
    // Default: ~/.local/share/opencode/opencode.db
    // "path": "~/.local/share/opencode/opencode.db",

    // Sidecar embedding index. Safe to delete; rebuilt on next search.
    // Default: opencode-recall-<source-path-hash>.db in the OpenCode data directory.
    // "indexPath": "~/.local/share/opencode/opencode-recall-index.db"
  },

  // Embedding backend (Ollama). The plugin starts \`ollama serve\` and pulls
  // the model on first use if needed; you usually do not need to touch this.
  "embeddings": {
    // Ollama base URL.
    // Default: http://127.0.0.1:11434
    // "ollamaUrl": "http://127.0.0.1:11434",

    // Embedding model. Try "mxbai-embed-large" for higher quality at the cost
    // of speed and memory. Run \`pnpm run eval:embeddings\` to compare models
    // against the regression cases in docs/real-history-regressions.md.
    // Default: all-minilm
    // "model": "all-minilm"
  }

  // Decision model for the one-call history_find tool. Unset keeps it disabled.
  // "judge": { "model": "typesafe-ai/jev-latest" }
}
`
