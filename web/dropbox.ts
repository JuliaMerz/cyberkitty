// Dropbox sync for the web build. Each book folder on the iPad (/books/<name>)
// mirrors the folder of the same name in the app's Dropbox folder
// (Dropbox/Apps/<app name>/<name> on the computer). Hidden history stays on each
// device. When both sides changed a page, the computer's version stays in place
// and the iPad's is kept as a note in notes/Conflicts, so no words are lost.

import { promises as fs, rawRead, walkFiles, existsSync, flushFs } from './shim/fs'

export const DROPBOX_APP_KEY = 'mgcnjhbsfs0a2d3'
const TOKEN_FILE = '/userdata/dropbox.json'
const stateFile = (book: string): string => `/userdata/sync/${book}.json`

type Tokens = { access: string; refresh: string; expires: number }
type FileState = { rev: string; hash: string; rel: string }
type SyncState = Record<string, FileState> // key: lower-case relative path

export type SyncStatus = { phase: 'off' | 'idle' | 'syncing' | 'offline' | 'error'; at?: number; message?: string }
let status: SyncStatus = { phase: 'off' }
const statusListeners = new Set<(s: SyncStatus) => void>()
export function onSyncStatus(cb: (s: SyncStatus) => void): void {
  statusListeners.add(cb)
  cb(status)
}
function setStatus(s: SyncStatus): void {
  status = s
  for (const l of statusListeners) l(s)
}

const redirectUri = (): string => location.origin + location.pathname

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try {
    return JSON.parse((await fs.readFile(p, 'utf8')) as string) as T
  } catch {
    return fallback
  }
}
async function writeJson(p: string, v: unknown): Promise<void> {
  await fs.mkdir(p.slice(0, p.lastIndexOf('/')), { recursive: true })
  await fs.writeFile(p, JSON.stringify(v))
}

export async function connected(): Promise<boolean> {
  return existsSync(TOKEN_FILE)
}

export async function connect(): Promise<void> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)))
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  sessionStorage.setItem('ck-dbx-verifier', verifier)
  localStorage.setItem('ck-dbx-verifier', verifier)
  const q = new URLSearchParams({
    client_id: DROPBOX_APP_KEY,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    redirect_uri: redirectUri(),
    token_access_type: 'offline'
  })
  location.href = `https://www.dropbox.com/oauth2/authorize?${q}`
}

export async function disconnect(): Promise<void> {
  await fs.rm(TOKEN_FILE, { force: true })
  setStatus({ phase: 'off' })
}

/** On return from Dropbox's sign-in page: trade the code for tokens. */
export async function finishConnect(): Promise<boolean> {
  const params = new URLSearchParams(location.search)
  const code = params.get('code')
  if (!code && !params.get('error')) return false
  history.replaceState(null, '', location.pathname)
  if (!code) return false
  const verifier = sessionStorage.getItem('ck-dbx-verifier') ?? localStorage.getItem('ck-dbx-verifier') ?? ''
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    body: new URLSearchParams({ code, grant_type: 'authorization_code', code_verifier: verifier, client_id: DROPBOX_APP_KEY, redirect_uri: redirectUri() })
  })
  if (!r.ok) throw new Error(`Dropbox sign-in failed (${r.status}): ${await r.text()}`)
  const j = (await r.json()) as { access_token: string; refresh_token: string; expires_in: number }
  await writeJson(TOKEN_FILE, { access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in - 60) * 1000 } satisfies Tokens)
  localStorage.removeItem('ck-dbx-verifier')
  await flushFs()
  // Dropbox makes the app's folder only once something is in it, so the computer can see it at once.
  await upload('/About this folder.txt', new TextEncoder().encode('CyberKitty keeps books here. Put a book folder (the one with book.md) in this folder, and it syncs with the iPad.\n'), null).catch(() => undefined)
  return true
}

async function token(): Promise<string> {
  const t = await readJson<Tokens | null>(TOKEN_FILE, null)
  if (!t) throw new Error('Dropbox is not connected.')
  if (Date.now() < t.expires) return t.access
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: DROPBOX_APP_KEY })
  })
  if (!r.ok) throw new Error(`Dropbox refused the saved sign-in (${r.status}). Connect again from the Books list.`)
  const j = (await r.json()) as { access_token: string; expires_in: number }
  const next = { ...t, access: j.access_token, expires: Date.now() + (j.expires_in - 60) * 1000 }
  await writeJson(TOKEN_FILE, next)
  return next.access
}

/** Dropbox-API-Arg must be ASCII: escape everything else as JSON does. */
const apiArg = (v: unknown): string => JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

