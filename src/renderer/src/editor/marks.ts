// Claude's marks inside an editor. Each mark is a faint shade behind the text.
// Hovering it opens a few icon-sized buttons that float at the end of the
// shade, so nothing on the page moves. The window stays while the pointer is
// on the shade or the window, and for a moment after it leaves, so it can be
// reached from anywhere in a long paragraph. When the author edits inside
// Claude's words, only the words they typed lose the shade: the rest stays
// Claude's, unreviewed, until accepted. Accepting, by hover, selection or all
// at once, is one undo step like any edit.
//
// A suggestion is not in the file yet: the words it would replace are struck
// through, and the proposed words follow, dashed and paler. Accept puts them
// in the file; Reject drops them.

import { invertedEffects } from '@codemirror/commands'
import { Annotation, EditorState, Facet, StateEffect, StateField, type Transaction } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, showTooltip, type Tooltip, type TooltipView, ViewPlugin, WidgetType } from '@codemirror/view'
import { makeAnchor, paragraphs, type Resolved } from '@shared/anchors'
import { isNotebookFresh, type MarkKind, type MarkRecord, type SceneFile } from '@shared/types'

/** Annotates transactions made by Claude or by reloading from disk, which never review anything. */
export const machineEdit = Annotation.define<'claude' | 'external'>()

export interface LiveMark {
  record: MarkRecord
  from: number
  to: number
}

/** What an editor can ask of the page around it. */
export interface EditorHooks {
  alternatives?: (view: EditorView, from: number, to: number) => void
  /** Other versions of a suggestion's proposed words; picking one accepts it. */
  suggestionAlternatives?: (view: EditorView, record: MarkRecord, from: number, to: number) => void
  attach?: (view: EditorView, from: number, to: number) => void
  openAlert?: (id: string) => void
  humanize?: (view: EditorView, tool: string, from: number, to: number) => void
}
export const editorHooks = Facet.define<EditorHooks, EditorHooks>({ combine: (v) => v[0] ?? {} })

export const setMarks = StateEffect.define<Array<{ record: MarkRecord; range: Resolved | { from: number; to: number } }>>()
export const addMarks = StateEffect.define<Array<{ record: MarkRecord; from: number; to: number }>>()
export const removeMark = StateEffect.define<string>()
export const removeAlertMarks = StateEffect.define<string>()

/** Marks taken away by something the author did (accepting, editing): undo brings them back. */
export const dropMarks = StateEffect.define<string[]>()
/** Marks put in place by something the author did or undid (an edit's remaining pieces, an undo). */
export const putMarks = StateEffect.define<Array<{ record: MarkRecord; from: number; to: number }>>({
  map: (v, ch) => v.map((m) => ({ ...m, from: ch.mapPos(m.from, 1), to: ch.mapPos(m.to, -1) })).filter((m) => m.from < m.to)
})

/** The history's inverse of dropMarks and putMarks, so accepting and editing undo like text. */
const invertMarks = invertedEffects.of((tr) => {
  const dropped: string[] = []
  const put: string[] = []
  for (const e of tr.effects) {
    if (e.is(dropMarks)) dropped.push(...e.value)
    else if (e.is(putMarks)) put.push(...e.value.map((m) => m.record.id))
  }
  if (!dropped.length && !put.length) return []
  const before = liveMarks(tr.startState).filter((m) => dropped.includes(m.record.id))
  const out: StateEffect<unknown>[] = []
  if (put.length) out.push(dropMarks.of(put))
  if (before.length) out.push(putMarks.of(before.map((m) => ({ record: m.record, from: m.from, to: m.to }))))
  return out
})

function deco(record: MarkRecord): Decoration {
  const cls =
    record.kind === 'suggested'
      ? record.insert === 'after'
        ? 'ck-sug-anchor'
        : 'ck-mark ck-suggested ck-sug-replace'
      : `ck-mark ck-${record.kind}`
  return Decoration.mark({ class: cls, attributes: { 'data-mark-id': record.id }, inclusive: false, record })
}

