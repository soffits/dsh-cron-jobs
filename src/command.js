import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'

export const MAX_STDOUT_BYTES = 1024 * 1024
export const MAX_STDERR_BYTES = 64 * 1024
export const KILL_GRACE_MS = 5_000

class TailBuffer {
  constructor(limit) {
    this.limit = limit
    this.chunks = []
    this.size = 0
    this.dropped = 0
  }

  push(chunk) {
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size > this.limit) {
      const first = this.chunks[0]
      const excess = this.size - this.limit
      if (first.length <= excess) {
        this.chunks.shift()
        this.size -= first.length
        this.dropped += first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.size -= excess
        this.dropped += excess
      }
    }
  }

  text() {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

export async function runCommand({ command, cwd, timeoutMs, signal, env, input, shells = ['bash', 'sh'] }) {
  const started = Date.now()
  if (cwd !== undefined && !(await isDirectory(cwd))) {
    return {
      ok: false, exitCode: null, signal: null, timedOut: false, aborted: false,
      error: `working directory does not exist: ${cwd}`,
      stdout: '', stderr: '', stdoutDropped: 0, durationMs: Date.now() - started,
    }
  }
  let last
  for (const shell of shells) {
    last = await runWith(shell, { command, cwd, timeoutMs, signal, env, input })
    if (last.spawnMissing !== true) break
  }
  const { spawnMissing, ...result } = last
  return { ...result, durationMs: Date.now() - started }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

function runWith(shell, { command, cwd, timeoutMs, signal, env, input }) {
  return new Promise((resolve) => {
    const stdout = new TailBuffer(MAX_STDOUT_BYTES)
    const stderr = new TailBuffer(MAX_STDERR_BYTES)
    let timedOut = false
    let aborted = false
    let spawnError
    let timer
    let killTimer
    let settled = false

    if (signal?.aborted) {
      resolve(finish({ exitCode: null, signal: null, aborted: true }))
      return
    }

    let child
    try {
      child = spawn(shell, ['-c', command], {
        cwd,
        env: env ?? process.env,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      resolve(finish({ exitCode: null, signal: null, error }))
      return
    }

    const stop = () => {
      killTree(child, 'SIGTERM')
      killTimer = setTimeout(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS)
      killTimer.unref?.()
    }
    const onAbort = () => {
      aborted = true
      stop()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
      timer.unref?.()
    }

    if (input !== undefined) {
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', (error) => {
      spawnError = error
      if (child.pid === undefined) done(null, null)
    })
    child.on('close', (code, sig) => done(code, sig))

    function done(exitCode, sig) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve(finish({ exitCode, signal: sig, error: spawnError }))
    }

    function finish({ exitCode, signal: sig, error, aborted: preAborted }) {
      const wasAborted = aborted || preAborted === true
      return {
        ok: exitCode === 0 && !timedOut && !wasAborted && error === undefined,
        exitCode,
        signal: sig ?? null,
        timedOut,
        aborted: wasAborted,
        ...(error === undefined ? {} : { error: error.message ?? String(error) }),
        spawnMissing: error?.code === 'ENOENT' && child?.pid === undefined,
        stdout: stdout.text(),
        stderr: stderr.text(),
        stdoutDropped: stdout.dropped,
      }
    }
  })
}

function killTree(child, sig) {
  try {
    if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, sig)
    else child.kill(sig)
  } catch {
    try { child.kill(sig) } catch { }
  }
}
