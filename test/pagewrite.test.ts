// Claude writing straight into planning text, and changing its own waiting
// suggestions. Added words land in the file shaded unreviewed; a change to the
// author's words becomes a suggestion; a withdrawn or revised suggestion is
// never logged as the author's doing.

import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAnchor } from '@shared/anchors'
import type { DocRef, MarkRecord } from '@shared/types'

const userData = mkdtempSync(path.join(os.tmpdir(), 'ck-userdata-'))
vi.mock('electron', () => ({ app: { getPath: () => userData }, safeStorage: {} }))
process.env.CYBERKITTY_FAKE_WRITER = '1'

const { Book } = await import('../src/main/project')
const { state } = await import('../src/main/state')
const { eventsSince, logChanges, resetLog } = await import('../src/main/eventlog')
const { resetSnapshots } = await import('../src/main/snapshot')
const { writeInDoc, findSuggestion } = await import('../src/main/pagewrite')
const { runTool } = await import('../src/main/planner')

const signal = new AbortController().signal
const NOTES: DocRef = { kind: 'scene', sceneId: 'manuscript/01-the-harbor/01-arrival', file: 'notes' }
const OUTLINE: DocRef = { kind: 'page', name: 'outline.md' }

async function openSample(): Promise<InstanceType<typeof Book>> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ck-pagewrite-'))
  cpSync(path.resolve('resources/sample-book'), dir, { recursive: true })
  writeFileSync(path.join(dir, 'outline.md'), '# Outline\n\n- Chapter 1: Mara comes home.\n- Chapter 2: The letter.\n\nThe ending is open.\n')
  state.book = new Book(dir)
  resetSnapshots()
  resetLog()
  await logChanges()
  return state.book
}

const read = (rel: string): string => readFileSync(path.join(state.book!.root, rel), 'utf8')
const logged = (): string[] => eventsSince(0).map((e) => e.text.replace(/^\[[^\]]+\] /, ''))
const shaded = async (ref: DocRef): Promise<string[]> => {
  const doc = await state.book!.readDoc(ref)
  return doc.marks.filter((m) => m.kind === 'unreviewed').map((m) => {
    const r = resolveAnchor(doc.text ?? '', m.anchor)!
    return (doc.text ?? '').slice(r.from, r.to)
  })
}

describe('writing into planning text', () => {
  beforeEach(async () => {
    await openSample()
  })

  it('adds a paragraph at the end and a list item after a list line, both shaded unreviewed', async () => {
    const out = await writeInDoc(
      OUTLINE,
      [
        { op: 'add', after_quote: 'Chapter 1: Mara comes home.', text: '- Chapter 1b: Tomas shows her the shed.' },
        { op: 'add', text: 'Maybe it ends on the ferry going back.' }
      ],
      { label: 'outline' }
    )
    expect(out.written).toBe(2)
    expect(read('outline.md')).toBe(
      '# Outline\n\n- Chapter 1: Mara comes home.\n- Chapter 1b: Tomas shows her the shed.\n- Chapter 2: The letter.\n\nThe ending is open.\n\nMaybe it ends on the ferry going back.\n'
    )
    expect(await shaded(OUTLINE)).toEqual(['- Chapter 1b: Tomas shows her the shed.', 'Maybe it ends on the ferry going back.'])
    await logChanges()
    // Logged as Claude's write, never as an edit of the author's.
    expect(logged().some((t) => t.startsWith('Claude wrote in outline'))).toBe(true)
    expect(logged().some((t) => t.startsWith('Changes in'))).toBe(false)
  })

  it('adds a paragraph after the one it quotes, not in the middle of it', async () => {
    await writeInDoc(NOTES, [{ op: 'add', after_quote: 'Late autumn.', text: 'The light is going fast.' }], { label: 'Arrival notes' })
    expect(read('manuscript/01-the-harbor/01-arrival.notes.md')).toContain('the ice plant that used to be there is gone.\n\nThe light is going fast.\n\n## Beats')
  })

  it('rewrites and removes its own unreviewed words at once, the shade following them', async () => {
    await writeInDoc(OUTLINE, [{ op: 'add', text: 'Maybe it ends on the ferry going back.' }], { label: 'outline' })
    const out = await writeInDoc(OUTLINE, [{ op: 'rewrite', quote: 'on the ferry going back', text: 'with the ferry leaving without her' }], { label: 'outline' })
    expect(out.written).toBe(1)
    expect(out.suggested).toBe(0)
    expect(read('outline.md')).toContain('Maybe it ends with the ferry leaving without her.')
    expect(await shaded(OUTLINE)).toEqual(['Maybe it ends with the ferry leaving without her.'])
    await writeInDoc(OUTLINE, [{ op: 'remove', quote: 'Maybe it ends with the ferry leaving without her.' }], { label: 'outline' })
    expect(read('outline.md')).toBe('# Outline\n\n- Chapter 1: Mara comes home.\n- Chapter 2: The letter.\n\nThe ending is open.\n')
    expect(await shaded(OUTLINE)).toEqual([])
    await logChanges()
    // The shade Claude replaced is not reported as accepted by the author.
    expect(logged().some((t) => t.includes('accepted'))).toBe(false)
  })

  it('turns a change to the author’s words into a suggestion and leaves the file alone', async () => {
    const before = read('outline.md')
    const out = await writeInDoc(OUTLINE, [{ op: 'rewrite', quote: 'The ending is open.', text: 'The ending is the ferry.' }, { op: 'remove', quote: '- Chapter 2: The letter.' }], { label: 'outline' })
    expect(out.written).toBe(0)
    expect(out.suggested).toBe(2)
    expect(out.report.join('\n')).toContain('is the author’s')
    expect(read('outline.md')).toBe(before)
    const marks = (await state.book!.readDoc(OUTLINE)).marks.filter((m) => m.kind === 'suggested')
    expect(marks.map((m) => m.replacement)).toEqual(['The ending is the ferry.', ''])
  })

  it('refuses prose and the notebook', async () => {
    await expect(writeInDoc({ kind: 'scene', sceneId: NOTES.kind === 'scene' ? NOTES.sceneId : '', file: 'prose' }, [{ op: 'add', text: 'x' }], { label: 'x' })).rejects.toThrow('writer')
    await expect(writeInDoc({ kind: 'page', name: 'notebook.md' }, [{ op: 'add', text: 'x' }], { label: 'x' })).rejects.toThrow('write_notebook')
  })
})

