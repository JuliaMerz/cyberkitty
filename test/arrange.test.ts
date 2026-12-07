// Arranging a folder into a book: the checks that keep every word, and the
// whole flow (copy, convert, plan, Do it, Put it back) with the plain plan
// the fake writer uses in place of Claude.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cutText, landmarks, missingLines } from '@shared/arrange'

const temp = mkdtempSync(path.join(os.tmpdir(), 'ck-arrange-temp-'))
vi.mock('electron', () => ({ app: { getPath: () => temp }, safeStorage: {} }))

const { applyArrange, arrangeFolder, arrangeHooks, cancelArrange, docxToMarkdown, getArrange, importFiles, undoArrange } = await import('../src/main/arrange')
const { Book } = await import('../src/main/project')

beforeAll(() => {
  process.env.CYBERKITTY_FAKE_WRITER = '1'
  arrangeHooks.open = async (dir) => ((await Book.isBook(dir)) ? new Book(dir).tree() : null)
  arrangeHooks.close = async () => undefined
})
afterAll(() => {
  delete process.env.CYBERKITTY_FAKE_WRITER
})

function put(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
}

async function until(phase: string): Promise<NonNullable<ReturnType<typeof getArrange>>> {
  for (let i = 0; i < 200; i++) {
    const s = getArrange()
    if (s?.phase === 'failed') throw new Error(s.error)
    if (s?.phase === phase) return s
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`never reached ${phase}: ${JSON.stringify(getArrange())}`)
}

describe('the checks', () => {
  it('cuts a file at line numbers and refuses to drop words', () => {
    const text = '# One\n\nShe ran.\n\n* * *\n\nHe stayed.\n# Two\n\nRain.'
    const ok = cutText(text, [
      { to: 'a.md', start_line: 1 },
      { to: null, start_line: 5 },
      { to: 'b.md', start_line: 7 },
      { to: 'c.md', start_line: 8 }
    ])
    expect(ok).toEqual({ ok: true, parts: [{ to: 'a.md', text: '# One\n\nShe ran.\n' }, { to: 'b.md', text: 'He stayed.\n' }, { to: 'c.md', text: '# Two\n\nRain.\n' }] })
    expect(cutText(text, [{ to: 'a.md', start_line: 3 }]).ok).toBe(false)
    expect(cutText(text, [{ to: 'a.md', start_line: 1 }, { to: null, start_line: 7 }]).ok).toBe(false)
    expect(cutText(text, [{ to: 'a.md', start_line: 4 }, { to: 'b.md', start_line: 2 }]).ok).toBe(false)
  })

  it('finds lost lines, counting repeats', () => {
    expect(missingLines(['a line\nanother\na line'], ['# Title\nanother\na line\n', 'a line'])).toEqual([])
    expect(missingLines(['a line\na line'], ['a line'])).toEqual(['a line'])
  })

  it('sees chapter lines, numerals and scene breaks', () => {
    const marks = landmarks('Chapter 1\n\ntext\n\n***\n\nII\n\n## Later')
    expect(marks.map((m) => m.line)).toEqual([1, 5, 7, 9])
  })
})

