// Claude's notebook: notebook.md at the top of the book folder, the one page
// that is Claude's own (spec, "Claude's notebook"). Claude writes there
// directly, through the planner's write_notebook tool and when old turns fold
// into the running summary. Every write is logged in Claude's words and shown
// in the chat; the event log's comparison does not take it for the author's.
// Lines Claude wrote since the author last looked carry an `updated` shade
// that clears once seen. The author's lines (any line they wrote, or one of
// Claude's they changed) are corrections: Claude changes those only by
// suggestion.

import { makeAnchor } from '@shared/anchors'
import { linkFor } from '@shared/links'
import { docKey, isNotebookFresh, NOTEBOOK_FRESH, NOTEBOOK_PAGE, NOTEBOOK_TEMPLATE, type ChatEntry, type DocRef, type MarkRecord } from '@shared/types'
import { logEvent, ownWrite } from './eventlog'
import { addMarks, flushUi, newId, requireBook, send, state, writeDoc } from './state'
import { chatStore } from './stores'
import { suggest } from './suggest'

export const NOTEBOOK_REF: DocRef = { kind: 'page', name: NOTEBOOK_PAGE }
const STATE_FILE = 'notebook.json'

export interface NotebookState {
  /** Lines as Claude last wrote them (normalised). Any other line is the author's. */
  claudes: string[]
  /** Filled once from a conversation that came before the notebook. */
  filled?: boolean
}

export type NotebookEdit = { op: 'add'; heading: string; text: string } | { op: 'rewrite'; line: string; text: string } | { op: 'remove'; line: string }

export interface NotebookOutcome {
  /** One line per edit, for the tool result. */
  report: string[]
  /** What Claude did, for a grey line in the chat, with links. Empty when nothing changed. */
  activity: string
  changed: number
}

