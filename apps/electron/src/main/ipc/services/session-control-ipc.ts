import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { shell } from 'electron'
import { getIpcContext, IpcMethod, IpcService } from 'electron-ipc-decorator'
import { IPC_PUSH_CHANNELS, type SessionControlSendInput } from '@lody/shared/electron-ipc'
import type { LocalSessionControlRequest } from '@lody/shared/message'
import { getIpcServiceDeps } from '../ipc-service-deps'
import {
  defaultNativeSessionRoots,
  readNativeSessionLive,
  type NativeSessionKind
} from '../../../../../../packages/components/src/components/sessions/wf-native-session-live-file'
import { runWfSteer } from '../../wf-steer'

const execFileAsync = promisify(execFile)
const WF_CARD_ID_RE = /^[A-Za-z0-9._-]+$/
const MAX_SMYW_HTML_BYTES = 5 * 1024 * 1024
const SENSITIVE_PATH_RE = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.config|Keychains)(?:[\\/]|$)/i

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return null
  }
}

function getSmywExampleRoots(home: string): string[] {
  const roots = [
    path.join(home, '.agents', 'skills', 'smyw', 'examples'),
    path.join(home, 'src', 'show-me-you-want-skill', 'skills', 'smyw', 'examples')
  ]
  const resolved: string[] = []
  for (const r of roots) {
    const real = safeRealpath(r)
    if (real && !resolved.includes(real)) resolved.push(real)
  }
  return resolved
}

function isAllowedSmywHtmlPath(realPath: string, home: string): boolean {
  if (!realPath.toLowerCase().endsWith('.html')) return false
  if (SENSITIVE_PATH_RE.test(realPath)) return false
  const realHome = safeRealpath(home) ?? home
  if (!realPath.startsWith(realHome + path.sep)) return false
  const wfRuns = safeRealpath(path.join(home, 'wf', 'runs')) ?? path.join(realHome, 'wf', 'runs')
  if (realPath.startsWith(wfRuns + path.sep)) return true
  for (const exRoot of getSmywExampleRoots(home)) {
    if (realPath.startsWith(exRoot + path.sep)) return true
  }
  return realPath.includes(`${path.sep}.smyw${path.sep}`)
}

export type SmywPreviewCandidate = {
  path: string
  label: string
  source: 'workspace' | 'wf' | 'example'
  mtimeMs: number
}

function collectSmywDir(
  dir: string,
  source: 'workspace' | 'wf' | 'example',
  labelPrefix: string,
  out: SmywPreviewCandidate[],
  seenReal: Set<string>,
  home: string
) {
  const pushFile = (candidate: string, label: string) => {
    const real = safeRealpath(candidate)
    if (!real || seenReal.has(real) || !isAllowedSmywHtmlPath(real, home)) return
    try {
      const st = fs.statSync(real)
      if (!st.isFile() || st.size > MAX_SMYW_HTML_BYTES) return
      seenReal.add(real)
      out.push({ path: real, label, source, mtimeMs: st.mtimeMs })
    } catch {
      // ignore missing/unreadable
    }
  }

  pushFile(path.join(dir, 'preview.html'), labelPrefix)
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      pushFile(path.join(dir, ent.name, 'preview.html'), `${labelPrefix} · ${ent.name}`)
    }
  } catch {
    // ignore missing dir
  }
}

export class SessionControlIpc extends IpcService {
  static override readonly groupName = 'sessionControl'

