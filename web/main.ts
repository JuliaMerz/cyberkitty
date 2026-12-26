// The web build's start: load the book files from the browser's storage, run
// the main process and the preload in this page, then start the UI.

import './shim/globals'
import { loadFs, flushFs, promises as fs, existsSync, walkFiles, rawRead } from './shim/fs'
import { addMenuSection, btn, el, setBookPicker, sheet, toast } from './ui'
import * as dbx from './dropbox'

const BOOKS = '/books'

async function seedSample(): Promise<void> {
  // The sample book ships with the page.
  const files = import.meta.glob('../resources/sample-book/**/*', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
  for (const [k, text] of Object.entries(files)) {
    const rel = k.replace('../resources/', '')
    const p = `/app/resources/${rel}`
    await fs.mkdir(p.slice(0, p.lastIndexOf('/')), { recursive: true })
    await fs.writeFile(p, text)
  }
}

/**
 * Where the book is inside a synced folder: the folder itself, or a folder up to
 * two levels down (a zip or a copy often adds one), that has a manuscript
 * folder or a book.md, as the desktop app recognises a book. Null if none.
 */
function bookRoot(name: string): string | null {
  const base = `${BOOKS}/${name}`
  // Candidates and how many files their manuscript holds: the fullest wins, so
  // an empty book made by mistake beside the real one is passed over.
  const found = new Map<string, number>()
  for (const rel of walkFiles(base)) {
    const parts = rel.split('/')
    let hit = -1
    for (let i = 0; i < parts.length && i <= 2; i++) {
      if (parts[i].toLowerCase() === 'manuscript' && i < parts.length - 1) hit = i
      else if (i === parts.length - 1 && parts[i].toLowerCase() === 'book.md') hit = i
      if (hit >= 0) break
    }
    if (hit < 0 || parts.slice(0, hit).some((x) => x.startsWith('.') || x === '__MACOSX')) continue
    const dir = [base, ...parts.slice(0, hit)].join('/')
    if (!found.has(dir)) found.set(dir, 0)
  }
  if (!found.size) return null
  for (const rel of walkFiles(base)) {
    const lower = `${base}/${rel}`.toLowerCase()
    for (const dir of found.keys()) if (lower.startsWith(`${dir}/manuscript/`.toLowerCase())) found.set(dir, found.get(dir)! + 1)
  }
  return [...found].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0]
}

function localBooks(): { name: string; root: string }[] {
  return localFolders().filter((b): b is { name: string; root: string } => b.root !== null)
}

/** Every folder under /books, book or not: one that is not can be arranged by Claude. */
function localFolders(): { name: string; root: string | null }[] {
  if (!existsSync(BOOKS)) return []
  const names = new Set(walkFiles(BOOKS).map((rel) => rel.split('/')[0]))
  return [...names].sort().map((name) => ({ name, root: bookRoot(name) }))
}

/** The folder a book is in, for sync: only books under /books sync. */
function bookName(root: string | undefined | null): string | null {
  if (!root || !root.startsWith(BOOKS + '/')) return null
  return root.slice(BOOKS.length + 1).split('/')[0]
}

let currentRoot: () => string | null = () => null

async function syncCurrent(quiet = true): Promise<void> {
  const name = bookName(currentRoot())
  if (!name || !(await dbx.connected())) return
  try {
    const r = await dbx.syncBook(name)
    if (r.conflicts.length) toast(`Both devices changed ${r.conflicts.length} page(s). The iPad's version is kept in Notes › Conflicts.`, 7000)
    else if (!quiet) toast(r.down || r.up ? `Synced: ${r.down} down, ${r.up} up.` : 'Up to date with Dropbox.')
  } catch (err) {
    if (!quiet) toast(err instanceof Error ? err.message : String(err), 7000)
  }
}

