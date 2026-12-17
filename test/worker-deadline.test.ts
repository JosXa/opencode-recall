import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { executeNodeWorker, PersistentWorkerPool } from '../src/node-worker-client.js'

test.skipIf(process.platform === 'win32')(
  'a deadline stops the worker and its launcher descendants, even when SIGTERM is ignored',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'recall-deadline-'))
    const pidFile = join(dir, 'child.pid')
    const child = `import {writeFileSync} from 'node:fs'; process.on('SIGTERM',()=>{}); writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); setInterval(()=>{},1000)`
    writeFileSync(
      join(dir, 'node-worker.js'),
      `const {spawn}=require('node:child_process'); process.on('SIGTERM',()=>{}); spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(child)}],{stdio:'inherit'});`,
    )
    try {
      const result = executeNodeWorker(
        dir,
        { kind: 'read', args: { cursor: 'ses_test' } },
        new AbortController().signal,
        1500,
      ).catch((error: unknown) => error)
      await expect.poll(() => existsSync(pidFile)).toBe(true)
      const pid = Number(readFileSync(pidFile, 'utf8'))
      expect(await result).toHaveProperty('message', 'opencode-recall Node worker timed out after 1500 ms')
      await expect.poll(() => running(pid)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('PersistentWorkerPool reuses a persistent worker across sequential requests and disposes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-pool-'))
  writeFileSync(
    join(dir, 'node-worker.js'),
    `const readline = require('node:readline');
     let calls = 0;
     const rl = readline.createInterface({ input: process.stdin });
     rl.on('line', (line) => {
       calls += 1;
       process.stdout.write(JSON.stringify({ ok: true, data: String(process.pid) + ':' + String(calls) }) + '\\n');
     });`,
  )
  const pool = new PersistentWorkerPool(dir, 1)
  try {
    const first = await pool.execute(
      { kind: 'read', args: { cursor: 'ses_a' } },
      new AbortController().signal,
    )
    const second = await pool.execute(
      { kind: 'read', args: { cursor: 'ses_b' } },
      new AbortController().signal,
    )
    const [pid1, count1] = first.split(':')
    const [pid2, count2] = second.split(':')
    expect(pid1).toBe(pid2)
    expect(count1).toBe('1')
    expect(count2).toBe('2')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