  @IpcMethod()
  async send(payload: SessionControlSendInput) {
    if (!payload || typeof payload !== 'object') {
      return { ok: false as const, error: 'invalid_request' }
    }
    const { requestId, message } = payload
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) {
      return { ok: false as const, error: 'invalid_request' }
    }
    const { event } = getIpcContext()
    return await getIpcServiceDeps().cliService.sendLocalSessionControl(
      message as LocalSessionControlRequest,
      {
        onResponse: (response) => {
          if (event.sender.isDestroyed()) return
          event.sender.send(IPC_PUSH_CHANNELS.sessionControlResponse, {
            requestId,
            response
          })
        }
      }
    )
  }

  @IpcMethod()
  async wfSteer(payload: { card?: string; text?: string }) {
    const card = typeof payload?.card === 'string' ? payload.card.trim() : ''
    if (!card || !WF_CARD_ID_RE.test(card)) {
      return { ok: false as const, exitCode: null, error: 'invalid_card' }
    }
    const text = typeof payload?.text === 'string' ? payload.text : ''
    if (!text.trim()) {
      return { ok: false as const, exitCode: null, error: 'empty_text' }
    }
    const home = os.homedir()
    return await runWfSteer({ binary: path.join(home, 'wf', 'bin', 'wf'), card, text })
  }

  @IpcMethod()
  async wfTakeover(payload: { card?: string; sessionId?: string }) {
    const card = typeof payload?.card === 'string' ? payload.card.trim() : ''
    if (!card || !WF_CARD_ID_RE.test(card)) {
      return { ok: false as const, error: 'invalid_card' }
    }
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const home = os.homedir()
    const statePath = path.join(home, 'wf', 'runs', card, 'state.json')
    let status = ''
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { status?: unknown }
      if (typeof parsed.status === 'string') status = parsed.status
    } catch {
      status = ''
    }

    let stopped = false
    if (status === 'running' || status === 'queued' || status === 'waiting') {
      try {
        await execFileAsync(path.join(home, 'wf', 'bin', 'wf'), ['stop', card], {
          timeout: 15000
        })
        stopped = true
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        return { ok: false as const, error: msg }
      }
    }

    try {
      const takeoverPath = path.join(home, 'wf-lody', 'takeover.json')
      fs.mkdirSync(path.dirname(takeoverPath), { recursive: true })
      let current: Record<string, { at: number; sessionId: string }> = {}
      try {
        const raw = JSON.parse(fs.readFileSync(takeoverPath, 'utf8'))
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          current = raw as Record<string, { at: number; sessionId: string }>
        }
      } catch {
        current = {}
      }
      current[card] = { at: Date.now(), sessionId }
      const tmpPath = `${takeoverPath}.tmp`
      fs.writeFileSync(tmpPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
      fs.renameSync(tmpPath, takeoverPath)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false as const, error: `takeover_write_failed: ${msg}` }
    }

    return { ok: true as const, stopped }
  }

  @IpcMethod()
  async readLocalPreviewHtml(payload: { filePath?: string }) {
    const rawPath = typeof payload?.filePath === 'string' ? payload.filePath.trim() : ''
    if (!rawPath) {
      return { ok: false as const, error: 'missing_path' }
    }
    const home = os.homedir()
    const expanded = rawPath.startsWith('~/') ? path.join(home, rawPath.slice(2)) : rawPath
    const real = safeRealpath(expanded)
    if (!real || !isAllowedSmywHtmlPath(real, home)) {
      return { ok: false as const, error: 'path_not_allowed' }
    }
    try {
      const st = fs.statSync(real)
      if (!st.isFile()) return { ok: false as const, error: 'not_a_file' }
      if (st.size > MAX_SMYW_HTML_BYTES) return { ok: false as const, error: 'file_too_large' }
      const html = fs.readFileSync(real, 'utf8')
      return { ok: true as const, html, filePath: real, mtimeMs: st.mtimeMs }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false as const, error: msg }
    }
  }

  @IpcMethod()
  async findSmywPreviews(payload: { cwd?: string; card?: string; previewHint?: string }) {
    const home = os.homedir()
    const items: SmywPreviewCandidate[] = []
    const seenReal = new Set<string>()

    const hint = typeof payload?.previewHint === 'string' ? payload.previewHint.trim() : ''
    if (hint) {
      const real = safeRealpath(hint)
      if (real && isAllowedSmywHtmlPath(real, home)) {
        try {
          const st = fs.statSync(real)
          if (st.isFile() && st.size <= MAX_SMYW_HTML_BYTES) {
            seenReal.add(real)
            items.push({ path: real, label: '当前卡原型', source: 'wf', mtimeMs: st.mtimeMs })
          }
        } catch {
          // ignore
        }
      }
    }

    const card = typeof payload?.card === 'string' ? payload.card.trim() : ''
    if (card && WF_CARD_ID_RE.test(card)) {
      const scratchDir = path.join(home, 'wf', 'runs', card, 'scratch')
      collectSmywDir(scratchDir, 'wf', `${card} 探讨原型`, items, seenReal, home)
      collectSmywDir(path.join(scratchDir, '.smyw'), 'wf', `${card} 原型`, items, seenReal, home)
    }

    const cwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : ''
    if (cwd) {
      collectSmywDir(path.join(cwd, '.smyw'), 'workspace', '工作区原型', items, seenReal, home)
    }

    const exampleLabels: Record<string, string> = {
      'helpdesk-ai': '示例 · 客服工作台 AI 回复',
      'base-ui': '示例 · 团队设置全组件',
      'task-tags': '示例 · 多页面任务标签'
    }
    for (const exRoot of getSmywExampleRoots(home)) {
      for (const name of ['helpdesk-ai', 'base-ui', 'task-tags']) {
        const candidate = path.join(exRoot, name, 'preview.html')
        const real = safeRealpath(candidate)
        if (!real || seenReal.has(real) || !isAllowedSmywHtmlPath(real, home)) continue
        try {
          const st = fs.statSync(real)
          if (!st.isFile()) continue
          seenReal.add(real)
          items.push({
            path: real,
            label: exampleLabels[name] ?? `示例 · ${name}`,
            source: 'example',
            mtimeMs: st.mtimeMs
          })
        } catch {
          // ignore
        }
      }
    }

    items.sort((a, b) => {
      if ((a.source === 'example') !== (b.source === 'example')) {
        return a.source === 'example' ? 1 : -1
      }
      if (a.source === 'example') return 0
      return b.mtimeMs - a.mtimeMs
    })

    return { ok: true as const, items }
  }

  @IpcMethod()
  async openLocalPreviewInBrowser(payload: { filePath?: string }) {
    const rawPath = typeof payload?.filePath === 'string' ? payload.filePath.trim() : ''
    if (!rawPath) return { ok: false as const, error: 'missing_path' }
    const home = os.homedir()
    const expanded = rawPath.startsWith('~/') ? path.join(home, rawPath.slice(2)) : rawPath
    const real = safeRealpath(expanded)
    if (!real || !isAllowedSmywHtmlPath(real, home)) {
      return { ok: false as const, error: 'path_not_allowed' }
    }
    const errMsg = await shell.openPath(real)
    return errMsg ? { ok: false as const, error: errMsg } : { ok: true as const }
  }

  @IpcMethod()
  async readNativeSessionLive(payload: {
    kind?: string
    sessionId?: string
    card?: string
    offset?: number
    waitMs?: number
  }) {
    const kind = payload?.kind === 'codex' || payload?.kind === 'grok' ? payload.kind : null
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    if (!kind || !sessionId) return { ok: false as const, error: 'invalid_request' }
    const offset =
      typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0
        ? payload.offset
        : 0
    const requested = typeof payload.waitMs === 'number' ? payload.waitMs : 8000
    const waitMs = Math.max(0, Math.min(20_000, requested))
    const home = os.homedir()
    const roots = nativeSessionRoots(home, kind)
    const cardStatus = readWfCardStatus(payload.card, home)
    const snap = await readNativeSessionLive({
      kind,
      sessionId,
      roots,
      cursor: { offset, entries: [] },
      cardStatus,
      waitMs,
      waitForGrowth: waitMs > 0 ? waitForNativeSessionGrowth : undefined
    })
    return {
      ok: true as const,
      missing: snap.missing,
      reset: snap.reset,
      offset: snap.cursor.offset,
      added: snap.added,
      entries: snap.reset ? snap.cursor.entries : snap.added,
      cardStatus: snap.cardStatus,
      filePath: snap.filePath
    }
  }
}

function nativeSessionRoots(home: string, kind: NativeSessionKind): string[] {
  const defaults = defaultNativeSessionRoots(home)
  const roots = [kind === 'codex' ? defaults.codex : defaults.grok]
  if (kind === 'codex' && process.env.CODEX_HOME) {
    roots.push(path.join(process.env.CODEX_HOME, 'sessions'))
  }
  if (kind === 'grok' && process.env.GROK_DIR) roots.push(process.env.GROK_DIR)
  return roots
}

function readWfCardStatus(card: unknown, home: string): string | null {
  if (typeof card !== 'string' || !WF_CARD_ID_RE.test(card)) return null
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(home, 'wf', 'runs', card, 'state.json'), 'utf8')
    ) as { status?: unknown }
    return typeof parsed.status === 'string' ? parsed.status : null
  } catch {
    return null
  }
}

function waitForNativeSessionGrowth(filePath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let watcher: fs.FSWatcher | null = null
    let settled = false
    const finish = (grew: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      watcher?.close()
      resolve(grew)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    try {
      watcher = fs.watch(filePath, () => finish(true))
      watcher.on('error', () => finish(false))
    } catch {
      finish(false)
    }
  })
}
