// Claude's own words written straight into planning text: scene notes, chapter
// intents, direction pages, the style page, bible.md and notes. Added text
// lands in the file at once, shaded unreviewed. Claude may rewrite or remove
// its own unreviewed words the same way; any change that touches the author's
// words (anything not shaded as Claude's) becomes a suggestion instead. Prose
// never goes through here: it is the writer's.
//
// Also here: revising or withdrawing a suggestion of Claude's that is still
// waiting, which lives only in the sidecar, not in the file.

import { healMarks, makeAnchor, paragraphs } from '@shared/anchors'
import { docKey, isNotebookFresh, isSampleId, NOTEBOOK_PAGE, type DocRef, type MarkRecord } from '@shared/types'
import { forgetMarks, knowMarks, logEvent, ownWrite } from './eventlog'
import { flushUi, newId, requireBook, send, state, writeDoc } from './state'
import { locate, suggest } from './suggest'

export type PageEdit = { op: 'add'; after_quote?: string; text: string } | { op: 'rewrite'; quote: string; text: string } | { op: 'remove'; quote: string }

export interface PageWriteOutcome {
  /** One line per edit, for the tool result. */
  report: string[]
  /** What happened, for the grey line in the chat. Empty when nothing did. */
  acts: string[]
  /** Edits that went into the file. */
  written: number
  /** Edits that became suggestions because they touched the author's words. */
  suggested: number
}

interface Live {
  record: MarkRecord
  from: number
  to: number
}

const SHADES: MarkRecord['kind'][] = ['unreviewed', 'updated']
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s/
const hasWords = (s: string): boolean => /[\p{L}\p{N}]/u.test(s)

function short(s: string, max = 70): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : `${t.slice(0, max).trimEnd()}…`
}

/** Planning text only: prose is the writer's, and the notebook has its own tool. */
export function checkPlanning(ref: DocRef): void {
  if (ref.kind === 'scene' && ref.file === 'prose') throw new Error('Prose is the writer’s job. Use rewrite_prose or draft_prose with a brief.')
  if (ref.kind === 'page' && ref.name === NOTEBOOK_PAGE) throw new Error('Your notebook has its own tool: write_notebook.')
  if (ref.kind === 'note' && isSampleId(ref.id))
    throw new Error('A style sample is the author’s own prose, which the writer matches, so Claude’s words never go into one. Talk about the samples in the chat, or suggest on the style page (style.md).')
}

