// Claude's marks in the editor: an author's edit inside Claude's words takes
// the shade off only the words they typed, and accepting (one, a selection,
// or all) is one undo step that brings the shades back.

import { describe, expect, it } from 'vitest'
import { history, undo, redo } from '@codemirror/commands'
import { EditorState, type Transaction, type TransactionSpec } from '@codemirror/state'
import type { MarkRecord } from '@shared/types'
import { acceptableIn, dropMarks, liveMarks, machineEdit, marksExtension, putMarks, setMarks } from '../src/renderer/src/editor/marks'

const PARA = 'The ferry was late again, and the gulls had the pier to themselves.'

function rec(id: string, kind: MarkRecord['kind'] = 'unreviewed', extra: Partial<MarkRecord> = {}): MarkRecord {
  return { id, kind, file: 'prose', anchor: { quote: '', prefix: '', suffix: '' }, origin: { source: 'draft', note: 'draft', at: '2026-11-29T00:00:00Z' }, ...extra } as MarkRecord
}

function start(doc: string, marks: Array<{ record: MarkRecord; from: number; to: number }>): EditorState {
  const s = EditorState.create({ doc, extensions: [history(), marksExtension] })
  return s.update({ effects: setMarks.of(marks.map((m) => ({ record: m.record, range: { from: m.from, to: m.to } }))), annotations: machineEdit.of('external') }).state
}

/** The text each mark covers, in order. */
function shaded(s: EditorState): string[] {
  return liveMarks(s).map((m) => s.sliceDoc(m.from, m.to))
}

function type(s: EditorState, spec: TransactionSpec): EditorState {
  return s.update({ userEvent: 'input.type', ...spec }).state
}

/** Run a history command on a bare state. */
function run(s: EditorState, cmd: typeof undo): EditorState {
  let out = s
  cmd({ state: s, dispatch: (tr: Transaction) => (out = tr.state) })
  return out
}

describe('an author edit inside Claude’s words', () => {
  const doc = `# Arrival\n\n${PARA}`
  const at = doc.indexOf(PARA)
  const base = (): EditorState => start(doc, [{ record: rec('m1'), from: at, to: at + PARA.length }])

  it('unshades only a word the author replaced, keeping the rest of the paragraph Claude’s', () => {
    const w = doc.indexOf('late')
    const s = type(base(), { changes: { from: w, to: w + 4, insert: 'early' } })
    expect(shaded(s)).toEqual(['The ferry was', 'again, and the gulls had the pier to themselves.'])
    // The first piece keeps the mark's id, so nothing reads as accepted.
    expect(liveMarks(s)[0].record.id).toBe('m1')
    expect(liveMarks(s)[1].record.id).not.toBe('m1')
  })

  it('takes a whole word as the author’s when they typed into the middle of it', () => {
    const w = doc.indexOf('gulls') + 3
    const s = type(base(), { changes: { from: w, insert: 'x' } })
    expect(shaded(s)).toEqual(['The ferry was late again, and the', 'had the pier to themselves.'])
  })

  it('keeps a word whole when the author types just before it, one letter at a time', () => {
    let s = base()
    let pos = doc.indexOf('gulls')
    for (const ch of 'grey ') s = type(s, { changes: { from: pos++, insert: ch } })
    expect(s.doc.toString()).toContain('the grey gulls')
    expect(shaded(s)).toEqual(['The ferry was late again, and the', 'gulls had the pier to themselves.'])
  })

  it('leaves the shade whole when the author only deletes', () => {
    const w = doc.indexOf(' again')
    const s = type(base(), { changes: { from: w, to: w + 6 } })
    expect(shaded(s)).toEqual(['The ferry was late, and the gulls had the pier to themselves.'])
  })

  it('keeps the shade on both halves of a paragraph split with Enter', () => {
    const w = doc.indexOf(' and the gulls')
    const s = type(base(), { changes: { from: w, to: w + 1, insert: '\n\n' } })
    expect(shaded(s)).toEqual(['The ferry was late again,', 'and the gulls had the pier to themselves.'])
  })

  it('does not shade what the author adds at either end', () => {
    const s = type(base(), { changes: { from: at + PARA.length, insert: ' Hm.' } })
    expect(shaded(s)).toEqual([PARA])
  })

  it('drops the shade when the author rewrites the whole passage', () => {
    const s = type(base(), { changes: { from: at, to: at + PARA.length, insert: 'Mine now.' } })
    expect(shaded(s)).toEqual([])
  })

  it('puts the shade back whole on undo, and the pieces again on redo', () => {
    const w = doc.indexOf('late')
    const edited = type(base(), { changes: { from: w, to: w + 4, insert: 'early' } })
    const undone = run(edited, undo)
    expect(undone.doc.toString()).toBe(doc)
    expect(shaded(undone)).toEqual([PARA])
    expect(liveMarks(undone)[0].record.id).toBe('m1')
    const redone = run(undone, redo)
    expect(shaded(redone)).toEqual(['The ferry was', 'again, and the gulls had the pier to themselves.'])
  })

  it('forgets the version the author had accepted once they edit an updated passage', () => {
    const s0 = start(doc, [{ record: rec('m1', 'updated', { acceptedText: 'An older line.' }), from: at, to: at + PARA.length }])
    const w = doc.indexOf('late')
    const s = type(s0, { changes: { from: w, to: w + 4, insert: 'early' } })
    expect(liveMarks(s).every((m) => m.record.kind === 'updated' && m.record.acceptedText === undefined)).toBe(true)
  })

  it('leaves Claude’s own writes and outside edits alone', () => {
    const w = doc.indexOf('late')
    const s = base().update({ changes: { from: w, to: w + 4, insert: 'early' }, annotations: machineEdit.of('claude') }).state
    expect(shaded(s)).toEqual(['The ferry was early again, and the gulls had the pier to themselves.'])
  })
})

describe('accepting several at once', () => {
  const doc = 'One sentence here. Two sentence here. Three sentence here.'
  const marks = [
    { record: rec('a'), from: 0, to: 18 },
    { record: rec('b'), from: 19, to: 37 },
    { record: rec('s', 'suggested', { replacement: 'Third, plainly.' }), from: 38, to: doc.length }
  ]

  it('finds what a selection touches, and takes it all in one undo step', () => {
    const s0 = start(doc, marks)
    const hit = acceptableIn(s0, 10, 45).map((m) => m.record.id)
    expect(hit).toEqual(['a', 'b', 's'])
    // What acceptMarks dispatches: the suggestion's words in, every mark out.
    const s1 = s0.update({ changes: { from: 38, to: doc.length, insert: 'Third, plainly.' }, effects: dropMarks.of(hit), annotations: machineEdit.of('claude') }).state
    expect(s1.doc.toString()).toBe('One sentence here. Two sentence here. Third, plainly.')
    expect(liveMarks(s1)).toEqual([])
    const back = run(s1, undo)
    expect(back.doc.toString()).toBe(doc)
    expect(liveMarks(back).map((m) => [m.record.id, back.sliceDoc(m.from, m.to)])).toEqual([
      ['a', 'One sentence here.'],
      ['b', 'Two sentence here.'],
      ['s', 'Three sentence here.']
    ])
  })

  it('puts marks back where it is told', () => {
    const s0 = start(doc, marks)
    const s1 = s0.update({ effects: putMarks.of([{ record: rec('c'), from: 0, to: 3 }]) }).state
    expect(shaded(s1)).toContain('One')
  })
})