function pickBook(): Promise<string | null> {
  return new Promise((resolve) => {
    sheet(async (close, body) => {
      const done = (v: string | null): void => (close(), resolve(v))
      const render = async (): Promise<void> => {
        body.replaceChildren()
        body.append(el('h2', {}, 'Books'), el('p', {}, 'Books on this iPad. With Dropbox connected, each book syncs with the folder of the same name in Dropbox › Apps › your CyberKitty app.'))
        const locals = localBooks()
        const isConnected = await dbx.connected()
        for (const b of locals) {
          const row = el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-name' }, b.root === `${BOOKS}/${b.name}` ? b.name : `${b.name} › ${b.root.slice(BOOKS.length + b.name.length + 2)}`))
          if (isConnected) {
            const again = btn('Download again', async () => {
              again.disabled = true
              again.textContent = 'Downloading…'
              try {
                await dbx.redownload(b.name)
                toast(bookRoot(b.name) ? `Downloaded “${b.name}” fresh from Dropbox.` : `“${b.name}” in Dropbox has no manuscript folder or book.md.`, 6000)
              } catch (err) {
                toast(err instanceof Error ? err.message : String(err), 8000)
              }
              void render()
            })
            row.append(again)
          }
          row.append(btn('Open', () => done(b.root), true))
          body.append(row)
        }
        // Folders that are not laid out as a book: Claude can look at them and propose an arrangement.
        for (const f of localFolders().filter((x) => x.root === null)) {
          body.append(
            el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-name' }, f.name, el('span', { class: 'ckw-sub' }, ' · not laid out as a book')), btn('Arrange with Claude', () => done(`${BOOKS}/${f.name}`), true))
          )
        }
        if (!locals.length) body.append(el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-sub' }, 'No books here yet.')))
        body.append(el('h3', {}, 'Dropbox'))
        if (!(await dbx.connected())) {
          body.append(el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-name' }, 'Not connected'), btn('Connect Dropbox', () => void dbx.connect(), true)))
        } else {
          const box = el('div', {}, el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-sub' }, 'Looking in Dropbox…')))
          body.append(box)
          try {
            const remote = (await dbx.remoteBooks()).filter((n) => !locals.some((b) => b.name === n))
            box.replaceChildren()
            for (const name of remote) {
              const b = btn('Download', async () => {
                b.disabled = true
                b.textContent = 'Downloading…'
                try {
                  await dbx.syncBook(name)
                  const root = bookRoot(name)
                  if (!root) {
                    const top = walkFiles(`${BOOKS}/${name}`).slice(0, 6).join(', ')
                    if (!top || /\.zip$/i.test(top)) {
                      toast(`No book found in “${name}”. Found: ${top || 'nothing'}${top ? '. Unzip it first (tap the zip in Files).' : ''}`, 12000)
                      b.disabled = false
                      b.textContent = 'Download'
                      return
                    }
                    // Not laid out as a book: opening it offers to let Claude arrange it.
                    done(`${BOOKS}/${name}`)
                    return
                  }
                  done(root)
                } catch (err) {
                  toast(err instanceof Error ? err.message : String(err), 7000)
                  b.disabled = false
                  b.textContent = 'Download'
                }
              }, true)
              box.append(el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-name' }, name), b))
            }
            if (!remote.length) box.append(el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-sub' }, 'Every book in Dropbox is already on this iPad.')))
          } catch (err) {
            box.replaceChildren(el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-sub' }, `Could not reach Dropbox: ${err instanceof Error ? err.message : String(err)}`)))
          }
          box.after(el('div', { class: 'ckw-row' }, el('span', { class: 'ckw-name ckw-sub' }, 'Connected'), btn('Disconnect', async () => (await dbx.disconnect(), void render()))))
        }
        body.append(el('h3', {}, 'New'))
        const input = el('input', { class: 'ckw-input', placeholder: 'Title of a new book' })
        body.append(
          el('div', { class: 'ckw-row' }, input, btn('Create', () => {
            const t = input.value.replace(/[\\/:*?"<>|]/g, '').trim()
            if (t) done(`${BOOKS}/${t}`)
          }))
        )
        body.append(el('div', { class: 'ckw-actions' }, btn('Close', () => done(null))))
      }
      await render()
    })
  })
}

async function start(): Promise<void> {
  await loadFs()
  await seedSample()
  await fs.mkdir(BOOKS, { recursive: true })
  let justConnected = false
  try {
    justConnected = await dbx.finishConnect()
  } catch (err) {
    setTimeout(() => toast(err instanceof Error ? err.message : String(err), 8000), 1500)
  }
  setBookPicker(pickBook)

  // Pull the last book before the app opens it, so the iPad starts current.
  const settings = JSON.parse(existsSync('/userdata/settings.json') ? ((await fs.readFile('/userdata/settings.json', 'utf8')) as string) : '{}') as { lastBook?: string | null }
  const last = bookName(settings.lastBook)
  if (last && (await dbx.connected())) await dbx.syncBook(last).catch(() => undefined)

  const electron = await import('./shim/electron')
  await import('../src/main/index')
  await import('../src/preload/index')
  const { state } = await import('../src/main/state')
  currentRoot = () => state.book?.root ?? null
  await electron.windowLoaded
  await import('../src/renderer/src/main')

  addMenuSection('This iPad', [
    { label: 'Books and Dropbox…', click: () => void window.ck.openBookDialog().then((t) => t && electron.BrowserWindow.getAllWindows()[0]?.webContents.send('book-opened', t)) },
    { label: 'Sync with Dropbox now', click: () => void syncCurrent(false) },
    { label: 'Reload the app', click: () => void flushFs().then(() => location.reload()) }
  ])

  // The menu and the sync pill, bottom right.
  const pill = el('button', { type: 'button', title: 'Sync with Dropbox now' }, '')
  pill.onclick = () => void syncCurrent(false)
  const menuBtn = el('button', { type: 'button', 'aria-label': 'Menu' }, '☰ Menu')
  menuBtn.onclick = () => electron.openAppMenu(menuBtn)
  document.body.append(el('div', { class: 'ckw-fab' }, pill, menuBtn))
  dbx.onSyncStatus((s) => {
    pill.style.display = s.phase === 'off' ? 'none' : ''
    const ago = s.at ? Math.round((Date.now() - s.at) / 60000) : null
    pill.textContent =
      s.phase === 'syncing' ? 'Syncing…' : s.phase === 'offline' ? 'Offline: syncs later' : s.phase === 'error' ? 'Sync problem: tap to retry' : ago === null ? 'Dropbox' : ago < 1 ? 'Synced' : `Synced ${ago} min ago`
    pill.title = s.message ?? 'Sync with Dropbox now'
  })
  if (await dbx.connected()) dbx.onSyncStatus(() => undefined)

  // Keep in step: after writes settle, when coming back to the app, and every two minutes.
  let dirtyTimer: ReturnType<typeof setTimeout> | null = null
  const { onFsEvent } = await import('./shim/fs')
  onFsEvent((e) => {
    const root = currentRoot()
    if (!root || !e.path.startsWith(root + '/') || e.path.includes('/.cyberkitty/history.git')) return
    if (dirtyTimer) clearTimeout(dirtyTimer)
    dirtyTimer = setTimeout(() => void syncCurrent(), 15_000)
  })
  document.addEventListener('visibilitychange', () => {
    void flushFs()
    void syncCurrent()
  })
  window.addEventListener('online', () => void syncCurrent())
  setInterval(() => void syncCurrent(), 120_000)
  window.addEventListener('pagehide', () => void flushFs())
  if (justConnected) {
    toast('Dropbox connected. Open Menu › Books and Dropbox… to download your book.', 7000)
    void syncCurrent()
  }

  if ('serviceWorker' in navigator && location.protocol === 'https:') void navigator.serviceWorker.register('./sw.js').catch(() => undefined)
}

void start().catch((err) => {
  document.body.textContent = `CyberKitty could not start: ${err instanceof Error ? err.stack ?? err.message : String(err)}`
})

// Keep tools from tree-shaking these out of the module graph.
void rawRead