export const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let set = value.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setMarks)) {
        set = Decoration.set(
          e.value.filter((m) => m.range.from < m.range.to).map((m) => deco(m.record).range(m.range.from, m.range.to)),
          true
        )
      } else if (e.is(addMarks)) {
        set = set.update({ add: e.value.filter((m) => m.from < m.to).map((m) => deco(m.record).range(m.from, m.to)), sort: true })
      } else if (e.is(removeMark)) {
        set = set.update({ filter: (_f, _t, d) => (d.spec.record as MarkRecord).id !== e.value })
      } else if (e.is(dropMarks)) {
        const ids = new Set(e.value)
        set = set.update({ filter: (_f, _t, d) => !ids.has((d.spec.record as MarkRecord).id) })
      } else if (e.is(putMarks)) {
        set = set.update({ add: e.value.filter((m) => m.from < m.to).map((m) => deco(m.record).range(m.from, m.to)), sort: true })
      } else if (e.is(removeAlertMarks)) {
        set = set.update({ filter: (_f, _t, d) => (d.spec.record as MarkRecord).alertId !== e.value })
      }
    }
    return set
  },
  provide: (f) => EditorView.decorations.from(f)
})

/** Ids of unreviewed or updated marks this author edit lands in. */
export function touchedByAuthor(value: DecorationSet, tr: Transaction): string[] {
  const touched: string[] = []
  value.between(0, tr.startState.doc.length, (from, to, d) => {
    const rec = d.spec.record as MarkRecord
    if (rec.kind !== 'unreviewed' && rec.kind !== 'updated') return
    let hit = false
    tr.changes.iterChanges((fA, tA, _fB, _tB, inserted) => {
      if (fA < to && tA > from) hit = true
      else if (fA === tA && fA > from && fA < to) hit = true
      // Typing onto either end of the paragraph is editing it; starting a new line is not.
      else if (fA === tA && (fA === from || fA === to) && !inserted.toString().includes('\n')) hit = true
    })
    if (hit) touched.push(rec.id)
  })
  return touched
}

const WORD = /[\p{L}\p{N}'’]/u
const HAS_WORD = /[\p{L}\p{N}]/u

/**
 * What stays Claude's of a shaded passage after an author edit: the words
 * they did not touch, mapped into the new text. A deletion leaves the shade
 * whole around the gap; typed words split it, and a word the author typed
 * into the middle of becomes theirs whole. Null when the edit did not reach
 * inside the passage.
 */
export function remainingPieces(tr: Transaction, from: number, to: number): Array<{ from: number; to: number }> | null {
  const old = tr.startState.doc
  const doc = tr.newDoc
  const wordAt = (d: typeof old, pos: number): boolean => pos >= 0 && pos < d.length && WORD.test(d.sliceString(pos, pos + 1))
  let inside = false
  const cuts: Array<{ from: number; to: number; inWordLeft: boolean; inWordRight: boolean }> = []
  const mf = tr.changes.mapPos(from, 1)
  const mt = tr.changes.mapPos(to, -1)
  tr.changes.iterChanges((fA, tA, fB, tB) => {
    if ((fA < to && tA > from) || (fA === tA && fA > from && fA < to)) inside = true
    // Typed words inside the passage are the author's.
    if (tB > fB && fB < mt && tB > mf) {
      cuts.push({
        from: Math.max(fB, mf),
        to: Math.min(tB, mt),
        // The edit began or ended inside one of Claude's words: that word is the author's now.
        inWordLeft: wordAt(old, fA - 1) && wordAt(old, fA),
        inWordRight: wordAt(old, tA - 1) && wordAt(old, tA)
      })
    }
  })
  if (!inside) return null
  const pieces: Array<{ from: number; to: number }> = []
  let start = mf
  let snapStart = false
  for (const c of [...cuts, { from: mt, to: mt, inWordLeft: false, inWordRight: false }]) {
    let a = start
    let b = c.from
    if (snapStart) while (a < b && wordAt(doc, a)) a++
    if (c.inWordLeft) while (b > a && wordAt(doc, b - 1)) b--
    while (a < b && /\s/.test(doc.sliceString(a, a + 1))) a++
    while (b > a && /\s/.test(doc.sliceString(b - 1, b))) b--
    if (b > a && HAS_WORD.test(doc.sliceString(a, b))) pieces.push({ from: a, to: b })
    start = c.to
    snapStart = c.inWordRight
  }
  return pieces
}

/**
 * An author edit inside Claude's unreviewed or updated words: the mark keeps
 * only the words they did not touch, as one or more pieces (the first keeps
 * its id), and the history can put it back whole on undo.
 */
const splitOnEdit = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged || tr.annotation(machineEdit) || tr.isUserEvent('undo') || tr.isUserEvent('redo')) return null
  const drop: string[] = []
  const put: Array<{ record: MarkRecord; from: number; to: number }> = []
  tr.startState.field(marksField, false)?.between(0, tr.startState.doc.length, (from, to, d) => {
    const rec = d.spec.record as MarkRecord
    if (rec.kind !== 'unreviewed' && rec.kind !== 'updated') return
    const pieces = remainingPieces(tr, from, to)
    if (!pieces) return
    drop.push(rec.id)
    // What the author had accepted no longer matches these words.
    const { acceptedText: _accepted, ...kept } = rec
    void _accepted
    pieces.forEach((p, i) => put.push({ record: { ...kept, id: i === 0 ? rec.id : newMarkId() }, from: p.from, to: p.to }))
  })
  return drop.length ? { effects: [dropMarks.of(drop), putMarks.of(put)] } : null
})

class SuggestionWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly text: string,
    readonly block: boolean
  ) {
    super()
  }
  eq(other: SuggestionWidget): boolean {
    return other.id === this.id && other.text === this.text
  }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('span')
    el.className = `ck-suggestion${this.block ? ' block' : ''}`
    el.setAttribute('data-mark-id', this.id)
    el.textContent = this.text
    // The proposed words are not in the file, so there is nothing to put a cursor in: a press on
    // them leaves the cursor where it was and opens their window at once.
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      view.plugin(hoverPlugin)?.set(this.id)
    })
    return el
  }
  ignoreEvent(e: Event): boolean {
    // CodeMirror leaves presses on the proposed words to the handler above; other events it sees.
    return e.type === 'mousedown'
  }
}

/** The proposed words of each suggestion, shown after the words they would replace. */
const suggestionWidgets = EditorView.decorations.compute([marksField], (state) => {
  const out: Array<ReturnType<Decoration['range']>> = []
  for (const m of liveMarks(state)) {
    if (m.record.kind !== 'suggested' || m.record.replacement === undefined) continue
    const block = m.record.insert === 'after' || /\n/.test(m.record.replacement)
    out.push(Decoration.widget({ widget: new SuggestionWidget(m.record.id, m.record.replacement, block), side: 1 }).range(m.to))
  }
  return Decoration.set(out, true)
})

export function liveMarks(state: EditorState): LiveMark[] {
  const out: LiveMark[] = []
  state.field(marksField).between(0, state.doc.length, (from, to, d) => {
    out.push({ record: d.spec.record as MarkRecord, from, to })
  })
  return out
}

/** Marks as they should be stored: anchored to the words they cover now. */
export function exportMarks(state: EditorState): MarkRecord[] {
  const text = state.doc.toString()
  return liveMarks(state).map((m) => ({ ...m.record, anchor: makeAnchor(text, m.from, m.to) }))
}

export function marksChanged(tr: Transaction | { startState: EditorState; state: EditorState }): boolean {
  return tr.startState.field(marksField) !== tr.state.field(marksField)
}

let seq = 0
export function newMarkId(): string {
  return `m${Date.now().toString(36)}${(seq++).toString(36)}`
}

/** One unreviewed mark per paragraph of freshly drafted text. */
export function markDraftedParagraphs(view: EditorView, from: number, to: number, file: SceneFile, note: string): void {
  const text = view.state.doc.sliceString(from, to)
  const at = new Date().toISOString()
  const add = paragraphs(text).map((p) => ({
    record: {
      id: newMarkId(),
      kind: 'unreviewed' as MarkKind,
      file,
      anchor: makeAnchor(view.state.doc.toString(), from + p.from, from + p.to),
      origin: { source: 'draft' as const, note, at }
    },
    from: from + p.from,
    to: from + p.to
  }))
  view.dispatch({ effects: addMarks.of(add) })
}