/** Claude's in-file shades that overlap [from, to), if every word there is under one; null when any word is the author's. */
function claudesOnly(live: Live[], text: string, from: number, to: number): Live[] | null {
  const cover = live.filter((m) => SHADES.includes(m.record.kind) && !isNotebookFresh(m.record) && m.from < to && from < m.to)
  // List markers, heading marks and spacing belong to no one.
  for (let i = from; i < to; i++) {
    if (/[\s\-*+#>.]/.test(text[i])) continue
    if (!cover.some((m) => m.from <= i && i < m.to)) return null
  }
  return cover
}

/** Trim a range to its words; null when nothing with letters or digits is left. */
function trimmed(text: string, from: number, to: number): { from: number; to: number } | null {
  while (from < to && /\s/.test(text[from])) from++
  while (to > from && /\s/.test(text[to - 1])) to--
  return to > from && hasWords(text.slice(from, to)) ? { from, to } : null
}

/**
 * Apply Claude's edits to one planning document in one write. Edits apply in
 * order, each quote found in the text as the edits before it left it.
 */
export async function writeInDoc(ref: DocRef, edits: PageEdit[], opts: { chatId?: string; label: string }): Promise<PageWriteOutcome> {
  checkPlanning(ref)
  const b = requireBook()
  await flushUi()
  const doc = await b.readDoc(ref)
  if (doc.text === null) throw new Error('That document does not exist yet. create_chapter, create_scene and start_note make new ones.')
  const base = doc.text
  let text = base
  const healed = healMarks(text, doc.marks)
  let live: Live[] = healed.marks.map((record) => ({ record, from: healed.ranges.get(record.id)!.from, to: healed.ranges.get(record.id)!.to }))
  const at = new Date().toISOString()
  const fresh = (from: number, to: number): Live => ({
    record: { id: newId('m'), kind: 'unreviewed', file: ref.kind === 'scene' ? ref.file : 'prose', anchor: makeAnchor(text, from, to), origin: { source: 'chat', note: 'written in the chat', at, chatId: opts.chatId } },
    from,
    to
  })
  const out: PageWriteOutcome = { report: [], acts: [], written: 0, suggested: 0 }
  const logLines: string[] = []
  const waiting: Array<{ quote: string; replacement: string; note: string }> = []

  /** Replace [from, to) with `insert`, carrying every mark outside it along. */
  const apply = (from: number, to: number, insert: string): void => {
    const d = insert.length - (to - from)
    text = text.slice(0, from) + insert + text.slice(to)
    live = live.map((m) => ({ ...m, from: m.from < from ? m.from : m.from >= to ? m.from + d : from, to: m.to <= from ? m.to : m.to > to ? m.to + d : from + insert.length }))
  }
  /** Suggestions over words that are about to change no longer apply. */
  const dropStale = (from: number, to: number): void => {
    for (const m of live.filter((x) => x.record.kind === 'suggested' && x.from < to && from < x.to)) {
      out.report.push(`Your waiting suggestion over “${short(m.record.anchor.quote)}” no longer applies, so it was withdrawn.`)
    }
    live = live.filter((x) => !(x.record.kind === 'suggested' && x.from < to && from < x.to))
  }
  /**
   * Change [from, to) inside Claude's own shades: a single shade grows or
   * shrinks with the words; across several, the pieces outside keep their
   * shades and the new words get one of their own.
   */
  const changeOwn = (cover: Live[], from: number, to: number, insert: string): void => {
    dropStale(from, to)
    if (cover.length === 1) {
      const m = cover[0]
      const lo = Math.min(m.from, from)
      const hi = Math.max(m.to, to) + insert.length - (to - from)
      live = live.filter((x) => x !== m)
      apply(from, to, insert)
      const r = trimmed(text, lo, hi)
      if (r) live.push({ record: m.record, ...r })
      return
    }
    const pieces: Array<{ record: MarkRecord; from: number; to: number }> = []
    for (const m of cover) {
      if (m.from < from) pieces.push({ record: m.record, from: m.from, to: from })
      if (m.to > to) pieces.push({ record: { ...m.record, id: newId('m') }, from: to, to: m.to })
    }
    live = live.filter((x) => !cover.includes(x))
    apply(from, to, insert)
    const d = insert.length - (to - from)
    for (const p of pieces) {
      const r = p.from >= to ? trimmed(text, p.from + d, p.to + d) : trimmed(text, p.from, p.to)
      if (r) live.push({ record: p.record, ...r })
    }
    const r = trimmed(text, from, from + insert.length)
    if (r) live.push(fresh(r.from, r.to))
  }

  for (const e of edits) {
    try {
      if (e.op === 'add') {
        const add = e.text.trim()
        if (!add) throw new Error('An addition needs words.')
        const item = LIST_ITEM.test(add)
        const end = text.replace(/\s+$/, '').length
        let pos = end
        if (e.after_quote) {
          const r = locate(text, e.after_quote)
          if (!r) throw new Error(`Could not find “${short(e.after_quote)}”. Read the document again and quote it exactly.`)
          // A list item goes after the quoted line when that line is a list item; anything else after the quoted paragraph.
          const ls = text.lastIndexOf('\n', Math.max(0, r.to - 1)) + 1
          const le = text.indexOf('\n', ls)
          const inList = item && LIST_ITEM.test(text.slice(ls, le === -1 ? text.length : le))
          const cut = inList ? text.indexOf('\n', r.to) : text.indexOf('\n\n', r.to)
          pos = cut === -1 ? end : Math.min(cut, end)
        }
        const before = text.slice(0, pos)
        const lineBefore = before.slice(before.lastIndexOf('\n') + 1)
        const sep = !before.trim() ? '' : item && LIST_ITEM.test(lineBefore) ? '\n' : '\n\n'
        const start = before.trim() ? pos : 0
        dropStale(start, start)
        apply(start, start, sep + add)
        const from = start + sep.length
        for (const p of paragraphs(add)) live.push(fresh(from + p.from, from + p.to))
        out.written++
        out.report.push(`Added${e.after_quote ? ` after “${short(e.after_quote, 50)}”` : ' at the end'}: ${short(add, 120)}`)
        logLines.push(`- added${e.after_quote ? ` after “${short(e.after_quote, 80)}”` : ' at the end'}: ${add}`)
        out.acts.push('added to')
      } else {
        const r = locate(text, e.quote)
        if (!r) throw new Error(`Could not find “${short(e.quote)}”. Read the document again and quote it exactly.`)
        const quoted = text.slice(r.from, r.to)
        const replacement = e.op === 'rewrite' ? e.text : ''
        const cover = claudesOnly(live, text, r.from, r.to)
        if (!cover || !cover.length) {
          waiting.push({ quote: quoted, replacement, note: e.op === 'rewrite' ? 'a change to words of yours' : 'words of yours Claude would take out' })
          out.report.push(`“${short(quoted)}” is the author’s (not shaded as yours), so the ${e.op === 'rewrite' ? 'change' : 'removal'} waits for them as a suggestion.`)
          continue
        }
        let from = r.from
        let to = r.to
        if (e.op === 'remove') {
          // Whole lines go with their line break, and a whole paragraph with one blank line.
          const ls = text.lastIndexOf('\n', from - 1) + 1
          const le = text.indexOf('\n', to)
          if (!text.slice(ls, from).trim() && !text.slice(to, le === -1 ? text.length : le).trim()) {
            if (le === -1) {
              from = text.slice(0, ls).replace(/\s+$/, '').length
              to = text.length
            } else {
              from = ls
              to = le + 1
              if (ls === 0 || text.slice(0, ls).endsWith('\n\n')) while (to < text.length && text[to] === '\n') to++
              if (to >= text.length && from > 0) from = text.slice(0, from).replace(/\s+$/, '').length
            }
          }
        }
        changeOwn(cover, from, to, replacement)
        out.written++
        if (e.op === 'rewrite') {
          out.report.push(`Rewrote your words “${short(quoted, 50)}” as: ${short(replacement, 120)}`)
          logLines.push(`- rewrote its own words “${short(quoted, 200)}” as: ${replacement}`)
          out.acts.push('rewrote its words in')
        } else {
          out.report.push(`Removed your words: “${short(quoted)}”`)
          logLines.push(`- removed its own words: “${short(quoted, 200)}”`)
          out.acts.push('took its words out of')
        }
      }
    } catch (err) {
      out.report.push(`Not done: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (text !== base) {
    if (!text.endsWith('\n')) text += '\n'
    const records = live.map((m) => ({ ...m.record, anchor: makeAnchor(text, m.from, m.to) }))
    const ids = new Set(records.map((m) => m.id))
    forgetMarks(
      ref,
      doc.marks.filter((m) => !ids.has(m.id)).map((m) => m.id)
    )
    await ownWrite(ref, async () => {
      await writeDoc(ref, text, { base, marks: records })
      if (!state.openDocs.has(docKey(ref))) await b.writeDocMarks(ref, records)
      return { text, result: undefined }
    })
    send('book-dirty')
    logEvent('planner', `Claude wrote in ${opts.label}, its words shaded unreviewed:\n${logLines.join('\n')}`, { kind: 'action', via: 'planner' })
  }
  for (const s of waiting) {
    try {
      await suggest({ ref, quote: s.quote, replacement: s.replacement, note: s.note, source: 'chat', chatId: opts.chatId })
      out.suggested++
    } catch (err) {
      out.report.push(`Not done: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return out
}

// ---- Suggestions still waiting ---------------------------------------------

const evened = (s: string): string =>
  s
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/…$/, '')
    .trim()

/** The one waiting suggestion whose proposed words (or, failing that, the words it would replace) contain the quote. */
export function findSuggestion(marks: MarkRecord[], quote: string): MarkRecord {
  const q = evened(quote)
  if (!q) throw new Error('Quote some of the suggestion’s proposed words.')
  const waiting = marks.filter((m) => m.kind === 'suggested' && m.replacement !== undefined)
  if (!waiting.length) throw new Error('No suggestion is waiting in that document.')
  let hits = waiting.filter((m) => evened(m.replacement!).includes(q))
  if (!hits.length) hits = waiting.filter((m) => evened(m.anchor.quote).includes(q))
  if (hits.length === 1) return hits[0]
  const list = waiting.map((m) => `- “${short(m.replacement!, 80)}”${m.insert === 'after' ? ` after “${short(m.anchor.quote, 40)}”` : ` in place of “${short(m.anchor.quote, 40)}”`}`).join('\n')
  if (hits.length > 1) throw new Error(`More than one waiting suggestion matches “${short(quote)}”; quote more of its words. Waiting there:\n${list}`)
  throw new Error(`No waiting suggestion there reads “${short(quote)}”. Waiting there:\n${list}`)
}

/** Swap marks in a document's sidecar, or in its editor when it is open there (the editor owns the sidecar while open). */
async function changeMarks(ref: DocRef, remove: string[], add: MarkRecord[]): Promise<void> {
  const key = docKey(ref)
  forgetMarks(ref, remove)
  knowMarks(ref, add)
  if (state.openDocs.has(key)) send('marks-changed', { key, remove, add })
  else {
    const b = requireBook()
    const cur = (await b.readDoc(ref)).marks.filter((m) => !remove.includes(m.id))
    await b.writeDocMarks(ref, [...cur, ...add])
  }
  send('book-dirty')
}

/** Withdraw a waiting suggestion: it leaves the page, and the file is as it was. */
export async function withdrawSuggestion(ref: DocRef, quote: string, label: string, why?: string): Promise<MarkRecord> {
  await flushUi()
  const rec = findSuggestion((await requireBook().readDoc(ref)).marks, quote)
  await changeMarks(ref, [rec.id], [])
  logEvent('planner', `Claude withdrew its suggestion in ${label}: “${short(rec.replacement ?? '', 200)}”${rec.insert === 'after' ? '' : ` in place of “${short(rec.anchor.quote, 120)}”`}${why ? ` (${why})` : ''}.`, { kind: 'review', via: 'planner' })
  return rec
}

/** Put new words in a waiting suggestion, in the same place. The author sees it change where it is. */
export async function reviseSuggestion(ref: DocRef, rec: MarkRecord, replacement: string, label: string, note?: string, chatId?: string): Promise<MarkRecord> {
  const next: MarkRecord = { ...rec, id: newId('s'), replacement, origin: { ...rec.origin, note: note || rec.origin.note, at: new Date().toISOString(), chatId: chatId ?? rec.origin.chatId } }
  await changeMarks(ref, [rec.id], [next])
  logEvent(
    'planner',
    `Claude revised its waiting suggestion in ${label}: now “${short(replacement, 200)}”${rec.insert === 'after' ? '' : ` in place of “${short(rec.anchor.quote, 120)}”`} (it had suggested “${short(rec.replacement ?? '', 200)}”). It waits for the author.`,
    { kind: 'review', via: 'planner' }
  )
  return next
}