/** A line as compared: no list marker, quotes and spacing evened out. */
export function norm(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

const TEMPLATE_LINES = new Set(NOTEBOOK_TEMPLATE.split('\n').map(norm).filter(Boolean))
const isHeading = (l: string): boolean => /^#{1,6}\s/.test(l)
const headingText = (l: string): string => l.replace(/^#{1,6}\s+/, '').replace(/[:.\s]+$/, '').toLowerCase()

/** One entry as a line of the page: a bullet, unless it is a heading or a list item already. */
function asLine(text: string): string {
  const t = text.replace(/\s*\n\s*/g, ' ').trim()
  return isHeading(t) || /^(?:[-*+]|\d+\.)\s/.test(t) ? t : `- ${t}`
}

/** The words of a line without its list marker: what a shade or a link points at. */
function content(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim()
}

function short(s: string, max = 70): string {
  const t = content(s).replace(/\s+/g, ' ')
  return t.length <= max ? t : `${t.slice(0, max).trimEnd()}…`
}

/** Blank lines evened out: one between blocks, one around each heading. */
function tidy(lines: string[]): string {
  const out: string[] = []
  for (const l of lines) {
    const prev = out.at(-1)
    if (!l.trim()) {
      if (prev !== undefined && prev.trim()) out.push('')
      continue
    }
    if (prev !== undefined && prev.trim() && (isHeading(l) || isHeading(prev))) out.push('')
    out.push(l)
  }
  while (out.length && !out[out.length - 1].trim()) out.pop()
  return `${out.join('\n')}\n`
}

/** Where a whole line starts in the text, or -1. */
function lineAt(text: string, line: string): number {
  let at = 0
  for (const l of text.split('\n')) {
    if (l === line) return at
    at += l.length + 1
  }
  return -1
}

export async function readNotebookState(): Promise<NotebookState> {
  const s = await requireBook().readJson<NotebookState>(STATE_FILE, { claudes: [] })
  return { ...s, claudes: Array.isArray(s.claudes) ? s.claudes : [] }
}

export async function writeNotebookState(s: NotebookState): Promise<void> {
  await requireBook().writeJson(STATE_FILE, s)
}

export async function readNotebook(): Promise<string> {
  return (await requireBook().readText(NOTEBOOK_PAGE)) ?? ''
}

/** Lines of the notebook the author wrote or changed. */
export function authorsLines(text: string, s: NotebookState): string[] {
  const mine = new Set(s.claudes)
  return text
    .split('\n')
    .filter((l) => l.trim() && !/^#\s/.test(l))
    .filter((l) => !mine.has(norm(l)) && !TEMPLATE_LINES.has(norm(l)))
}

/** A book without a notebook gets one: the four headings and nothing under them. Written as Claude's, so it is not logged as the author's. */
export async function ensureNotebook(): Promise<void> {
  const b = requireBook()
  if ((await b.readText(NOTEBOOK_PAGE)) !== null) return
  await ownWrite(NOTEBOOK_REF, async () => {
    await writeDoc(NOTEBOOK_REF, NOTEBOOK_TEMPLATE)
    return { text: NOTEBOOK_TEMPLATE, result: undefined }
  })
}

function findLine(lines: string[], quote: string): number {
  const q = norm(quote)
  if (!q) throw new Error('Quote the line to change, as it reads in the notebook.')
  const exact = lines.flatMap((l, i) => (norm(l) === q && !/^#\s/.test(l) ? [i] : []))
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) throw new Error(`“${short(quote)}” is in the notebook more than once; quote more of the line.`)
  const part = lines.flatMap((l, i) => (q.length >= 12 && norm(l).includes(q) && !/^#\s/.test(l) ? [i] : []))
  if (part.length === 1) return part[0]
  if (part.length > 1) throw new Error(`“${short(quote)}” matches more than one line of the notebook; quote more of the line.`)
  throw new Error(`No line of the notebook reads “${short(quote)}”. Read it (read_doc, page notebook.md) and quote the line as it stands.`)
}

/**
 * Apply edits to the notebook in one write. Claude's own lines change in place
 * and are shaded until the author has seen them; a line of the author's gets a
 * suggestion instead. Logged as Claude's, never as an author edit.
 */
export async function editNotebook(edits: NotebookEdit[], opts: { source: 'chat' | 'fold' | 'fill'; chatId?: string }): Promise<NotebookOutcome> {
  const b = requireBook()
  await flushUi()
  await ensureNotebook()
  const st = await readNotebookState()
  const mine = new Set(st.claudes)
  const claudes = (l: string): boolean => mine.has(norm(l)) || TEMPLATE_LINES.has(norm(l))
  const before = await readNotebook()
  const lines = before.replace(/\n$/, '').split('\n')
  const report: string[] = []
  const acts: string[] = []
  const logLines: string[] = []
  const fresh: string[] = []
  const gone: string[] = []
  const suggestions: Array<{ quote: string; replacement: string; note: string }> = []

  for (const e of edits) {
    try {
      if (e.op === 'add') {
        const line = asLine(e.text)
        if (!content(line)) throw new Error('An entry needs words.')
        if (lines.some((l) => norm(l) === norm(line))) {
          report.push(`Already in the notebook: “${short(line)}”.`)
          continue
        }
        const heading = e.heading.replace(/^#+\s*/, '').trim() || 'What I am holding'
        let h = lines.findIndex((l) => /^#{2,6}\s/.test(l) && headingText(l) === headingText(`## ${heading}`))
        if (h === -1) {
          lines.push('', `## ${heading}`)
          h = lines.length - 1
          mine.add(norm(`## ${heading}`))
        }
        let end = h + 1
        while (end < lines.length && !isHeading(lines[end])) end++
        let at = end
        while (at > h + 1 && !lines[at - 1].trim()) at--
        lines.splice(at, 0, line)
        mine.add(norm(line))
        fresh.push(line)
        report.push(`Added under “${heading}”: ${line}`)
        acts.push(`added [“${short(line)}”](${linkFor(NOTEBOOK_REF, content(line).slice(0, 60))})`)
        logLines.push(`- added under “${heading}”: ${line}`)
      } else {
        const i = findLine(lines, e.line)
        const old = lines[i]
        if (e.op === 'rewrite') {
          const kept = /^\s*(?:[-*+]|\d+\.)\s/.exec(old)?.[0]
          const line = isHeading(old) ? `${/^#+/.exec(old)![0]} ${content(e.text).replace(/^#+\s*/, '')}` : kept && !/^(?:[-*+]|\d+\.)\s/.test(e.text.trim()) ? `${kept}${e.text.replace(/\s*\n\s*/g, ' ').trim()}` : asLine(e.text)
          if (!claudes(old)) {
            suggestions.push({ quote: content(old), replacement: content(line), note: 'a change Claude would make to a line of yours in its notebook' })
            report.push(`That line is the author's (they wrote or changed it), so the change waits for them as a suggestion: “${short(old)}” → “${short(line)}”.`)
            continue
          }
          lines[i] = line
          mine.delete(norm(old))
          mine.add(norm(line))
          gone.push(old)
          fresh.push(line)
          report.push(`Rewrote “${short(old)}” as: ${line}`)
          acts.push(`rewrote [“${short(line)}”](${linkFor(NOTEBOOK_REF, content(line).slice(0, 60))})`)
          logLines.push(`- rewrote “${content(old)}” as: ${line}`)
        } else {
          if (!claudes(old)) {
            suggestions.push({ quote: old.trim(), replacement: '', note: 'a line of yours Claude would remove from its notebook' })
            report.push(`That line is the author's (they wrote or changed it), so removing it waits for them as a suggestion: “${short(old)}”.`)
            continue
          }
          lines.splice(i, 1)
          mine.delete(norm(old))
          gone.push(old)
          report.push(`Removed: “${short(old)}”.`)
          acts.push(`removed “${short(old)}”`)
          logLines.push(`- removed: “${content(old)}”`)
        }
      }
    } catch (err) {
      report.push(`Not done: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const text = tidy(lines)
  const changed = logLines.length
  if (changed && text !== before) {
    await ownWrite(NOTEBOOK_REF, async () => {
      await writeDoc(NOTEBOOK_REF, text)
      return { text, result: undefined }
    })
    // Lines no longer on the page are no one's; keep the record to what is there.
    const present = new Set(text.split('\n').map(norm))
    await writeNotebookState({ ...st, claudes: [...mine].filter((l) => present.has(l)) })
    const at = new Date().toISOString()
    const marks: MarkRecord[] = []
    for (const line of fresh) {
      const i = lineAt(text, line)
      if (i === -1) continue
      const lead = line.length - line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').length
      marks.push({ id: newId('m'), kind: 'updated', file: 'prose', anchor: makeAnchor(text, i + lead, i + line.length), origin: { source: 'chat', note: NOTEBOOK_FRESH, at, chatId: opts.chatId } })
    }
    if (!state.openDocs.has(docKey(NOTEBOOK_REF))) {
      // Closed: drop the shades of lines Claude has just replaced, so one line wears one shade.
      const was = new Set(gone.map(norm))
      const cur = (await b.readDoc(NOTEBOOK_REF)).marks.filter((m) => !(isNotebookFresh(m) && was.has(norm(m.anchor.quote))))
      await b.writeDocMarks(NOTEBOOK_REF, [...cur, ...marks])
      send('book-dirty')
    } else await addMarks(NOTEBOOK_REF, marks)
    const by = opts.source === 'fold' ? ', keeping what mattered from older turns before they folded into the summary' : opts.source === 'fill' ? ', filling it in from the conversation so far' : ''
    logEvent('planner', `Claude wrote in its notebook (${NOTEBOOK_PAGE})${by}:\n${logLines.join('\n')}`, { kind: 'action', ...(opts.source === 'chat' ? { via: 'planner' as const } : {}) })
  }
  for (const s of suggestions) {
    try {
      await suggest({ ref: NOTEBOOK_REF, quote: s.quote, replacement: s.replacement, note: s.note, source: 'chat', chatId: opts.chatId })
      acts.push(`suggested a change to [a line of yours](${linkFor(NOTEBOOK_REF, s.quote.slice(0, 60))})`)
    } catch (err) {
      report.push(`Not done: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { report, activity: acts.length ? `wrote in its notebook: ${acts.join('; ')}` : '', changed }
}

/** A grey line in the chat for work done outside a planner turn (a fold, the first fill). */
export async function postActivity(text: string): Promise<void> {
  const entry: ChatEntry = { id: newId('a'), role: 'activity', text, at: new Date().toISOString() }
  const next = await chatStore.update((e) => [...e, entry])
  send('chat', next)
}