/** Put a suggestion's words (or a picked alternative to them) into the file. Accepting is reviewing, so no mark stays; undo brings it back. */
export function acceptSuggestion(view: EditorView, id: string, instead?: string): void {
  const m = liveMarks(view.state).find((x) => x.record.id === id)
  if (!m || m.record.replacement === undefined) return
  const rep = instead ?? m.record.replacement
  if (m.record.insert === 'after') {
    const doc = view.state.doc
    const line = doc.lineAt(m.to)
    const atLineEnd = m.to === line.to
    const listy = /^\s*([-*+]|\d+\.)\s/.test(line.text) || /^\s*([-*+]|\d+\.)\s/.test(rep)
    const sep = !atLineEnd ? ' ' : listy ? '\n' : '\n\n'
    view.dispatch({
      changes: { from: m.to, insert: sep + rep },
      effects: dropMarks.of([id]),
      annotations: machineEdit.of('claude')
    })
  } else {
    view.dispatch({
      changes: { from: m.from, to: m.to, insert: rep },
      effects: dropMarks.of([id]),
      annotations: machineEdit.of('claude')
    })
  }
}

const ICONS = {
  accept: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  reject: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  alt: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 5h8M9 3l2 2-2 2M13 11H5M7 9l-2 2 2 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chat: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 4.5A1.5 1.5 0 014.5 3h7A1.5 1.5 0 0113 4.5v5a1.5 1.5 0 01-1.5 1.5H7l-3 2.5V11h0a1 1 0 01-1-1z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  alert: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 3l5.5 10h-11zM8 7v3M8 11.5v.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
}

function describe(rec: MarkRecord): string {
  const when = rec.origin.at ? new Date(rec.origin.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''
  const from = rec.origin.note ? `, ${rec.origin.note}` : ''
  const was = rec.kind === 'updated' && rec.acceptedText ? `\nYou accepted: “${rec.acceptedText}”` : ''
  return `${rec.kind}${from}${when ? ` · ${when}` : ''}${was}`
}

/** The sentence around a position, within its paragraph. */
export function sentenceAt(state: EditorState, pos: number): { from: number; to: number } {
  const line = state.doc.lineAt(pos)
  const text = line.text
  const rel = pos - line.from
  const re = /[^.!?]*[.!?]+["”’)]*\s*|[^.!?]+$/g
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!m[0]) break
    const s = m.index
    const e = m.index + m[0].length
    if (rel >= s && rel <= e) {
      const lead = m[0].length - m[0].trimStart().length
      const trail = m[0].length - m[0].trimEnd().length
      return { from: line.from + s + lead, to: line.from + e - trail }
    }
  }
  return { from: line.from, to: line.to }
}

/** A live mark by id, where it is now. */
export function markById(state: EditorState, id: string): LiveMark | null {
  let found: LiveMark | null = null
  state.field(marksField, false)?.between(0, state.doc.length, (from, to, d) => {
    if ((d.spec.record as MarkRecord).id === id) {
      found = { record: d.spec.record as MarkRecord, from, to }
      return false
    }
    return undefined
  })
  return found
}

/** What Accept does to a mark: shaded words lose the shade; a suggestion's words go into the file. */
export function acceptable(rec: MarkRecord): boolean {
  return (rec.kind === 'unreviewed' || rec.kind === 'updated' || (rec.kind === 'suggested' && rec.replacement !== undefined)) && !isNotebookFresh(rec)
}

/**
 * Accept several marks at once, as one undo step: shades go, and suggestions
 * put their words in the file. Suggestions that overlap one already taken are
 * left for the author. Returns how many were accepted.
 */
export function acceptMarks(view: EditorView, ids: string[]): number {
  const want = new Set(ids)
  const marks = liveMarks(view.state).filter((m) => want.has(m.record.id) && acceptable(m.record))
  if (!marks.length) return 0
  const doc = view.state.doc
  const changes: Array<{ from: number; to?: number; insert: string }> = []
  const taken: Array<{ from: number; to: number }> = []
  const accepted: string[] = []
  for (const m of marks) {
    const rec = m.record
    if (rec.kind !== 'suggested') {
      accepted.push(rec.id)
      continue
    }
    const from = rec.insert === 'after' ? m.to : m.from
    if (taken.some((t) => from < t.to && m.to > t.from) || taken.some((t) => t.from === from && t.to === from)) continue
    taken.push({ from, to: m.to })
    accepted.push(rec.id)
    if (rec.insert === 'after') {
      const line = doc.lineAt(m.to)
      const listy = /^\s*([-*+]|\d+\.)\s/.test(line.text) || /^\s*([-*+]|\d+\.)\s/.test(rec.replacement!)
      const sep = m.to !== line.to ? ' ' : listy ? '\n' : '\n\n'
      changes.push({ from: m.to, insert: sep + rec.replacement! })
    } else {
      changes.push({ from: m.from, to: m.to, insert: rec.replacement! })
    }
  }
  view.dispatch({ changes, effects: dropMarks.of(accepted), annotations: machineEdit.of('claude') })
  return accepted.length
}

