// Small sheets for the web build: the book list, confirmations, names, file
// picks, the app menu and a sync status pill.

import type { MenuItemConstructorOptions } from './shim/electron'

const css = `
.ckw-veil{position:fixed;inset:0;background:rgba(20,20,24,.35);display:flex;align-items:center;justify-content:center;z-index:100000;font-family:Inter,system-ui,sans-serif}
.ckw-sheet{background:#fff;color:#1c1c1f;border-radius:14px;box-shadow:0 20px 60px rgba(0,0,0,.25);width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 64px);overflow:auto;padding:22px}
.ckw-sheet h2{font-size:18px;font-weight:600;margin:0 0 6px}
.ckw-sheet p{font-size:14px;line-height:1.45;color:#55555c;margin:0 0 14px}
.ckw-sheet h3{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:#77777f;margin:18px 0 6px}
.ckw-row{display:flex;align-items:center;gap:8px;padding:10px 0;border-top:1px solid #eee;font-size:15px}
.ckw-row .ckw-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ckw-row .ckw-sub{font-size:12px;color:#88888f}
.ckw-btn{font:inherit;font-size:14px;border:1px solid #d6d6dc;background:#fff;border-radius:8px;padding:8px 12px;cursor:pointer;color:#1c1c1f}
.ckw-btn.primary{background:#2b2b33;border-color:#2b2b33;color:#fff}
.ckw-btn:disabled{opacity:.5}
.ckw-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}
.ckw-input{font:inherit;font-size:15px;width:100%;box-sizing:border-box;border:1px solid #d6d6dc;border-radius:8px;padding:9px 10px}
.ckw-menu{position:fixed;background:#fff;border:1px solid #ddd;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.18);padding:6px;z-index:100001;min-width:240px;font-family:Inter,system-ui,sans-serif;font-size:14px;max-height:80vh;overflow:auto}
.ckw-menu .ckw-mh{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:#88888f;padding:8px 10px 4px}
.ckw-menu button{display:block;width:100%;text-align:left;font:inherit;background:none;border:0;padding:9px 10px;border-radius:6px;color:#1c1c1f;cursor:pointer}
.ckw-menu button:hover{background:#f2f2f5}
.ckw-menu hr{border:0;border-top:1px solid #eee;margin:4px 0}
.ckw-fab{position:fixed;left:10px;bottom:10px;z-index:99999;display:flex;gap:6px;align-items:center;font-family:Inter,system-ui,sans-serif}
.ckw-fab button{font:inherit;font-size:13px;border:1px solid #d6d6dc;background:rgba(255,255,255,.95);border-radius:999px;padding:6px 12px;color:#333;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.08)}
@media (max-width:1200px){.ckw-fab{left:132px}}
.ckw-toast{position:fixed;left:50%;bottom:56px;transform:translateX(-50%);background:#2b2b33;color:#fff;border-radius:10px;padding:10px 14px;font:14px Inter,system-ui,sans-serif;z-index:100002;max-width:calc(100vw - 32px)}
`
let styled = false
function style(): void {
  if (styled) return
  styled = true
  const s = document.createElement('style')
  s.textContent = css
  document.head.appendChild(s)
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  for (const k of kids) if (k !== null) e.append(k)
  return e
}
export function btn(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const b = el('button', { class: primary ? 'ckw-btn primary' : 'ckw-btn', type: 'button' }, label)
  b.onclick = onClick
  return b
}

export function sheet(build: (close: () => void, body: HTMLElement) => void): () => void {
  style()
  const body = el('div', { class: 'ckw-sheet' })
  const veil = el('div', { class: 'ckw-veil' }, body)
  const close = (): void => veil.remove()
  document.body.appendChild(veil)
  build(close, body)
  return close
}

export function toast(text: string, ms = 3500): void {
  style()
  const t = el('div', { class: 'ckw-toast' }, text)
  document.body.appendChild(t)
  setTimeout(() => t.remove(), ms)
}

export function confirmSheet(message: string, detail: string, buttons: string[]): Promise<number> {
  return new Promise((resolve) =>
    sheet((close, body) => {
      body.append(el('h2', {}, message), detail ? el('p', {}, detail) : null)
      const actions = el('div', { class: 'ckw-actions' })
      buttons.forEach((label, i) => actions.append(btn(label, () => (close(), resolve(i)), i === 0)))
      body.append(actions)
    })
  )
}

export function promptSheet(title: string, label: string, value: string, ok: string): Promise<string | null> {
  return new Promise((resolve) =>
    sheet((close, body) => {
      const input = el('input', { class: 'ckw-input', 'aria-label': label, placeholder: label })
      input.value = value
      const done = (v: string | null): void => (close(), resolve(v?.trim() || null))
      input.onkeydown = (e) => {
        if (e.key === 'Enter') done(input.value)
      }
      body.append(el('h2', {}, title), input, el('div', { class: 'ckw-actions' }, btn('Cancel', () => done(null)), btn(ok, () => done(input.value), true)))
      setTimeout(() => input.focus(), 50)
    })
  )
}

/** A file pick needs a tap of its own on the iPad, so it gets a sheet with the button. */
export function chooseFiles(title: string, accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) =>
    sheet((close, body) => {
      const input = el('input', { type: 'file', style: 'display:none' })
      if (accept) input.accept = accept
      input.multiple = multiple
      input.onchange = () => {
        close()
        resolve([...(input.files ?? [])])
      }
      body.append(
        el('h2', {}, title),
        el('p', {}, 'Pick from Files. Your Dropbox shows up there under Browse.'),
        input,
        el('div', { class: 'ckw-actions' }, btn('Cancel', () => (close(), resolve([]))), btn('Choose…', () => input.click(), true))
      )
    })
  )
}

export function showMenu(anchor: HTMLElement, items: MenuItemConstructorOptions[]): void {
  style()
  document.querySelector('.ckw-menu')?.remove()
  const m = el('div', { class: 'ckw-menu' })
  const add = (list: MenuItemConstructorOptions[], heading?: string): void => {
    const usable = list.filter((i) => i.type === 'separator' || i.click || i.submenu)
    if (!usable.length) return
    if (heading) m.append(el('div', { class: 'ckw-mh' }, heading))
    for (const it of usable) {
      if (it.type === 'separator') m.append(el('hr'))
      else if (it.submenu) add(it.submenu, it.label)
      else
        m.append(
          btn(it.label ?? '', () => {
            m.remove()
            it.click!()
          })
        )
    }
  }
  for (const top of items) if (top.submenu) add(top.submenu, top.label)
  for (const extra of extraMenu) add(extra.items, extra.heading)
  document.body.appendChild(m)
  const r = anchor.getBoundingClientRect()
  m.style.left = `${Math.max(8, r.left)}px`
  m.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`
  const off = (e: Event): void => {
    if (!m.contains(e.target as globalThis.Node)) {
      m.remove()
      document.removeEventListener('pointerdown', off, true)
    }
  }
  setTimeout(() => document.addEventListener('pointerdown', off, true), 0)
}
const extraMenu: { heading: string; items: MenuItemConstructorOptions[] }[] = []
export function addMenuSection(heading: string, items: MenuItemConstructorOptions[]): void {
  extraMenu.push({ heading, items })
}

let picker: (() => Promise<string | null>) | null = null
export function setBookPicker(fn: () => Promise<string | null>): void {
  picker = fn
}
export function bookPicker(): Promise<string | null> {
  return picker ? picker() : Promise.resolve(null)
}
