// Moving a folder (a chapter, a part, a notes folder) changes the id of
// everything in it, because ids are paths. The Book moves the files and their
// sidecars; this rewrites the ids that CyberKitty keeps elsewhere under
// .cyberkitty/ (the chat and its links, summaries, alerts, change specs, the
// bible's sources), through each store so no write interleaves. The event log
// is history and keeps the old ids; its comparison logs the move itself.

import type { Placement } from '@shared/types'
import { requireBook } from './state'
import { alertStore, bibleStore, changeStore, chatStore, diagramStore, summaryStore } from './stores'

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Replace an id, and every id under it, wherever it appears in a value: whole strings, inside text (ck: links), and object keys. */
export function replaceIds<T>(value: T, from: string, to: string): T {
  // An id ends at a slash, a quote, whitespace, a bracket or the end; never mid-name (01-the-harbor vs 01-the-harbor-2).
  const re = new RegExp(`${escape(from)}(?=[/"'\\s)\\]#?>]|$)`, 'g')
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.includes(from) ? v.replace(re, to) : v
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.includes(from) ? k.replace(re, to) : k, walk(x)]))
    return v
  }
  return walk(value) as T
}

export async function rewriteIds(from: string, to: string): Promise<void> {
  if (from === to) return
  const swap = <T>(cur: T): T => replaceIds(cur, from, to)
  await chatStore.update(swap)
  await summaryStore.update(swap)
  await alertStore.update(swap)
  await changeStore.update(swap)
  await diagramStore.update(swap)
  await bibleStore.update(swap)
  const b = requireBook()
  const summary = await b.readJson<unknown>('chat-summary.json', null)
  if (summary) await b.writeJson('chat-summary.json', swap(summary))
}

/** Move a chapter or part and carry its ids everywhere. */
export async function moveManuscriptFolder(id: string, at: Placement): Promise<string> {
  const to = await requireBook().moveManuscriptFolder(id, at)
  await rewriteIds(id, to)
  return to
}

/** Move or rename a notes folder and carry its ids everywhere. */
export async function moveNoteFolder(id: string, parent: string, name?: string): Promise<string> {
  const to = await requireBook().moveNoteFolder(id, parent, name)
  await rewriteIds(id, to)
  return to
}
