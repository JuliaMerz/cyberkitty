// Style samples as pages of their own: style/*.md beside style.md. Every Claude
// reads them under the style page's Samples heading; samples written on the
// page itself can move out; files of the author's prose come in as samples;
// Claude's words never go into one.

import { existsSync, mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { composeStyle, filledStyle, inlineSamples, STYLE_TEMPLATE, styleHasVoice } from '@shared/style'
import { isSampleId } from '@shared/types'

const userData = mkdtempSync(path.join(os.tmpdir(), 'ck-userdata-'))
vi.mock('electron', () => ({ app: { getPath: () => userData }, safeStorage: {} }))
process.env.CYBERKITTY_FAKE_WRITER = '1'

const { Book } = await import('../src/main/project')
const { state } = await import('../src/main/state')
const { eventsSince, logChanges, resetLog } = await import('../src/main/eventlog')
const { bookContextFor, resetSnapshots } = await import('../src/main/snapshot')
const { runTool } = await import('../src/main/planner')

const signal = new AbortController().signal

describe('composing the style page', () => {
  const samples = [
    { id: 'style/harbour.md', title: 'The harbour', text: '# The harbour\n\nThe tide went out.\n\n## Part two\n\nIt came back.\n' },
    { id: 'style/empty.md', title: 'Empty', text: '# Empty\n\n' }
  ]

  it('puts each sample page under the Samples heading, after samples on the page, demoting its headings', () => {
    const md = '# Style\n\n## Samples\n\nOn the page.\n\n## Description\n\nShort.\n'
    expect(composeStyle(md, samples)).toBe('# Style\n\n## Samples\n\nOn the page.\n\n### The harbour (style/harbour.md)\n\nThe tide went out.\n\n#### Part two\n\nIt came back.\n\n## Description\n\nShort.\n')
  })

  it('adds a Samples heading after the title when the page has none, and leaves the page alone without samples', () => {
    expect(composeStyle(STYLE_TEMPLATE, samples)).toMatch(/^# Style\n\n## Samples\n\n### The harbour \(style\/harbour.md\)\n\nThe tide went out\.[\s\S]*\n\n## Description\n/)
    expect(composeStyle(STYLE_TEMPLATE, [samples[1]])).toBe(STYLE_TEMPLATE)
    expect(composeStyle(null, [samples[0]])).toContain('## Samples\n\n### The harbour')
  })

  it('counts sample pages as the author’s voice', () => {
    expect(styleHasVoice(STYLE_TEMPLATE)).toBe(false)
    expect(styleHasVoice(composeStyle(STYLE_TEMPLATE, samples))).toBe(true)
    expect(filledStyle(composeStyle(STYLE_TEMPLATE, samples))).toContain('The tide went out.')
  })

  it('splits samples written on the page into pages, one per ### heading, and keeps the rest of the page', () => {
    const md = '# Style\n\n## Samples\n\n### Rain\n\nIt rained.\n\n### Snow\n\nIt snowed.\n\n## Ban list\n\n- the weight of\n'
    expect(inlineSamples(md)).toEqual({
      samples: [
        { title: 'Rain', text: 'It rained.' },
        { title: 'Snow', text: 'It snowed.' }
      ],
      rest: '# Style\n\n## Ban list\n\n- the weight of\n'
    })
    expect(inlineSamples('# Style\n\n## Samples\n\nJust prose.\n')?.samples).toEqual([{ title: 'Samples from the style page', text: 'Just prose.' }])
    expect(inlineSamples(STYLE_TEMPLATE)).toBeNull()
    expect(inlineSamples('# Style\n\n## Samples\n\nPaste a few thousand words of your own prose here. A finished short story is a good start. Claude matches these more closely than anything you write about them.\n')).toBeNull()
  })

  it('knows a sample by its path', () => {
    expect(isSampleId('style/harbour.md')).toBe(true)
    expect(isSampleId('style/sub/harbour.md')).toBe(false)
    expect(isSampleId('style/.hidden.md')).toBe(false)
    expect(isSampleId('notes/harbour.md')).toBe(false)
  })
})

describe('sample pages in a book', () => {
  let b: InstanceType<typeof Book>
  beforeEach(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ck-samples-'))
    cpSync(path.resolve('resources/sample-book'), dir, { recursive: true })
    b = state.book = new Book(dir)
    resetSnapshots()
    resetLog()
    await logChanges()
  })

  it('makes, lists, imports and removes samples, and every Claude reads them with the style page', async () => {
    const id = await b.createSample('The harbour', 'The tide went out and took the jetty with it.')
    expect(id).toBe('style/the-harbour.md')
    expect(await b.createSample('The harbour')).toBe('style/the-harbour-2.md')
    const src = mkdtempSync(path.join(os.tmpdir(), 'ck-import-'))
    writeFileSync(path.join(src, '01_rain-story.txt'), 'It rained all week.\r\n')
    writeFileSync(path.join(src, 'snow.md'), '# Snow at night\n\nIt snowed.\n')
    expect(await b.importSamples([path.join(src, 'snow.md'), path.join(src, '01_rain-story.txt')])).toEqual(['style/rain-story.md', 'style/snow-at-night.md'])
    expect(readFileSync(path.join(b.root, 'style/rain-story.md'), 'utf8')).toBe('# rain story\n\nIt rained all week.\n')
    const tree = await b.tree()
    expect(tree.samples.map((s) => [s.title, s.words])).toEqual([
      ['rain story', 4],
      ['Snow at night', 2],
      ['The harbour', 0],
      ['The harbour', 10]
    ])
    // Not notes: the Notes section does not list them.
    expect(tree.notes.some((n) => n.id.startsWith('style/'))).toBe(false)
    const style = await b.styleText()
    expect(style).toContain('### The harbour (style/the-harbour.md)\n\nThe tide went out and took the jetty with it.')
    const ctx = await bookContextFor('planner', { style: true, notes: true, history: true }, 0)
    expect(ctx.snapshot).toContain('### The harbour (style/the-harbour.md)\n\nThe tide went out and took the jetty with it.')
    await b.removeSample('style/the-harbour-2.md')
    expect(existsSync(path.join(b.root, 'style/the-harbour-2.md'))).toBe(false)
    await expect(b.removeSample('notes/x.md')).rejects.toThrow('Not a style sample')
  })

  it('moves samples written on the style page into pages of their own', async () => {
    writeFileSync(path.join(b.root, 'style.md'), '# Style\n\n## Samples\n\n### Rain\n\nIt rained.\n\n## Description\n\nShort.\n')
    expect(await b.samplesFromStylePage()).toEqual(['style/rain.md'])
    expect(readFileSync(path.join(b.root, 'style.md'), 'utf8')).toBe('# Style\n\n## Description\n\nShort.\n')
    expect(readFileSync(path.join(b.root, 'style/rain.md'), 'utf8')).toBe('# Rain\n\nIt rained.\n')
    expect(await b.samplesFromStylePage()).toEqual([])
  })

  it('logs the author’s edits to a sample as a sample’s, and keeps Claude’s words out of it', async () => {
    const id = await b.createSample('The harbour', 'The tide went out.')
    await logChanges()
    writeFileSync(path.join(b.root, id), '# The harbour\n\nThe tide went out fast.\n')
    await logChanges()
    expect(eventsSince(0).some((e) => /Changes in the style sample “The harbour” \(style\/the-harbour\.md\)/.test(e.text))).toBe(true)
    const read = await runTool('read_doc', { doc: { note_id: id } }, 'c1', signal)
    expect(read.text).toContain('The tide went out fast.')
    await expect(runTool('suggest_edit', { doc: { note_id: id }, quote: 'fast', replacement: 'slowly', note: 'x' }, 'c1', signal)).rejects.toThrow('style sample is the author’s own prose')
    await expect(runTool('write_in_doc', { doc: { note_id: id }, edits: [{ op: 'add', text: 'More.' }] }, 'c1', signal)).rejects.toThrow('style sample')
  })

  it('reads a style/ folder made in another editor', async () => {
    mkdirSync(path.join(b.root, 'style'), { recursive: true })
    writeFileSync(path.join(b.root, 'style', 'mine.md'), 'No heading, just prose.\n')
    const tree = await b.tree()
    expect(tree.samples).toEqual([{ id: 'style/mine.md', title: 'Mine', folder: 'style', words: 4 }])
    expect(b.refForPath(path.join(b.root, 'style', 'mine.md'))).toEqual({ kind: 'note', id: 'style/mine.md' })
  })
})