/** Marks a range of text touches that Accept can take. */
export function acceptableIn(state: EditorState, from: number, to: number): LiveMark[] {
  return liveMarks(state).filter((m) => acceptable(m.record) && m.from < to && m.to > from)
}

// ---- The hover window -------------------------------------------------------
//
// Opens after the pointer rests on a mark, at the end of the mark's shade. It
// stays while the pointer is anywhere over the shade or the window, and for a
// moment after it leaves, so the buttons can be reached from anywhere in a long
// paragraph without the window vanishing on the way.

const OPEN_MS = 200
const SWITCH_MS = 450
const GRACE_MS = 1000
/** How far around a mark (and around the window) the pointer can stray and keep the window. */
const KEEP_PX = 28
/** How near a mark the pointer opens its window, beside the words as well as on them. */
const NEAR_PX = 10

/** The screen boxes a mark's words (and a suggestion's proposed words) take up. */
function markRects(view: EditorView, id: string): DOMRect[] {
  const out: DOMRect[] = []
  for (const el of view.contentDOM.querySelectorAll(`[data-mark-id="${CSS.escape(id)}"]`)) out.push(...Array.from(el.getClientRects()))
  return out.filter((r) => r.width > 0 || r.height > 0)
}

/** The last line of text inside an element: where its words end on screen. */
function lastLineOf(el: Element): DOMRect | null {
  const range = document.createRange()
  range.selectNodeContents(el)
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0)
  return rects.at(-1) ?? null
}

const setHover = StateEffect.define<string | null>()
const hoverField = StateField.define<string | null>({
  create: () => null,
  update(id, tr) {
    // The author's typing hides the window so it never sits on the words being written; moving the
    // pointer brings it back. Claude's writing elsewhere on the page, or a change from outside, leaves it.
    if (tr.docChanged && !tr.annotation(machineEdit)) id = null
    for (const e of tr.effects) if (e.is(setHover)) id = e.value
    return id
  }
})

const tooltipCache = new Map<string, Tooltip>()
const hoverTooltip = showTooltip.compute([hoverField, marksField], (state) => {
  const id = state.field(hoverField)
  const m = id ? markById(state, id) : null
  if (!id || !m) return null
  let tip = tooltipCache.get(id)
  if (!tip) {
    tooltipCache.clear()
    tip = { pos: m.to, above: false, arrow: false, create: (view) => hoverWindow(view, id) }
    tooltipCache.set(id, tip)
  }
  return tip
})

