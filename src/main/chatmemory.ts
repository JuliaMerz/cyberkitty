// The conversation's memory across planner sessions. A session starts from a
// book snapshot that carries the conversation so far: a running summary of the
// older turns, then the newer turns word for word. When the word-for-word part
// grows past FOLD_AT, its oldest turns are folded into the summary in the
// background, so a later session can still be told about them. Nothing is
// thrown away: chat.json keeps every turn, log.jsonl every event, and the
// planner's search_chat tool searches both.

import { promises as fs } from 'node:fs'
import { CYBERKITTY_BRIEFING } from '@shared/briefing'
import type { ChatEntry } from '@shared/types'
import { streamText } from './gateway'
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

let folding: Promise<void> | null = null

/** Fold the oldest word-for-word turns into the summary once they pass FOLD_AT. Runs in the background after a planner turn. */
export function foldChat(): Promise<void> {
  folding ??= fold().finally(() => {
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
  const res = await streamText({
    lane,
    background: true,
    maxTokens: 8000,
    system: [
      { type: 'text', text: CYBERKITTY_BRIEFING },
      {
        type: 'text',
        text: `You keep the running summary of the conversation between the author and the planner, the Claude they talk to in the chat. A new planner session starts from a book snapshot, and the snapshot carries this summary in place of the older turns, then the newer turns word for word. The turns themselves stay on disk, and the planner's search_chat tool finds any of them by words they contain, so the summary is what the planner knows without searching. It has the current book in front of it, so the summary need not repeat what the pages say; what it cannot get from the pages is how the two of you got there: what the author asked for and decided and why, how they reacted to what Claude offered, what they like and dislike in the collaboration, questions still open, things Claude said it would do. Keep dates, the places things were said (the page labels in parentheses), and ck: links as they appear, so the planner can point back. Reply with the new summary only, as plain text or Markdown.`
      }
    ],
    user: [
      summary ? `<summary_so_far entries="${summary.count}" from="${day(summary.from)}" to="${day(summary.to)}">\n${summary.text.trim()}\n</summary_so_far>` : '<summary_so_far>(none yet: these are the first turns)</summary_so_far>',
      `<turns_to_fold_in>\n${render(chunk).join('\n')}\n</turns_to_fold_in>`,
      'Write the summary that replaces both: the summary so far with these turns folded in.'
    ].join('\n\n')
  })
  if (res.refused || !res.text.trim() || state.book !== book) return
  const next: ChatSummary = {
    through: chunk[chunk.length - 1].id,
    count: (summary?.count ?? 0) + chunk.length,
    from: summary?.from ?? chunk[0].at,
    to: chunk[chunk.length - 1].at,
    text: res.text.trim()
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