describe('changing a waiting suggestion', () => {
  beforeEach(async () => {
    await openSample()
  })

  const suggest = async (): Promise<MarkRecord> => {
    await runTool('suggest_insert', { doc: { page: 'outline.md' }, after_quote: 'The ending is open.', text: 'Maybe the shed burns.', note: 'an idea' }, 'c1', signal)
    return (await state.book!.readDoc(OUTLINE)).marks.find((m) => m.kind === 'suggested')!
  }

  it('finds a suggestion by its proposed words, or by the words it sits on, and says what is waiting when nothing matches', async () => {
    const rec = await suggest()
    const marks = (await state.book!.readDoc(OUTLINE)).marks
    expect(findSuggestion(marks, 'the shed burns').id).toBe(rec.id)
    expect(findSuggestion(marks, 'Maybe the shed…').id).toBe(rec.id)
    expect(findSuggestion(marks, 'ending is open').id).toBe(rec.id)
    expect(() => findSuggestion(marks, 'a whale')).toThrow('Maybe the shed burns.')
  })

  it('revises one in place and withdraws one, logging both as Claude’s and neither as the author’s', async () => {
    const rec = await suggest()
    await logChanges()
    const revised = await runTool('revise_suggestion', { doc: { page: 'outline.md' }, suggestion: 'the shed burns', replacement: 'Maybe the shed is sold.', note: 'kinder' }, 'c1', signal)
    expect(revised.text).toContain('Revised')
    const now = (await state.book!.readDoc(OUTLINE)).marks.filter((m) => m.kind === 'suggested')
    expect(now).toHaveLength(1)
    expect(now[0].id).not.toBe(rec.id)
    expect(now[0].replacement).toBe('Maybe the shed is sold.')
    expect(now[0].anchor.quote).toBe(rec.anchor.quote)
    expect(now[0].origin.note).toBe('kinder')
    await logChanges()
    expect(logged().some((t) => t.startsWith('Claude revised its waiting suggestion in outline: now “Maybe the shed is sold.”'))).toBe(true)
    const out = await runTool('withdraw_suggestion', { doc: { page: 'outline.md' }, suggestion: 'shed is sold', why: 'the author wants it open' }, 'c1', signal)
    expect(out.text).toContain('Withdrawn')
    expect((await state.book!.readDoc(OUTLINE)).marks.filter((m) => m.kind === 'suggested')).toEqual([])
    await logChanges()
    const log = logged()
    expect(log.some((t) => t.startsWith('Claude withdrew its suggestion in outline: “Maybe the shed is sold.”'))).toBe(true)
    expect(log.some((t) => t.includes('did not take'))).toBe(false)
    // The revised suggestion is not announced a second time as a new one.
    expect(log.filter((t) => t.startsWith('The planner suggested in'))).toHaveLength(1)
  })
})