async function rpc<T>(endpoint: string, body: unknown): Promise<{ ok: true; value: T } | { ok: false; status: number; error: string }> {
  const r = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (r.ok) return { ok: true, value: (await r.json()) as T }
  return { ok: false, status: r.status, error: await r.text() }
}

type Entry = { '.tag': 'file' | 'folder' | 'deleted'; path_display: string; path_lower: string; rev?: string }

async function listAll(path: string, recursive: boolean): Promise<Entry[] | null> {
  let res = await rpc<{ entries: Entry[]; cursor: string; has_more: boolean }>('files/list_folder', { path, recursive, include_deleted: false })
  if (!res.ok) {
    if (res.status === 409 && /not_found/.test(res.error)) return null
    throw new Error(`Dropbox list failed (${res.status}): ${res.error}`)
  }
  const out = [...res.value.entries]
  while (res.ok && res.value.has_more) {
    res = await rpc('files/list_folder/continue', { cursor: res.value.cursor })
    if (!res.ok) throw new Error(`Dropbox list failed (${res.status}): ${res.error}`)
    out.push(...res.value.entries)
  }
  return out
}

/** The book folders in the app's Dropbox folder. */
export async function remoteBooks(): Promise<string[]> {
  const all = await listAll('', false)
  return (all ?? []).filter((e) => e['.tag'] === 'folder').map((e) => e.path_display.slice(1))
}

async function download(path: string): Promise<{ data: Uint8Array; rev: string }> {
  const r = await fetch('https://content.dropboxapi.com/2/files/download', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await token()}`, 'Dropbox-API-Arg': apiArg({ path }) }
  })
  if (!r.ok) throw new Error(`Dropbox download failed (${r.status}): ${await r.text()}`)
  const meta = JSON.parse(r.headers.get('Dropbox-API-Result') ?? '{}') as { rev?: string }
  return { data: new Uint8Array(await r.arrayBuffer()), rev: meta.rev ?? '' }
}

async function upload(path: string, data: Uint8Array, rev: string | null): Promise<{ ok: true; rev: string } | { ok: false; conflict: boolean; error: string }> {
  const r = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await token()}`,
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': apiArg({ path, mode: rev ? { '.tag': 'update', update: rev } : 'add', autorename: false, mute: true })
    },
    body: data as BodyInit
  })
  if (r.ok) return { ok: true, rev: ((await r.json()) as { rev: string }).rev }
  const error = await r.text()
  return { ok: false, conflict: r.status === 409 && /conflict/.test(error), error }
}

async function hash(data: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Files that stay on each device. */
function skipped(rel: string): boolean {
  return rel.startsWith('.cyberkitty/history.git') || rel.endsWith('.tmp') || /(^|\/)(\.git|\.trash|\.DS_Store)(\/|$)/.test(rel) || /(^|\/)desktop\.ini$/i.test(rel)
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++])
    })
  )
}

/**
 * Start a book's copy on this device over from Dropbox. Edits made here are
 * sent up first, so nothing is lost; then the copy and what sync remembers
 * about it are dropped and everything is downloaded again. History stays.
 */
export async function redownload(name: string): Promise<SyncResult> {
  await syncBook(name)
  const root = `/books/${name}`
  const clear = async (dir: string, keep: (name: string) => boolean): Promise<void> => {
    if (!existsSync(dir)) return
    for (const n of (await fs.readdir(dir)) as string[]) if (!keep(n)) await fs.rm(`${dir}/${n}`, { recursive: true, force: true })
  }
  await clear(root, (n) => n.toLowerCase() === '.cyberkitty')
  await clear(`${root}/.cyberkitty`, (n) => n.toLowerCase() === 'history.git')
  await fs.rm(stateFile(name), { force: true })
  return syncBook(name)
}

let running: Promise<SyncResult> | null = null
export type SyncResult = { down: number; up: number; conflicts: string[] }

/** Bring one book in line with Dropbox, both ways. Safe to call often; calls never overlap. */
export function syncBook(name: string): Promise<SyncResult> {
  const run = (running ?? Promise.resolve()).catch(() => undefined).then(() => doSync(name))
  running = run
  return run
}

async function doSync(name: string): Promise<SyncResult> {
  if (!(await connected())) return { down: 0, up: 0, conflicts: [] }
  if (!navigator.onLine) {
    setStatus({ phase: 'offline', at: status.at })
    return { down: 0, up: 0, conflicts: [] }
  }
  setStatus({ phase: 'syncing', at: status.at })
  try {
    const result = await syncInner(name)
    setStatus({ phase: 'idle', at: Date.now() })
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    setStatus({ phase: /fetch|network|load failed/i.test(message) ? 'offline' : 'error', at: status.at, message })
    throw err
  }
}

