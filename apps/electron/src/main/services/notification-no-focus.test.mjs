import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

const directory = mkdtempSync(join(tmpdir(), 'lody-no-focus-'))
const calls = []
const notifications = []
const app = new EventEmitter()
Object.assign(app, {
  isPackaged: false,
  focus: () => calls.push('app.focus'),
  dock: {
    bounce: () => calls.push('dock.bounce'),
    setBadge: (value) => calls.push(['dock.setBadge', value])
  },
  getPath: () => directory,
  requestSingleInstanceLock: () => true
})

class Notification extends EventEmitter {
  static isSupported() {
    return true
  }

  show() {
    notifications.push(this)
    this.emit('show')
  }
}

class BrowserWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'file:///renderer/index.html',
    send: (channel, payload) => {
      if (channel !== 'lody:auth-debug') calls.push([channel, payload])
    },
    setWindowOpenHandler: () => {},
    openDevTools: () => calls.push('openDevTools')
  })

  isDestroyed() {
    return false
  }
  isVisible() {
    return false
  }
  isMinimized() {
    return false
  }
  restore() {
    calls.push('restore')
  }
  show() {
    calls.push('show')
  }
  showInactive() {
    calls.push('showInactive')
  }
  focus() {
    calls.push('focus')
  }
  loadFile() {
    return Promise.resolve()
  }
}

const exposed = Symbol.for('lody.no-focus.electron')
globalThis[exposed] = {
  app,
  BrowserWindow,
  Notification,
  dialog: {
    showMessageBox: async () => {
      calls.push('showMessageBox')
      return { response: 1 }
    }
  },
  nativeTheme: {},
  screen: {},
  shell: { openExternal: (url) => calls.push(['shell.openExternal', url]) },
  ipcMain: {},
  session: {},
  systemPreferences: {}
}

const asModule = (source) => 'data:text/javascript,' + encodeURIComponent(source)
const electron = asModule(
  'export const { app, BrowserWindow, Notification, dialog, nativeTheme, screen, shell, ipcMain, session, systemPreferences } = globalThis[Symbol.for("lody.no-focus.electron")]'
)
const isolatedOs = asModule(
  'export * from "node:os"; export const homedir = () => ' +
    JSON.stringify(directory) +
    '; export const tmpdir = homedir; import os from "node:os"; export default { ...os, homedir, tmpdir };'
)

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: electron, shortCircuit: true }
    if (
      specifier === 'node:os' &&
      (context.parentURL?.includes('/env-paths/') ||
        context.parentURL?.endsWith('/deep-link-ipc.ts'))
    ) {
      return { url: isolatedOs, shortCircuit: true }
    }
    if (
      specifier.startsWith('.') &&
      !/\.[cm]?[tj]s$/.test(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const candidate = new URL(specifier + '.ts', context.parentURL)
      if (existsSync(candidate)) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context)
    const source = readFileSync(new URL(url), 'utf8')
    const compiled = stripTypeScriptTypes(
      url.endsWith('/main/platform.ts')
        ? source.replace('import.meta.env.VITE_LODY_PLATFORM', '"local"')
        : source.replaceAll('__dirname', 'import.meta.dirname'),
      { mode: 'transform', sourceUrl: url }
    )
    return { format: 'module', source: compiled, shortCircuit: true }
  }
})

const { NotificationService } = await import('./notification-service.ts')
const { acquireSingleInstanceLock, registerOpenUrlHandler } = await import('../deep-link.ts')
const { setMainWindow } = await import('../window-state.ts')
const { openMainWindow } = await import('../window.ts')
const { WindowBadgeService, bindWindowBadgeToBrowserWindows } =
  await import('./window-badge-service.ts')
const badgeService = new WindowBadgeService({ platform: 'darwin' })
bindWindowBadgeToBrowserWindows(badgeService)
const { desktopInstallationProfile } = await import('../platform.ts')
const protocol = desktopInstallationProfile.desktopProtocol

assert.equal(acquireSingleInstanceLock(), true)
registerOpenUrlHandler()

beforeEach(() => {
  calls.length = 0
  notifications.length = 0
  setMainWindow(new BrowserWindow())
})

after(() => {
  app.emit('will-quit')
  hooks.deregister()
  delete globalThis[exposed]
  rmSync(directory, { force: true, recursive: true })
})

test('session completion shows an OS notification without raising the window until clicked', (context) => {
  const window = new BrowserWindow()
  const input = {
    title: 'Complete',
    body: 'Session finished',
    sessionId: 'test-session',
    workspaceSlug: 'test-ws'
  }
  assert.deepEqual(new NotificationService(() => window).showSessionCompletion(input), {
    shown: true
  })
  assert.equal(notifications.length, 1)
  assert.deepEqual(calls, [])
  context.diagnostic(
    'Native notification show event: BrowserWindow calls = ' + JSON.stringify(calls)
  )
  notifications[0].emit('click')
  assert.deepEqual(calls, [
    'show',
    'focus',
    ['app.sessionCompletionClick', { sessionId: 'test-session', workspaceSlug: 'test-ws' }]
  ])
  context.diagnostic(
    'Native notification click event: BrowserWindow calls = ' + JSON.stringify(calls)
  )
})

test('a second instance without a link leaves the main window in the background', () => {
  app.emit('second-instance', {}, ['lody'])
  assert.deepEqual(calls, [])
})

test('an automatic login callback is delivered without raising the main window', () => {
  const url = protocol + '://auth/callback'
  const event = {
    preventDefault() {
      this.prevented = true
    }
  }
  app.emit('open-url', event, url)
  assert.equal(event.prevented, true)
  assert.deepEqual(calls, [['app.deepLink', url]])
})

test('an automatic checkout callback in second-instance argv is delivered without raising the window', () => {
  const url = protocol + '://checkout-return?checkout=success'
  app.emit('second-instance', {}, ['lody', url])
  assert.deepEqual(calls, [['app.deepLink', url]])
})

test('opening a supported navigation link raises the main window and delivers the link', () => {
  const url = protocol + '://chat/new'
  app.emit('open-url', { preventDefault() {} }, url)
  assert.deepEqual(calls, ['show', 'app.focus', 'focus', ['app.deepLink', url]])
})

test('starting a window in the background shows it inactive', () => {
  const window = openMainWindow({ icon: '' })
  window.emit('ready-to-show')
  assert.deepEqual(calls, ['showInactive'])
})

test('renderer startup timeout and unresponsiveness never open diagnostic windows', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const window = openMainWindow({ icon: '' })
  window.webContents.emit('did-finish-load')
  window.emit('unresponsive')
  context.mock.timers.tick(20_000)
  window.emit('closed')
  assert.deepEqual(calls, [])
})

test('a background renderer redirect cannot open an external browser', () => {
  const window = openMainWindow({ icon: '' })
  const event = {
    url: 'https://example.invalid/redirect',
    preventDefault() {
      this.prevented = true
    }
  }
  window.webContents.emit('will-redirect', event)
  assert.equal(event.prevented, true)
  assert.deepEqual(calls, [])
})

test('waiting permission and unread session events update the badge without bouncing the Dock', () => {
  app.emit('browser-window-created', {}, Object.assign(new BrowserWindow(), { id: 1 }))
  badgeService.setBadge(1, { unread: 1, waiting: 1 })
  assert.deepEqual(calls, [['dock.setBadge', '2']])
})