function hoverWindow(view: EditorView, id: string): TooltipView {
  const live = (): LiveMark | null => markById(view.state, id)
  const start = live()
  const dom = document.createElement('div')
  dom.className = 'ck-hover'
  dom.setAttribute('role', 'group')
  // Which mark the window belongs to (for tests, and for anyone reading the DOM).
  dom.dataset.for = id
  const close = (): void => view.dispatch({ effects: setHover.of(null) })
  const tip: TooltipView = {
    dom,
    offset: { x: 6, y: 0 },
    // Sit just past the end of the words, centred on their last line, wherever the mark is now:
    // for a suggestion, after the proposed words, where the eye is.
    getCoords: (pos) => {
      const m = live()
      const widget = m?.record.kind === 'suggested' ? view.contentDOM.querySelector(`.ck-suggestion[data-mark-id="${CSS.escape(id)}"]`) : null
      const end = (widget && lastLineOf(widget)) ?? view.coordsAtPos(m ? m.to : pos, -1)
      if (!end) return null as unknown as DOMRect
      const mid = end.top + (end.bottom - end.top) / 2 - 15
      return { left: end.right, right: end.right, top: mid, bottom: mid } as DOMRect
    }
  }
  if (!start) return tip
  const rec = start.record
  dom.title = describe(rec)
  const hooks = view.state.facet(editorHooks)
  const isProse = view.dom.classList.contains('ck-editor-prose')
  const button = (label: string, icon: string, cls: string, run: (m: LiveMark) => void): void => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `ck-hover-btn ${cls}`
    b.setAttribute('aria-label', label)
    b.title = label
    b.innerHTML = icon
    b.addEventListener('mousedown', (e) => e.preventDefault())
    b.addEventListener('click', () => {
      const m = live()
      close()
      if (m) run(m)
    })
    dom.appendChild(b)
  }
  const chat = (): void => {
    if (hooks.attach) button('Talk about this in chat', ICONS.chat, 'chat', (m) => hooks.attach!(view, m.from, m.to))
  }
  if (rec.kind === 'suggested') {
    // Accept, alternatives, chat, reject: talking it over comes before deciding.
    button('Accept', ICONS.accept, 'accept', (m) => acceptSuggestion(view, m.record.id))
    if (isProse && hooks.suggestionAlternatives) button('Other ways to say this', ICONS.alt, 'alt', (m) => hooks.suggestionAlternatives!(view, m.record, m.from, m.to))
    chat()
    button('Reject', ICONS.reject, 'reject', (m) => view.dispatch({ effects: dropMarks.of([m.record.id]) }))
    return tip
  } else if (rec.kind === 'conflict') {
    if (rec.alertId && hooks.openAlert) button('Open the alert', ICONS.alert, 'alert', () => hooks.openAlert!(rec.alertId!))
  } else if (isNotebookFresh(rec)) {
    // A new line in Claude's notebook: the shade goes once seen, with nothing to accept.
  } else {
    button('Accept', ICONS.accept, 'accept', (m) => acceptMarks(view, [m.record.id]))
    if (isProse && hooks.alternatives) {
      button('Other ways to say this sentence', ICONS.alt, 'alt', (m) => {
        const at = hoverPoint.get(view) ?? m.from
        const s = sentenceAt(view.state, Math.min(Math.max(at, m.from), m.to))
        hooks.alternatives!(view, s.from, s.to)
      })
    }
  }
  chat()
  return tip
}

/** Of marks lying over each other, the one the pointer means: a suggestion, else the smallest. */
function topMark(marks: LiveMark[]): LiveMark | null {
  let best: LiveMark | null = null
  const rank = (m: LiveMark): number => (m.record.kind === 'suggested' ? 0 : 1)
  for (const m of marks) {
    if (!best || rank(m) < rank(best) || (rank(m) === rank(best) && m.to - m.from < best.to - best.from)) best = m
  }
  return best
}

/** Where in the text the pointer last rested on the shown mark: the sentence Alternatives offers to rework. */
const hoverPoint = new WeakMap<EditorView, number>()