describe('arranging', () => {
  it('lifts a book out of the folder it was wrapped in, carries its data, and puts it back', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ck-arrange-'))
    put(root, {
      'DarkAcademia/book.md': '# Dark Academia\n',
      'DarkAcademia/manuscript/01-arrival/chapter.md': '# Arrival\n',
      'DarkAcademia/manuscript/01-arrival/01-gates.md': '# The gates\n\nThe gates were taller than she remembered.\n',
      'DarkAcademia/.cyberkitty/chat.json': '[]',
      'DarkAcademia/notes/cover.png': 'not really a png'
    })
    await arrangeFolder(root)
    const s = await until('plan')
    expect(s.plan!.steps.join('\n')).toContain('Move DarkAcademia/manuscript to manuscript')
    expect(s.preview!.parts[0].chapters[0].scenes[0]).toEqual({ title: 'The gates', words: 7 })
    // Nothing in the real folder has moved yet.
    expect(existsSync(path.join(root, 'manuscript'))).toBe(false)

    await applyArrange()
    const done = await until('done')
    expect(readFileSync(path.join(root, 'manuscript/01-arrival/01-gates.md'), 'utf8')).toContain('taller than she remembered')
    expect(readFileSync(path.join(root, 'notes/cover.png'), 'utf8')).toBe('not really a png')
    expect(existsSync(path.join(root, '.cyberkitty/chat.json'))).toBe(true)
    expect(existsSync(path.join(root, 'style.md'))).toBe(true)
    expect(existsSync(path.join(root, 'DarkAcademia'))).toBe(false)
    expect(existsSync(path.join(root, done.backup!, 'DarkAcademia/manuscript/01-arrival/01-gates.md'))).toBe(true)

    await undoArrange()
    await until('undone')
    expect(existsSync(path.join(root, 'DarkAcademia/manuscript/01-arrival/01-gates.md'))).toBe(true)
    expect(existsSync(path.join(root, 'manuscript'))).toBe(false)
    expect(existsSync(path.join(root, 'style.md'))).toBe(false)
    await cancelArrange()
  })

  it('imports one Markdown manuscript as chapters, every word kept, the source untouched', async () => {
    const src = mkdtempSync(path.join(os.tmpdir(), 'ck-src-'))
    const text = 'My Novel\n\nChapter One\n\nThe ferry was late.\n\n* * *\n\nShe waited.\n\nChapter Two\n\nIt rained all night.\n'
    writeFileSync(path.join(src, 'novel.txt'), text)
    const target = path.join(mkdtempSync(path.join(os.tmpdir(), 'ck-target-')), 'My Novel')
    await importFiles([path.join(src, 'novel.txt')], target)
    const s = await until('plan')
    expect(s.preview!.parts[0].chapters.map((c) => c.title)).toEqual(['Opening', 'Chapter One', 'Chapter Two'])
    await applyArrange()
    await until('done')
    const all = readdirSync(path.join(target, 'manuscript'), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(path.join(e.parentPath, e.name), 'utf8'))
    expect(missingLines([text], all)).toEqual([])
    expect(readFileSync(path.join(target, 'manuscript/02-chapter-one/chapter.md'), 'utf8')).toBe('# Chapter One\n')
    expect(readFileSync(path.join(target, 'manuscript/02-chapter-one/01-chapter-one.md'), 'utf8')).toBe('The ferry was late.\n\n* * *\n\nShe waited.\n')
    expect(readFileSync(path.join(src, 'novel.txt'), 'utf8')).toBe(text)
    expect(getArrange()!.canUndo).toBeFalsy()
    await cancelArrange()
  })

  it('reads a Word manuscript', async () => {
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    zip.file('word/_rels/document.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
    zip.file('word/styles.xml', '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>')
    const p = (t: string, style = '', italic = false): string =>
      `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r>${italic ? '<w:rPr><w:i/></w:rPr>' : ''}<w:t xml:space="preserve">${t}</w:t></w:r></w:p>`
    zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${p('Chapter One', 'Heading1')}${p('The ferry was late &amp; cold.')}${p('Very', '', true)}${p('Chapter Two', 'Heading1')}${p('Rain.')}</w:body></w:document>`)
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    expect(await docxToMarkdown(bytes)).toBe('# Chapter One\n\nThe ferry was late & cold.\n\n*Very*\n\n# Chapter Two\n\nRain.\n')

    const src = mkdtempSync(path.join(os.tmpdir(), 'ck-src-'))
    writeFileSync(path.join(src, 'Novel.docx'), bytes)
    const target = path.join(mkdtempSync(path.join(os.tmpdir(), 'ck-target-')), 'Novel')
    await importFiles([path.join(src, 'Novel.docx')], target)
    const s = await until('plan')
    expect(s.activity).toContain('Converted Novel.docx to Markdown')
    expect(s.preview!.parts[0].chapters.map((c) => c.title)).toEqual(['Chapter One', 'Chapter Two'])
    await cancelArrange()
    expect(existsSync(target)).toBe(false)
  })
})
