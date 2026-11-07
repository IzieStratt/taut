// Taut Desktop Liquid Glass: panes of native glass under a window's page, macOS 26+ only (see liquid-glass/glass.mm)

import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import type { TautGlassLayer } from '../../shared/TautBridge'

type Native = {
  supported(): boolean
  setGlass(
    handle: Buffer,
    layer: (TautGlassLayer & { scale: number }) | null
  ): boolean
}

const native: Native | null = (() => {
  if (process.platform !== 'darwin') return null
  try {
    // a packaged app keeps native modules outside the asar archive, where they can't be loaded from
    const dir = path
      .dirname(fileURLToPath(import.meta.url))
      .replace('app.asar', 'app.asar.unpacked')
    return createRequire(import.meta.url)(path.join(dir, 'glass.node'))
  } catch (err) {
    console.error('[Taut] Failed to load glass.node:', err)
    return null
  }
})()

/** windows showing glass, to how to put each back */
const glassed = new WeakMap<BrowserWindow, () => void>()

function takeWindow(win: BrowserWindow, sender: WebContents, lib: Native) {
  // a reload drops the page that asked for it
  const onNavigate = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>
  ) => {
    if (details.isMainFrame && !details.isSameDocument) setGlass(sender, null)
  }
  let background = win.getBackgroundColor()
  const setBackgroundColor = win.setBackgroundColor
  glassed.set(win, () => {
    sender.off('did-start-navigation', onNavigate)
    delete (win as Partial<BrowserWindow>).setBackgroundColor
    // the window's own state first, so a native failure below can't leave its buttons hidden
    win.setWindowButtonVisibility(true)
    win.setBackgroundColor(background)
    glassed.delete(win)
    try {
      lib.setGlass(win.getNativeWindowHandle(), null)
    } catch (err) {
      console.error('[Taut] Failed to remove Liquid Glass:', err)
    }
  })
  sender.on('did-start-navigation', onNavigate)
  setBackgroundColor.call(win, '#00000000')
  // slack repaints the window in its theme color as the theme loads or changes, so keep that for later
  win.setBackgroundColor = (color) => {
    background = color
  }
}

/** shows `layer` in the window showing `sender`, or puts the window back as it was when null */
function setGlass(sender: WebContents, layer: TautGlassLayer | null) {
  const win = BrowserWindow.fromWebContents(sender)
  if (!native || !win || win.isDestroyed()) return
  try {
    if (!layer) {
      glassed.get(win)?.()
      return
    }
    if (!glassed.has(win)) takeWindow(win, sender, native)
    // the page lays out in css pixels, which zoom scales into window points
    native.setGlass(win.getNativeWindowHandle(), {
      ...layer,
      scale: sender.getZoomFactor(),
    })
    win.setWindowButtonVisibility(!layer.hideWindowButtons)
  } catch (err) {
    console.error('[Taut] Liquid Glass failed:', err)
  }
}

export function setupLiquidGlass() {
  ipcMain.handle('taut:glass-supported', () => native?.supported() ?? false)
  ipcMain.on('taut:glass-set', (event, layer: TautGlassLayer | null) =>
    setGlass(event.sender, layer)
  )
}