const hoverPlugin = ViewPlugin.fromClass(
  class {
    openTimer: ReturnType<typeof setTimeout> | null = null
    closeTimer: ReturnType<typeof setTimeout> | null = null
    pending: string | null = null
    constructor(readonly view: EditorView) {
      view.dom.addEventListener('mousemove', this.move)
      view.dom.addEventListener('mouseup', this.up)
      view.dom.addEventListener('mouseleave', this.leave)
    }
    get shown(): string | null {
      return this.view.state.field(hoverField)
    }
    update(): void {
      // The mark went (accepted, rejected, edited away): so does its window.
      const id = this.shown
      if (id && !markById(this.view.state, id)) setTimeout(() => this.shown === id && !markById(this.view.state, id) && this.set(null))
    }
    set(id: string | null): void {
      this.cancelOpen()
      this.cancelClose()
      if (this.shown !== id) this.view.dispatch({ effects: setHover.of(id) })
    }
    cancelOpen(): void {
      if (this.openTimer) clearTimeout(this.openTimer)
      this.openTimer = null
      this.pending = null
    }
    cancelClose(): void {
      if (this.closeTimer) clearTimeout(this.closeTimer)
      this.closeTimer = null
    }
    scheduleClose(): void {
      if (this.closeTimer || !this.shown) return
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null
        this.set(null)
      }, GRACE_MS)
    }
    /**
     * Inside the area that keeps the window: one box around the shown mark's
     * words and the window itself, with a margin, so any path from the words
     * to the buttons stays inside it.
     */
    overShown(x: number, y: number): boolean {
      const id = this.shown
      if (!id) return false
      const rects = markRects(this.view, id)
      const win = this.view.dom.querySelector('.ck-hover')
      if (win) rects.push(win.getBoundingClientRect())
      if (!rects.length) return false
      const left = Math.min(...rects.map((r) => r.left)) - KEEP_PX
      const right = Math.max(...rects.map((r) => r.right)) + KEEP_PX
      const top = Math.min(...rects.map((r) => r.top)) - KEEP_PX
      const bottom = Math.max(...rects.map((r) => r.bottom)) + KEEP_PX
      return x >= left && x <= right && y >= top && y <= bottom
    }
    /**
     * The mark under the pointer, or just beside its words: the blank space after a line it ends, a word's edge.
     * Where marks lie over each other (a suggestion on Claude's shaded words), the suggestion wins, since its
     * struck words are what the eye sees there; otherwise the smallest mark does.
     */
    markAt(e: MouseEvent): string | null {
      const target = e.target as HTMLElement | null
      const under = new Set<string>()
      for (let el = target?.closest?.('[data-mark-id]'); el && this.view.contentDOM.contains(el); el = el.parentElement?.closest('[data-mark-id]')) {
        under.add(el.getAttribute('data-mark-id')!)
      }
      if (under.size) return topMark(liveMarks(this.view.state).filter((m) => under.has(m.record.id)))?.record.id ?? [...under][0]
      const box = this.view.contentDOM.getBoundingClientRect()
      if (e.clientX < box.left - NEAR_PX || e.clientX > box.right + NEAR_PX) return null
      const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY }, false)
      const at = this.view.coordsAtPos(pos, pos > 0 ? -1 : 1)
      if (!at || e.clientY < at.top - NEAR_PX || e.clientY > at.bottom + NEAR_PX) return null
      // Beside the words, not far across the page from them.
      const line = this.view.state.doc.lineAt(pos)
      const lineEnd = this.view.coordsAtPos(line.to, -1)
      if (pos === line.to && lineEnd && e.clientX > lineEnd.right + 160) return null
      return topMark(liveMarks(this.view.state).filter((m) => pos >= m.from && pos <= m.to))?.record.id ?? null
    }
    move = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.('.ck-hover')) {
        this.cancelClose()
        this.cancelOpen()
        return
      }
      // Dragging a selection opens nothing.
      if (e.buttons) {
        this.cancelOpen()
        return
      }
      const id = this.markAt(e)
      const shown = this.shown
      const onShown = shown !== null && (id === shown || this.overShown(e.clientX, e.clientY))
      if (onShown) {
        this.cancelClose()
        const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY })
        if (pos !== null && id === shown) hoverPoint.set(this.view, pos)
      } else this.scheduleClose()
      if (!id || id === shown) {
        this.cancelOpen()
        return
      }
      // On the way to the buttons the pointer may cross other marks: only a mark inside the shown
      // one, or a suggestion lying on it, takes over while the pointer is in the shown one's area.
      if (onShown) {
        const a = markById(this.view.state, shown)
        const b = markById(this.view.state, id)
        const inside = !!a && !!b && b.from >= a.from && b.to <= a.to
        const onIt = !!a && !!b && b.record.kind === 'suggested' && a.record.kind !== 'suggested' && b.from < a.to && b.to > a.from
        if (!inside && !onIt) {
          this.cancelOpen()
          return
        }
      }
      if (this.pending === id) return
      this.cancelOpen()
      this.pending = id
      const at = this.view.posAtCoords({ x: e.clientX, y: e.clientY })
      this.openTimer = setTimeout(
        () => {
          this.openTimer = null
          this.pending = null
          if (!markById(this.view.state, id)) return
          if (at !== null) hoverPoint.set(this.view, at)
          this.set(id)
        },
        shown ? SWITCH_MS : OPEN_MS
      )
    }
    /** Letting go counts as a rest, so a hand that shook while pressing still gets its window. */
    up = (e: MouseEvent): void => {
      if (!e.buttons) this.move(e)
    }
    leave = (e: MouseEvent): void => {
      this.cancelOpen()
      const to = e.relatedTarget as HTMLElement | null
      if (to?.closest?.('.ck-hover')) return
      this.scheduleClose()
    }
    destroy(): void {
      this.cancelOpen()
      this.cancelClose()
      this.view.dom.removeEventListener('mousemove', this.move)
      this.view.dom.removeEventListener('mouseup', this.up)
      this.view.dom.removeEventListener('mouseleave', this.leave)
    }
  }
)

export const marksExtension = [marksField, suggestionWidgets, hoverField, hoverTooltip, hoverPlugin, splitOnEdit, invertMarks]
