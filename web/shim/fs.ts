// The book's file system on the iPad: every file lives in memory and is written
// through to IndexedDB, so the main-process code runs unchanged in a browser.
// Only the calls CyberKitty and isomorphic-git make are here.

type Node = { type: 'file'; data: Uint8Array; mtime: number } | { type: 'dir'; mtime: number }

const nodes = new Map<string, Node>()
nodes.set('/', { type: 'dir', mtime: Date.now() })

const enc = new TextEncoder()
const dec = new TextDecoder()

export type FsEvent = { kind: 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir'; path: string }
const listeners = new Set<(e: FsEvent) => void>()
export function onFsEvent(cb: (e: FsEvent) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
function emit(kind: FsEvent['kind'], path: string): void {
  for (const l of listeners) l({ kind, path })
}

// ---- persistence ----
let db: IDBDatabase | null = null
const pending = new Map<string, Node | null>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('cyberkitty-fs', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('nodes')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function loadFs(): Promise<void> {
  db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db!.transaction('nodes', 'readonly')
    const req = tx.objectStore('nodes').openCursor()
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve()
      nodes.set(c.key as string, c.value as Node)
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
  try {
    await navigator.storage?.persist?.()
  } catch {
    // best effort
  }
}

function persist(p: string): void {
  pending.set(p, nodes.get(p) ?? null)
  if (!flushTimer) flushTimer = setTimeout(() => void flushFs(), 30)
}

export function flushFs(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = null
  if (!db || !pending.size) return Promise.resolve()
  const batch = [...pending]
  pending.clear()
  return new Promise((resolve) => {
    const tx = db!.transaction('nodes', 'readwrite')
    const store = tx.objectStore('nodes')
    for (const [p, n] of batch) {
      if (n) store.put(n, p)
      else store.delete(p)
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
  })
}

// ---- paths and errors ----
function norm(p: string): string {
  const parts: string[] = []
  for (const s of String(p).replace(/\\/g, '/').split('/')) {
    if (!s || s === '.') continue
    if (s === '..') parts.pop()
    else parts.push(s)
  }
  return '/' + parts.join('/')
}
function parent(p: string): string {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}
function err(code: string, p: string, syscall = 'op'): Error {
  const e = new Error(`${code}: ${syscall} '${p}'`) as Error & { code: string; errno: number; path: string; syscall: string }
  e.code = code
  e.errno = -1
  e.path = p
  e.syscall = syscall
  return e
}
function children(dir: string): string[] {
  const pre = dir === '/' ? '/' : dir + '/'
  const out: string[] = []
  for (const k of nodes.keys()) {
    if (k !== dir && k.startsWith(pre) && !k.slice(pre.length).includes('/')) out.push(k.slice(pre.length))
  }
  return out.sort()
}
function toBytes(data: unknown): Uint8Array {
  if (typeof data === 'string') return enc.encode(data)
  if (data instanceof Uint8Array) return new Uint8Array(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return enc.encode(String(data))
}
function encodingOf(opts: unknown): string | null {
  if (typeof opts === 'string') return opts
  if (opts && typeof opts === 'object' && 'encoding' in opts) return (opts as { encoding?: string }).encoding ?? null
  return null
}
function asOut(bytes: Uint8Array, encoding: string | null): string | Uint8Array {
  if (encoding) return dec.decode(bytes)
  const B = (globalThis as unknown as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer
  return B ? B.from(bytes) : bytes
}

class Stats {
  constructor(private readonly n: Node) {}
  get size(): number {
    return this.n.type === 'file' ? this.n.data.length : 0
  }
  get mtimeMs(): number {
    return this.n.mtime
  }
  get mtime(): Date {
    return new Date(this.n.mtime)
  }
  get ctimeMs(): number {
    return this.n.mtime
  }
  get ctime(): Date {
    return new Date(this.n.mtime)
  }
  mode = 0o100644
  uid = 1
  gid = 1
  ino = 0
  dev = 1
  isFile(): boolean {
    return this.n.type === 'file'
  }
  isDirectory(): boolean {
    return this.n.type === 'dir'
  }
  isSymbolicLink(): boolean {
    return false
  }
}
class Dirent {
  constructor(
    public name: string,
    private readonly dir: boolean,
    public parentPath: string
  ) {}
  get path(): string {
    return this.parentPath
  }
  isFile(): boolean {
    return !this.dir
  }
  isDirectory(): boolean {
    return this.dir
  }
  isSymbolicLink(): boolean {
    return false
  }
}

// ---- sync core ----
function mkdirSync(p: string, opts?: { recursive?: boolean } | number): string | undefined {
  p = norm(p)
  const recursive = typeof opts === 'object' && opts?.recursive
  const cur = nodes.get(p)
  if (cur) {
    if (recursive && cur.type === 'dir') return undefined
    throw err('EEXIST', p, 'mkdir')
  }
  const up = parent(p)
  if (!nodes.has(up)) {
    if (!recursive) throw err('ENOENT', p, 'mkdir')
    mkdirSync(up, { recursive: true })
  } else if (nodes.get(up)!.type !== 'dir') throw err('ENOTDIR', p, 'mkdir')
  nodes.set(p, { type: 'dir', mtime: Date.now() })
  persist(p)
  emit('addDir', p)
  return p
}
function readFileSync(p: string, opts?: unknown): string | Uint8Array {
  p = norm(p)
  const n = nodes.get(p)
  if (!n) throw err('ENOENT', p, 'open')
  if (n.type !== 'file') throw err('EISDIR', p, 'read')
  return asOut(n.data, encodingOf(opts))
}
function writeFileSync(p: string, data: unknown, opts?: unknown, append = false): void {
  p = norm(p)
  const up = nodes.get(parent(p))
  if (!up) throw err('ENOENT', p, 'open')
  if (up.type !== 'dir') throw err('ENOTDIR', p, 'open')
  const cur = nodes.get(p)
  if (cur?.type === 'dir') throw err('EISDIR', p, 'open')
  let bytes = toBytes(data)
  void opts
  if (append && cur?.type === 'file') {
    const both = new Uint8Array(cur.data.length + bytes.length)
    both.set(cur.data)
    both.set(bytes, cur.data.length)
    bytes = both
  }
  nodes.set(p, { type: 'file', data: bytes, mtime: Date.now() })
  persist(p)
  emit(cur ? 'change' : 'add', p)
}
function statSync(p: string): Stats {
  p = norm(p)
  const n = nodes.get(p)
  if (!n) throw err('ENOENT', p, 'stat')
  return new Stats(n)
}
function existsSync(p: string): boolean {
  return nodes.has(norm(p))
}
function readdirSync(p: string, opts?: { withFileTypes?: boolean } | string): string[] | Dirent[] {
  p = norm(p)
  const n = nodes.get(p)
  if (!n) throw err('ENOENT', p, 'scandir')
  if (n.type !== 'dir') throw err('ENOTDIR', p, 'scandir')
  const names = children(p)
  if (typeof opts === 'object' && opts?.withFileTypes) return names.map((x) => new Dirent(x, nodes.get(`${p === '/' ? '' : p}/${x}`)!.type === 'dir', p))
  return names
}
function rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void {
  p = norm(p)
  const n = nodes.get(p)
  if (!n) {
    if (opts?.force) return
    throw err('ENOENT', p, 'rm')
  }
  if (n.type === 'dir') {
    const kids = children(p)
    if (kids.length && !opts?.recursive) throw err('ENOTEMPTY', p, 'rm')
    for (const k of kids) rmSync(`${p === '/' ? '' : p}/${k}`, { recursive: true, force: true })
    nodes.delete(p)
    persist(p)
    emit('unlinkDir', p)
  } else {
    nodes.delete(p)
    persist(p)
    emit('unlink', p)
  }
}
function unlinkSync(p: string): void {
  const n = nodes.get(norm(p))
  if (!n) throw err('ENOENT', norm(p), 'unlink')
  if (n.type === 'dir') throw err('EISDIR', norm(p), 'unlink')
  rmSync(p)
}
function rmdirSync(p: string): void {
  const n = nodes.get(norm(p))
  if (!n) throw err('ENOENT', norm(p), 'rmdir')
  if (n.type !== 'dir') throw err('ENOTDIR', norm(p), 'rmdir')
  rmSync(p)
}
function renameSync(from: string, to: string): void {
  from = norm(from)
  to = norm(to)
  const n = nodes.get(from)
  if (!n) throw err('ENOENT', from, 'rename')
  if (!nodes.has(parent(to))) throw err('ENOENT', to, 'rename')
  if (from === to) return
  if (n.type === 'file') {
    const existed = nodes.has(to)
    nodes.set(to, n)
    nodes.delete(from)
    persist(to)
    persist(from)
    emit('unlink', from)
    emit(existed ? 'change' : 'add', to)
    return
  }
  const target = nodes.get(to)
  if (target && (target.type !== 'dir' || children(to).length)) throw err('ENOTEMPTY', to, 'rename')
  const moved = [...nodes.keys()].filter((k) => k === from || k.startsWith(from + '/')).sort()
  for (const k of moved) {
    const nk = to + k.slice(from.length)
    nodes.set(nk, nodes.get(k)!)
    persist(nk)
  }
  for (const k of moved.reverse()) {
    nodes.delete(k)
    persist(k)
  }
  emit('unlinkDir', from)
  emit('addDir', to)
  for (const k of [...nodes.keys()]) if (k.startsWith(to + '/') && nodes.get(k)!.type === 'file') emit('add', k)
}
function cpSync(from: string, to: string): void {
  from = norm(from)
  to = norm(to)
  const n = nodes.get(from)
  if (!n) throw err('ENOENT', from, 'cp')
  if (n.type === 'file') {
    mkdirSync(parent(to), { recursive: true })
    writeFileSync(to, n.data)
    return
  }
  mkdirSync(to, { recursive: true })
  for (const k of children(from)) cpSync(`${from}/${k}`, `${to}/${k}`)
}

/** Every file under a folder, as paths relative to it. */
export function walkFiles(root: string): string[] {
  root = norm(root)
  const pre = root === '/' ? '/' : root + '/'
  return [...nodes.entries()].filter(([k, n]) => n.type === 'file' && k.startsWith(pre)).map(([k]) => k.slice(pre.length))
}
export function rawRead(p: string): Uint8Array | null {
  const n = nodes.get(norm(p))
  return n?.type === 'file' ? n.data : null
}

const wrap =
  <A extends unknown[], R>(fn: (...a: A) => R) =>
  async (...a: A): Promise<R> =>
    fn(...a)

class FileHandle {
  constructor(private readonly p: string) {}
  async stat(): Promise<Stats> {
    return statSync(this.p)
  }
  async read(buf: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number; buffer: Uint8Array }> {
    const data = (nodes.get(this.p) as { data: Uint8Array }).data
    const slice = data.subarray(position, position + length)
    buf.set(slice, offset)
    return { bytesRead: slice.length, buffer: buf }
  }
  async close(): Promise<void> {}
}

export const promises = {
  mkdir: wrap(mkdirSync),
  readFile: wrap(readFileSync),
  writeFile: wrap((p: string, d: unknown, o?: unknown) => writeFileSync(p, d, o)),
  appendFile: wrap((p: string, d: unknown, o?: unknown) => writeFileSync(p, d, o, true)),
  rm: wrap(rmSync),
  unlink: wrap(unlinkSync),
  rmdir: wrap(rmdirSync),
  rename: wrap(renameSync),
  readdir: wrap(readdirSync),
  stat: wrap(statSync),
  lstat: wrap(statSync),
  access: wrap((p: string) => {
    if (!existsSync(p)) throw err('ENOENT', norm(p), 'access')
  }),
  cp: wrap((a: string, b: string) => cpSync(a, b)),
  open: wrap((p: string) => {
    if (!existsSync(p)) throw err('ENOENT', norm(p), 'open')
    return new FileHandle(norm(p))
  }),
  readlink: wrap((p: string) => {
    throw err('EINVAL', p, 'readlink')
  }),
  symlink: wrap((_t: string, p: string) => {
    throw err('EPERM', p, 'symlink')
  }),
  chmod: wrap(() => undefined)
}

const fs = {
  promises,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync: (p: string, d: unknown, o?: unknown) => writeFileSync(p, d, o),
  unlinkSync,
  readdirSync,
  statSync,
  rmSync
}
export default fs
export { existsSync, mkdirSync, readFileSync, unlinkSync, readdirSync, statSync, rmSync }
export { writeFileSync as writeFileSyncRaw }
