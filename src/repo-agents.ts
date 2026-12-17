import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

const MAX_REPO_AGENTS_CHARS = 12_000
const CACHE_TTL_MS = 30_000

interface CacheEntry {
  readonly content: string | undefined
  readonly expiresAt: number
}

interface ExcludedTargets {
  readonly homeDir: string | undefined
  readonly configDirs: readonly string[]
}

const cache = new Map<string, CacheEntry>()

export function clearRepoAgentsCache(): void {
  cache.clear()
}

export function readRepoAgentsMd(directory: string | undefined): string | undefined {
  if (!directory) return undefined
  const now = Date.now()
  const cached = cache.get(directory)
  if (cached !== undefined && cached.expiresAt > now) return cached.content
  const content = loadRepoAgentsMd(directory)
  if (cache.size >= 32) cache.delete(cache.keys().next().value ?? '')
  cache.set(directory, { content, expiresAt: now + CACHE_TTL_MS })
  return content
}

function loadRepoAgentsMd(directory: string): string | undefined {
  const start = safeRealpath(directory)
  if (start === undefined) return undefined
  const nearestToRoot = directoriesUpToGitRoot(start)
  if (nearestToRoot === undefined) return undefined
  const excluded = excludedTargets()
  const seen = new Set<string>()
  const chunks: string[] = []
  let used = 0
  for (const dir of nearestToRoot) {
    const file = join(dir, 'AGENTS.md')
    if (!existsSync(file)) continue
    const realFile = safeRealpath(file)
    if (realFile === undefined || seen.has(realFile) || isExcludedTarget(realFile, excluded))
      continue
    seen.add(realFile)
    const raw = safeReadUtf8(realFile)?.trim()
    if (!raw) continue
    const remaining = MAX_REPO_AGENTS_CHARS - used
    if (remaining <= 0) break
    const chunk = raw.length <= remaining ? raw : `${raw.slice(0, remaining - 1)}…`
    chunks.push(chunk)
    used += chunk.length + 2
  }
  return chunks.length === 0 ? undefined : chunks.reverse().join('\n\n')
}

function directoriesUpToGitRoot(start: string): string[] | undefined {
  const chain: string[] = []
  let current = start
  for (;;) {
    chain.push(current)
    if (existsSync(join(current, '.git'))) return chain
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function excludedTargets(): ExcludedTargets {
  const homeDir = safeRealpath(homedir())
  const dirs = new Set<string>()
  if (homeDir !== undefined) {
    for (const rel of ['.config/opencode', '.config/opencode2']) {
      const candidate = safeRealpath(join(homeDir, rel))
      if (candidate !== undefined) dirs.add(candidate)
    }
  }
  const { OPENCODE_CONFIG_DIR: configDir } = process.env
  if (configDir) {
    const resolved = safeRealpath(configDir)
    if (resolved !== undefined) dirs.add(resolved)
  }
  return { homeDir, configDirs: [...dirs] }
}

function isExcludedTarget(realFile: string, excluded: ExcludedTargets): boolean {
  const dir = dirname(realFile)
  if (excluded.homeDir !== undefined && dir === excluded.homeDir) return true
  return excluded.configDirs.some(
    (root) => realFile === root || realFile.startsWith(`${root}${sep}`),
  )
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(resolve(path))
  } catch {
    return undefined
  }
}

function safeReadUtf8(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return undefined
  }
}
