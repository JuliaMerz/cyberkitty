// Electron, in a browser. The main process and the preload run in the same page:
// ipcMain and ipcRenderer are one in-page bus, dialogs are small sheets, and the
// app menu is a button in the corner.

import { promises as fs, rawRead, walkFiles } from './fs'
import { bookPicker, chooseFiles, confirmSheet, promptSheet, showMenu, toast } from '../ui'

type Handler = (e: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const sendHandlers = new Map<string, Set<Handler>>()
const rendererListeners = new Map<string, Set<Handler>>()

export const ipcMain = {
  handle(channel: string, fn: Handler): void {
    handlers.set(channel, fn)
  },
  on(channel: string, fn: Handler): void {
    if (!sendHandlers.has(channel)) sendHandlers.set(channel, new Set())
    sendHandlers.get(channel)!.add(fn)
  }
}

// Values cross the bus as copies, as they would between processes.
const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v))

export const ipcRenderer = {
  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const h = handlers.get(channel)
    if (!h) throw new Error(`No handler for ${channel}`)
    return copy(await h({}, ...copy(args)))
  },
  send(channel: string, ...args: unknown[]): void {
    const set = sendHandlers.get(channel)
    if (set) for (const h of set) queueMicrotask(() => h({}, ...copy(args)))
  },
  on(channel: string, fn: Handler): void {
    if (!rendererListeners.has(channel)) rendererListeners.set(channel, new Set())
    rendererListeners.get(channel)!.add(fn)
  },
  removeListener(channel: string, fn: Handler): void {
    rendererListeners.get(channel)?.delete(fn)
  }
}

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown): void {
    ;(window as unknown as Record<string, unknown>)[key] = api
  }
}

class WebContents {
  send(channel: string, ...args: unknown[]): void {
    const set = rendererListeners.get(channel)
    if (set) for (const h of set) queueMicrotask(() => h({}, ...copy(args)))
  }
  setWindowOpenHandler(): void {}
  on(): void {}
}

const windows: BrowserWindow[] = []
let loaded: (() => void) | null = null
export const windowLoaded = new Promise<void>((r) => (loaded = r))

export class BrowserWindow {
  webContents = new WebContents()
  constructor(_opts?: unknown) {
    windows.push(this)
  }
  static getAllWindows(): BrowserWindow[] {
    return windows
  }
  isDestroyed(): boolean {
    return false
  }
  on(): void {}
  close(): void {}
  async loadURL(): Promise<void> {
    loaded?.()
  }
  async loadFile(): Promise<void> {
    loaded?.()
  }
}

export const BOOKS = '/books'
const paths: Record<string, string> = { userData: '/userdata', documents: BOOKS, home: '/', temp: '/tmp' }

export const app = {
  isPackaged: true,
  getPath: (name: string): string => paths[name] ?? '/tmp',
  getAppPath: (): string => '/app',
  whenReady: (): Promise<void> => Promise.resolve(),
  on(): void {},
  quit(): void {}
}

// The key is sealed with a browser key that cannot be read out of this device.
let aesKey: Promise<CryptoKey> | null = null
function sealingKey(): Promise<CryptoKey> {
  aesKey ??= (async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('cyberkitty-keys', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('keys')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const get = await new Promise<CryptoKey | undefined>((resolve) => {
      const r = db.transaction('keys').objectStore('keys').get('seal')
      r.onsuccess = () => resolve(r.result as CryptoKey | undefined)
      r.onerror = () => resolve(undefined)
    })
    if (get) return get
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    await new Promise<void>((resolve) => {
      const tx = db.transaction('keys', 'readwrite')
      tx.objectStore('keys').put(key, 'seal')
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    })
    return key
  })()
  return aesKey
}

export const safeStorage = {
  isAsyncEncryptionAvailable: async (): Promise<boolean> => typeof crypto?.subtle !== 'undefined',
  async encryptStringAsync(s: string): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealingKey(), new TextEncoder().encode(s)))
    const out = new Uint8Array(12 + ct.length)
    out.set(iv)
    out.set(ct, 12)
    return out
  },
  async decryptStringAsync(b: Uint8Array): Promise<{ result: string; shouldReEncrypt: boolean }> {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, await sealingKey(), b.slice(12))
    return { result: new TextDecoder().decode(pt), shouldReEncrypt: false }
  }
}