async function syncInner(name: string): Promise<SyncResult> {
  const root = `/books/${name}`
  const remoteRoot = `/${name}`
  const st = await readJson<SyncState>(stateFile(name), {})
  const result: SyncResult = { down: 0, up: 0, conflicts: [] }

  const remote = new Map<string, { rel: string; rev: string; path: string }>()
  for (const e of (await listAll(remoteRoot, true)) ?? []) {
    if (e['.tag'] !== 'file') continue
    const rel = e.path_display.slice(remoteRoot.length + 1)
    if (!rel || skipped(rel)) continue
    remote.set(rel.toLowerCase(), { rel, rev: e.rev!, path: e.path_display })
  }
  const local = new Map<string, { rel: string; hash: string }>()
  if (existsSync(root)) {
    for (const rel of walkFiles(root)) {
      if (skipped(rel)) continue
      local.set(rel.toLowerCase(), { rel, hash: await hash(rawRead(`${root}/${rel}`)!) })
    }
  }

  const keys = new Set([...remote.keys(), ...local.keys(), ...Object.keys(st)])
  const writeLocal = async (rel: string, data: Uint8Array): Promise<void> => {
    const p = `${root}/${rel}`
    await fs.mkdir(p.slice(0, p.lastIndexOf('/')), { recursive: true })
    await fs.writeFile(p, data)
  }
  await pool([...keys], 6, async (key) => {
    const known = st[key]
    const L = local.get(key)
    const R = remote.get(key)
    const localChanged = (L?.hash ?? null) !== (known?.hash ?? null)
    const remoteChanged = (R?.rev ?? null) !== (known?.rev ?? null)
    if (!localChanged && !remoteChanged) return
    if (!L && !R) {
      delete st[key]
      return
    }
    if (!localChanged) {
      // Only Dropbox changed.
      if (!R) {
        await fs.rm(`${root}/${L!.rel}`, { force: true })
        delete st[key]
      } else {
        const d = await download(R.path)
        await writeLocal(L?.rel ?? R.rel, d.data)
        st[key] = { rev: d.rev || R.rev, hash: await hash(d.data), rel: L?.rel ?? R.rel }
      }
      result.down++
      return
    }
    if (!remoteChanged) {
      // Only the iPad changed.
      if (!L) {
        if (R) await rpc('files/delete_v2', { path: R.path })
        delete st[key]
      } else {
        const data = rawRead(`${root}/${L.rel}`)!
        const up = await upload(`${remoteRoot}/${L.rel}`, data, R?.rev ?? null)
        if (up.ok) st[key] = { rev: up.rev, hash: L.hash, rel: L.rel }
        else if (up.conflict) await bothChanged(key, L, await remoteNow(`${remoteRoot}/${L.rel}`))
        else throw new Error(`Dropbox upload failed: ${up.error}`)
      }
      result.up++
      return
    }
    await bothChanged(key, L, R ?? null)
  })

  async function remoteNow(path: string): Promise<{ rel: string; rev: string; path: string } | null> {
    const m = await rpc<{ rev: string; path_display: string }>('files/get_metadata', { path })
    return m.ok ? { rel: m.value.path_display.slice(remoteRoot.length + 1), rev: m.value.rev, path: m.value.path_display } : null
  }

  async function bothChanged(key: string, L: { rel: string; hash: string } | undefined, R: { rel: string; rev: string; path: string } | null): Promise<void> {
    if (!R) {
      // Gone from Dropbox but edited here: the edit wins.
      if (L) {
        const up = await upload(`${remoteRoot}/${L.rel}`, rawRead(`${root}/${L.rel}`)!, null)
        if (up.ok) st[key] = { rev: up.rev, hash: L.hash, rel: L.rel }
        result.up++
      }
      return
    }
    const d = await download(R.path)
    const h = await hash(d.data)
    if (L && h !== L.hash && L.rel.endsWith('.md') && !L.rel.startsWith('.cyberkitty/')) {
      // Keep the iPad's words as a note beside the computer's version.
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.')
      const copy = `notes/Conflicts/${L.rel.replace(/\.md$/, '').replace(/\//g, ' - ')} (iPad ${stamp}).md`
      await writeLocal(copy, rawRead(`${root}/${L.rel}`)!)
      result.conflicts.push(L.rel)
    }
    await writeLocal(L?.rel ?? R.rel, d.data)
    st[key] = { rev: d.rev || R.rev, hash: h, rel: L?.rel ?? R.rel }
    result.down++
  }

  await writeJson(stateFile(name), st)
  await flushFs()
  return result
}
