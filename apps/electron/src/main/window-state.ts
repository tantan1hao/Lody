import type { BrowserWindow, WebContents } from 'electron'
import { extractDeepLinkFromArgv } from './deep-link-url'

let mainWindow: BrowserWindow | null = null
const secondaryWindows = new Set<BrowserWindow>()
let pendingDeepLink: string | null = extractDeepLinkFromArgv(process.argv)
let appQuitting = false
let windowsTrayAvailable = false

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

export function setMainWindow(window: BrowserWindow | null): void {
  mainWindow = window
}

export function registerSecondaryWindow(window: BrowserWindow): void {
  secondaryWindows.add(window)
}

export function unregisterSecondaryWindow(window: BrowserWindow): void {
  secondaryWindows.delete(window)
}

export function isTrustedAppWebContents(sender: WebContents): boolean {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === sender) {
    return true
  }
  for (const win of secondaryWindows) {
    if (!win.isDestroyed() && win.webContents === sender) {
      return true
    }
  }
  return false
}

export function setPendingDeepLink(url: string | null): void {
  pendingDeepLink = url
}

export function getPendingDeepLink(): string | null {
  return pendingDeepLink
}

export function consumePendingDeepLink(): string | null {
  const next = pendingDeepLink
  pendingDeepLink = null
  return next
}

export function setAppQuitting(quitting: boolean): void {
  appQuitting = quitting
}

export function isAppQuitting(): boolean {
  return appQuitting
}

export function setWindowsTrayAvailable(available: boolean): void {
  windowsTrayAvailable = available
}

export function isWindowsTrayAvailable(): boolean {
  return windowsTrayAvailable
}
