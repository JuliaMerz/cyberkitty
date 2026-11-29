// The conversation's memory across planner sessions. A session starts from a
// book snapshot that carries the conversation so far: a running summary of the
// older turns, then the newer turns word for word. When the word-for-word part
// grows past FOLD_AT, its oldest turns are folded into the summary in the
// background, so a later session can still be told about them. Nothing is
// thrown away: chat.json keeps every turn, log.jsonl every event, and the
// planner's search_chat tool searches both. The call that folds turns in
// also sees Claude's notebook, and can keep what matters from those turns
// there before they leave the word-for-word conversation; a book whose
// conversation came before the notebook gets it filled once from the chat.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { CYBERKITTY_BRIEFING } from '@shared/briefing'
import { linkFor } from '@shared/links'
import type { ChatEntry } from '@shared/types'
import { canCall, structured } from './gateway'
import { editNotebook, NOTEBOOK_REF, postActivity, readNotebook, readNotebookState, writeNotebookState, type NotebookEdit } from './notebook'
import { META } from './project'
import { loadSettings } from './settings'
import { requireBook, state } from './state'
import { chatStore } from './stores'

export interface ChatSummary {
  /** The last entry folded in. */
  through: string
  /** How many entries the summary covers. */
  count: number
  /** When the first and the last folded entry were written. */
  from: string
  to: string
  text: string
}

/** Turns kept word for word in a snapshot, in characters: past FOLD_AT, the oldest are folded down to KEEP. */
export const FOLD_AT = 180_000
export const KEEP = 100_000
const SUMMARY_FILE = 'chat-summary.json'

/** Chat entries being handled right now: they reach Claude as the event in hand, not as history. */
export const pendingChat = new Set<string>()

export async function readSummary(): Promise<ChatSummary | null> {
  return requireBook().readJson<ChatSummary | null>(SUMMARY_FILE, null)
}

function day(at: string): string {
  return at.slice(0, 10)
}

/** One chat entry as Claude reads it. */
export function entryLine(e: ChatEntry): string {
  const who =
    e.role === 'author'
      ? `Author${e.place ? ` (on ${e.place.label})` : ''}`
      : e.role === 'claude'
        ? e.error
          ? 'Planner (this reply failed; the author saw the error below)'
          : 'Planner'
        : 'Planner action'
  const quotes = e.passages?.length ? ` [attached: ${e.passages.map((p) => `“${p.quote}”`).join(' ')}]` : ''
  const sources = e.sources?.length ? `\n  Sources: ${e.sources.map((s) => `${s.title} <${s.url}>`).join('; ')}` : ''
  return `${who}: ${e.text.trim()}${quotes}${sources}`
}

/** Entries as lines, with a date line wherever the day changes. */
function render(entries: ChatEntry[]): string[] {
  const out: string[] = []
  let last = ''
  for (const e of entries) {
    if (day(e.at) !== last) {
      last = day(e.at)
      out.push(`--- ${last} ---`)
    }
    out.push(entryLine(e))
  }
  return out
}

function settled(all: ChatEntry[]): ChatEntry[] {
  return all.filter((e) => !e.streaming && !pendingChat.has(e.id) && e.text.trim())
}

/** The entries after the summary, which a snapshot gives word for word. */
function unsummarized(all: ChatEntry[], summary: ChatSummary | null): ChatEntry[] {
  if (!summary) return all
  const i = all.findIndex((e) => e.id === summary.through)
  return i === -1 ? all : all.slice(i + 1)
}

/** The conversation between the author and the planner as a snapshot carries it: the running summary, then the newer turns. */
export async function chatText(): Promise<string> {
  const all = settled(await chatStore.read())
  const summary = await readSummary()
  let rest = unsummarized(all, summary)
  // If folding has not caught up (it runs in the background), the oldest of the rest are left out here, never the newest.
  let left = 0
  let size = rest.reduce((n, e) => n + entryLine(e).length, 0)
  while (size > FOLD_AT && rest.length > 1) {
    size -= entryLine(rest[0]).length
    rest = rest.slice(1)
    left++
  }
  const parts: string[] = []
  if (summary) parts.push(`<earlier_summary entries="${summary.count}" from="${day(summary.from)}" to="${day(summary.to)}">\n${summary.text.trim()}\n</earlier_summary>`)
  if (left) parts.push(`(${left} turns between the summary and the turns below are left out here; search_chat finds them.)`)
  if (rest.length) parts.push(`<chat>\n${render(rest).join('\n')}\n</chat>`)
  return parts.length ? parts.join('\n') : '<chat>(no conversation yet)</chat>'
}

const ENTRIES = {
  type: 'array',
  items: { type: 'object', properties: { heading: { type: 'string' }, text: { type: 'string' } }, required: ['heading', 'text'], additionalProperties: false }
}
const FOLD_SCHEMA = { type: 'object', properties: { summary: { type: 'string' }, notebook: ENTRIES }, required: ['summary', 'notebook'], additionalProperties: false }
const FILL_SCHEMA = { type: 'object', properties: { entries: ENTRIES }, required: ['entries'], additionalProperties: false }