/** A file the app "saved" somewhere: hand it to the iPad's share sheet or download it. */
async function deliver(p: string): Promise<void> {
  const data = rawRead(p)
  if (!data) return
  const name = p.split('/').pop() ?? 'export.md'
  const file = new File([data as BlobPart], name, { type: 'text/markdown' })
  const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean }
  try {
    if (nav.canShare?.({ files: [file] })) {
      await nav.share({ files: [file] })
      return
    }
  } catch {
    // fall back to a download
  }
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export const shell = {
  openExternal: async (url: string): Promise<void> => {
    window.open(url, '_blank', 'noopener')
  },
  showItemInFolder: (p: string): void => {
    void deliver(p)
  }
}

type OpenOpts = { title?: string; properties?: string[]; filters?: { name: string; extensions: string[] }[] }
type SaveOpts = { title?: string; defaultPath?: string; buttonLabel?: string; nameFieldLabel?: string }
type BoxOpts = { message: string; detail?: string; buttons: string[]; defaultId?: number }

export const dialog = {
  async showOpenDialog(_w: unknown, opts: OpenOpts): Promise<{ canceled: boolean; filePaths: string[] }> {
    if (opts.properties?.includes('openDirectory')) {
      const dir = await bookPicker()
      return dir ? { canceled: false, filePaths: [dir] } : { canceled: true, filePaths: [] }
    }
    const accept = (opts.filters ?? []).flatMap((f) => f.extensions.map((e) => `.${e}`)).join(',')
    const files = await chooseFiles(opts.title ?? 'Choose files', accept, Boolean(opts.properties?.includes('multiSelections')))
    if (!files.length) return { canceled: true, filePaths: [] }
    const dir = `/tmp/picked-${Date.now()}`
    await fs.mkdir(dir, { recursive: true })
    const out: string[] = []
    for (const f of files) {
      const p = `${dir}/${f.name.replace(/[/\\]/g, '_')}`
      await fs.writeFile(p, new Uint8Array(await f.arrayBuffer()))
      out.push(p)
    }
    return { canceled: false, filePaths: out }
  },
  async showSaveDialog(_w: unknown, opts: SaveOpts): Promise<{ canceled: boolean; filePath?: string }> {
    const def = opts.defaultPath ?? ''
    const name = def.split('/').pop() ?? ''
    // Exports: write to a scratch folder; showItemInFolder then hands the file over.
    if (/\.md$/i.test(name)) return { canceled: false, filePath: `/tmp/exports/${name}` }
    const title = await promptSheet(opts.title ?? 'Name', opts.nameFieldLabel ?? 'Name', name, opts.buttonLabel ?? 'OK')
    if (!title) return { canceled: true }
    return { canceled: false, filePath: `${BOOKS}/${title.replace(/[\\/:*?"<>|]/g, '').trim()}` }
  },
  async showMessageBox(_w: unknown, opts: BoxOpts): Promise<{ response: number }> {
    return { response: await confirmSheet(opts.message, opts.detail ?? '', opts.buttons) }
  }
}

export type MenuItemConstructorOptions = {
  label?: string
  role?: string
  type?: string
  accelerator?: string
  click?: () => void
  submenu?: MenuItemConstructorOptions[]
}
export const Menu = {
  buildFromTemplate: (t: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] => t,
  setApplicationMenu(t: MenuItemConstructorOptions[]): void {
    appMenu = t
  }
}
let appMenu: MenuItemConstructorOptions[] = []
export function openAppMenu(anchor: HTMLElement): void {
  showMenu(anchor, appMenu)
}

export type IpcRendererEvent = unknown
export { walkFiles, toast }
export default { ipcMain, ipcRenderer, contextBridge, BrowserWindow, app, safeStorage, shell, dialog, Menu }
