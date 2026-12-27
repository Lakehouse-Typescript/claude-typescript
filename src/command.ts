import { spawn } from 'node:child_process'

export function runCommand(
  command: string,
  cwd: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'SHELL', 'TZ'])
      env[key] = process.env[key]
    const child = spawn('bash', ['--noprofile', '--norc', '-c', command], {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let text = '',
      timedOut = false,
      truncated = false
    const append = (chunk: string) => {
      const room = 48000 - text.length
      text += chunk.slice(0, room)
      if (chunk.length > room) truncated = true
    }
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', append)
    const kill = () => {
      if (!child.pid) return
      try {
        if (process.platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* The command already exited. */
      }
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeout)
    signal?.addEventListener('abort', kill, { once: true })
    child.on('error', reject)
    child.on('close', (code, reason) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', kill)
      if (signal?.aborted) return reject(signal.reason)
      const status = timedOut ? `Timed out after ${timeout} ms` : `Exit ${code ?? reason}`
      const result = `${status}\n${text}${truncated ? '\n[output truncated]' : ''}`
      if (code !== 0 || timedOut) reject(new Error(result))
      else resolve(result)
    })
  })
}