let folding: Promise<void> | null = null

/** Fold the oldest word-for-word turns into the summary once they pass FOLD_AT. Runs in the background after a planner turn. */
export function foldChat(): Promise<void> {
  // A failed fold (no key, the cap, a refusal) waits for the next turn; the turns stay word for word meanwhile.
  folding ??= fold()
    .catch((err: unknown) => console.error('fold:', err))
    .finally(() => {
      folding = null
    })
  return folding
}

async function fold(): Promise<void> {
  const book = requireBook()
  const all = settled(await chatStore.read())
  const summary = await readSummary()
  const rest = unsummarized(all, summary)
  let size = rest.reduce((n, e) => n + entryLine(e).length, 0)
  if (size <= FOLD_AT) return
  const chunk: ChatEntry[] = []
  for (const e of rest) {
    if (size <= KEEP) break
    chunk.push(e)
    size -= entryLine(e).length
  }
  if (!chunk.length) return
  const lane = { ...(await loadSettings()).lanes.planner, effort: 'low' as const }
  const res = await structured<{ summary?: string; notebook?: Array<{ heading: string; text: string }> }>({
    lane,
    background: true,
    maxTokens: 8000,
    fakeKey: 'fold',
    schema: FOLD_SCHEMA,
    system: [
      { type: 'text', text: CYBERKITTY_BRIEFING },
      {
        type: 'text',
        text: `You keep the running summary of the conversation between the author and the planner, the Claude they talk to in the chat. A new planner session starts from a book snapshot, and the snapshot carries this summary in place of the older turns, then the newer turns word for word. The turns themselves stay on disk, and the planner's search_chat tool finds any of them by words they contain, so the summary is what the planner knows without searching. It has the current book in front of it, so the summary need not repeat what the pages say; what it cannot get from the pages is how the two of you got there: what the author asked for and decided and why, how they reacted to what Claude offered, what they like and dislike in the collaboration, questions still open, things Claude said it would do. Keep dates, the places things were said (the page labels in parentheses), and ck: links as they appear, so the planner can point back.

This is also the last time these turns are read in full, and Claude's notebook is below as it stands. Anything from them that belongs in the notebook and is not there yet can go in as notebook entries, each one line under a heading of the notebook (or a new heading). They are written into the notebook as Claude's lines, shaded for the author until seen, shown in the chat and logged. Give none when nothing needs keeping.

Reply with the new summary in "summary" (plain text or Markdown), and the entries in "notebook".`
      }
    ],
    user: [
      `<claude_notebook>\n${(await readNotebook()).trim() || '(empty)'}\n</claude_notebook>`,
      summary ? `<summary_so_far entries="${summary.count}" from="${day(summary.from)}" to="${day(summary.to)}">\n${summary.text.trim()}\n</summary_so_far>` : '<summary_so_far>(none yet: these are the first turns)</summary_so_far>',
      `<turns_to_fold_in>\n${render(chunk).join('\n')}\n</turns_to_fold_in>`,
      'Write the summary that replaces both: the summary so far with these turns folded in. Then any notebook entries.'
    ].join('\n\n')
  })
  if (!res.summary?.trim() || state.book !== book) return
  // The notebook first, while the turns are still word for word.
  const edits: NotebookEdit[] = (res.notebook ?? []).filter((e) => e.text?.trim()).map((e) => ({ op: 'add', heading: e.heading, text: e.text }))
  if (edits.length) {
    const out = await editNotebook(edits, { source: 'fold' })
    if (out.activity) await postActivity(`${out.activity} (kept from older turns before they folded into the summary)`)
  }
  const next: ChatSummary = {
    through: chunk[chunk.length - 1].id,
    count: (summary?.count ?? 0) + chunk.length,
    from: summary?.from ?? chunk[0].at,
    to: chunk[chunk.length - 1].at,
    text: res.summary.trim()
  }
  await book.writeJson(SUMMARY_FILE, next)
}

interface Hit {
  at: string
  text: string
  score: number
}

function excerpt(text: string, terms: string[], width = 260): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= width * 2) return flat
  const lower = flat.toLowerCase()
  const at = Math.max(0, Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0)) - 80)
  return `${at > 0 ? '…' : ''}${flat.slice(at, at + width * 2).trim()}…`
}

/**
 * Search the whole conversation and the book's event log, every session,
 * for entries containing the query's words. Most words matched first, then
 * newest first.
 */
