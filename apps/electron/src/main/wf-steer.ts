import { execFile } from 'node:child_process'

export type WfSteerResult = {
  ok: boolean
  exitCode: number | null
  error?: string
}

export type WfSteerOptions = {
  /** Path to the `wf` executable. */
  binary: string
  card: string
  text: string
  timeoutMs?: number
}

/**
 * Insert a message into the card's running session without stopping it.
 * Exit code 3 means wf itself says this session cannot be steered, so the
 * caller must fall back to stop + resume.
 */
export function runWfSteer(options: WfSteerOptions): Promise<WfSteerResult> {
  const { binary, card, text, timeoutMs = 20000 } = options
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: WfSteerResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const child = execFile(
      binary,
      ['steer', card, '--msg', '-'],
      { timeout: timeoutMs },
      (error, _stdout, stderr) => {
        const exitCode = error === null ? 0 : typeof error.code === 'number' ? error.code : null
        if (exitCode === 0) {
          finish({ ok: true, exitCode })
          return
        }
        const message = String(stderr || (error instanceof Error ? error.message : '')).trim()
        finish({ ok: false, exitCode, error: message })
      }
    )
    const stdin = child.stdin
    if (stdin) {
      // wf may refuse before draining stdin (exit 3), which turns the pending
      // write into EPIPE. The exit code is the answer; the write is best effort.
      stdin.on('error', () => {})
      stdin.end(text)
    }
  })
}