export async function searchChat(query: string, limit = 12): Promise<string> {
  const terms = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}’']+/u).filter((t) => t.length > 1))]
  if (!terms.length) return 'Give some words to search for.'
  const score = (text: string): number => {
    const lower = text.toLowerCase()
    return terms.filter((t) => lower.includes(t)).length
  }
  const hits: Hit[] = []
  for (const e of await chatStore.read()) {
    if (!e.text.trim()) continue
    const line = entryLine(e)
    const s = score(line)
    if (s) hits.push({ at: e.at, text: `[chat ${e.at.slice(0, 16).replace('T', ' ')}] ${excerpt(line, terms)}`, score: s })
  }
  try {
    const raw = await fs.readFile(requireBook().abs(`${META}/log.jsonl`), 'utf8')
    for (const l of raw.split('\n')) {
      if (!l) continue
      try {
        const e = JSON.parse(l) as { at: string; kind: string; text: string }
        // Chat turns are found in the chat itself.
        if (e.kind === 'chat' || e.kind === 'reply') continue
        const s = score(e.text)
        if (s) hits.push({ at: e.at, text: `[event] ${excerpt(e.text, terms)}`, score: s })
      } catch {
        // a torn line
      }
    }
  } catch {
    // no log yet
  }
  if (!hits.length) return `Nothing in the conversation or the book's history mentions ${terms.map((t) => `“${t}”`).join(' or ')}.`
  hits.sort((a, b) => b.score - a.score || (a.at < b.at ? 1 : -1))
  const shown = hits.slice(0, limit)
  return `${hits.length} match${hits.length === 1 ? '' : 'es'}${hits.length > shown.length ? `, the best ${shown.length}` : ''}:\n${shown.map((h) => h.text).join('\n')}`
}

/** After a crash or a quit mid-reply, a reply still marked as being written is closed off, so the chat does not wait on it forever. */
export async function healChat(): Promise<void> {
  const all = await chatStore.read()
  if (!all.some((e) => e.streaming)) return
  await chatStore.update((cur) =>
    cur.map((e) => (e.streaming ? { ...e, streaming: false, error: !e.text.trim(), text: e.text.trim() ? `${e.text.trimEnd()} …` : 'CyberKitty closed before this reply finished.' } : e))
  )
}

/** The last events of the book's log, every session, as their texts: chat turns left out (the conversation has them). */
async function recentLog(maxChars = 60_000): Promise<string> {
  let raw = ''
  try {
    raw = await fs.readFile(path.join(requireBook().root, META, 'log.jsonl'), 'utf8')
  } catch {
    return ''
  }
  const texts = raw
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const e = JSON.parse(l) as { kind?: string; text?: string }
        return e.kind === 'chat' || e.kind === 'reply' || !e.text ? [] : [e.text]
      } catch {
        return []
      }
    })
  const out: string[] = []
  let size = 0
  for (const t of texts.reverse()) {
    if (size + t.length > maxChars) break
    out.unshift(t)
    size += t.length
  }
  return out.join('\n')
}

/**
 * A book whose conversation came before the notebook gets the notebook filled
 * once, from the saved chat and the event log, and the chat says so. Tried on
 * each open until it has run (no key, the cap reached, or a failure wait for
 * the next open).
 */
export async function fillNotebook(): Promise<void> {
  const book = requireBook()
  const st = await readNotebookState()
  if (st.filled) return
  const chat = settled(await chatStore.read())
  if (!chat.some((e) => e.role === 'author')) {
    await writeNotebookState({ ...st, filled: true })
    return
  }
  if (!(await canCall())) return
  const lane = { ...(await loadSettings()).lanes.planner, effort: 'low' as const }
  const res = await structured<{ entries?: Array<{ heading: string; text: string }> }>({
    lane,
    background: true,
    maxTokens: 8000,
    fakeKey: 'notebook-fill',
    schema: FILL_SCHEMA,
    system: [
      { type: 'text', text: CYBERKITTY_BRIEFING },
      {
        type: 'text',
        text: `You are starting Claude's notebook for a book whose conversation began before the notebook existed. The conversation so far and the book's recent events are below. Give the entries the notebook would hold now had it been kept from the start: each one line, under a heading of the notebook (How we work; Decisions, and why; Open questions; What I am holding) or a heading of your own. A decision's line carries its date, its reason, and a ck: link to where it was settled when the conversation has one. They are written into the notebook as Claude's lines, shaded for the author until seen, and the chat tells the author the notebook was started. Every Claude reads the notebook on every call, so it is kept to a page or two. Reply with the entries in "entries"; none if the conversation holds nothing to keep.`
      }
    ],
    user: [`<claude_notebook>\n${(await readNotebook()).trim()}\n</claude_notebook>`, `<conversation_so_far>\n${await chatText()}\n</conversation_so_far>`, `<recent_events>\n${(await recentLog()) || '(none)'}\n</recent_events>`].join('\n\n')
  })
  if (state.book !== book) return
  const edits: NotebookEdit[] = (res.entries ?? []).filter((e) => e.text?.trim()).map((e) => ({ op: 'add', heading: e.heading, text: e.text }))
  const out = edits.length ? await editNotebook(edits, { source: 'fill' }) : null
  await writeNotebookState({ ...(await readNotebookState()), filled: true })
  const link = `[Claude’s notebook](${linkFor(NOTEBOOK_REF)})`
  await postActivity(
    out?.changed
      ? `started its notebook from your conversation so far, with ${out.changed} ${out.changed === 1 ? 'entry' : 'entries'}: ${link}. Edit anything there; your changes stick.`
      : `read your conversation so far to start its notebook and found nothing to keep yet: ${link}`
  )
}
