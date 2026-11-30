// Folders: parts of the manuscript (folders of chapters), folders in the Notes
// section at any depth, and moving them with everything CyberKitty keeps.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { readingOrder } from '@shared/tree'
import { Book, isNoteId } from '../src/main/project'
import { state } from '../src/main/state'
import { resetLog } from '../src/main/eventlog'
import { bookContextFor, resetSnapshots } from '../src/main/snapshot'
import { manuscriptMarkdown } from '../src/main/export'
import { moveManuscriptFolder, moveNoteFolder, replaceIds, rewriteIds } from '../src/main/folders'
import { chatStore, summaryStore } from '../src/main/stores'

const CH = 'manuscript/01-the-harbor'

function openSample(): Book {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ck-folders-'))
  cpSync(path.resolve('resources/sample-book'), dir, { recursive: true })
  state.book = new Book(dir)
  resetSnapshots()
  resetLog()
  return state.book
}

describe('parts', () => {
  let b: Book
  beforeEach(() => {
    b = openSample()
  })

  it('groups chapters in parts, numbers chapters through the book, and puts things where asked', async () => {
    const one = await b.createPart('Part One', { parent: 'manuscript', after: null })
    expect(one).toBe('manuscript/00n-part-one')
    const storm = await b.createChapter('The Storm', { parent: one })
    const two = await b.createPart('Part Two')
    const island = await b.createChapter('The Island', { parent: two })
    const before = await b.createChapter('Landfall', { parent: two, after: null })
    const note = await b.createNote('Why two parts', { where: 'manuscript', partId: two, after: before })
    expect(isNoteId(note)).toBe(true)
    const tree = await b.tree()
    expect(tree.order).toEqual([one, CH, two])
    expect(tree.parts.map((p) => [p.id, p.title, p.parent])).toEqual([
      [one, 'Part One', 'manuscript'],
      [two, 'Part Two', 'manuscript']
    ])
    expect(tree.parts[1].order).toEqual([before, note, island])
    expect(tree.parts[1].notes.map((n) => n.title)).toEqual(['Why two parts'])
    expect(tree.chapters.map((c) => [c.title, c.number, c.parent])).toEqual([
      ['The Storm', 1, one],
      ['The Harbor', 2, 'manuscript'],
      ['Landfall', 3, two],
      ['The Island', 4, two]
    ])
    expect(storm.startsWith(`${one}/`)).toBe(true)
    expect(readingOrder(tree).map((i) => i.kind)).toEqual(['part', 'chapter', 'chapter', 'part', 'chapter', 'note', 'chapter'])
    // A scene in a chapter in a part is a scene like any other.
    const scene = await b.createScene(island, 'The beach')
    expect((await b.scenes()).find((s) => s.id === scene)?.chapterId).toBe(island)
    expect(b.refForPath(path.join(b.root, `${two}/part.md`))).toBeNull()
  })

  it('reads a folder of chapter folders made in another editor as a part', async () => {
    mkdirSync(path.join(b.root, 'manuscript/02-book-two/01-arrival'), { recursive: true })
    writeFileSync(path.join(b.root, 'manuscript/02-book-two/01-arrival/01-dock.md'), '# Dock\n\nThe dock was new.\n')
    const tree = await b.tree()
    expect(tree.parts.map((p) => [p.id, p.title])).toEqual([['manuscript/02-book-two', 'Book two']])
    expect(tree.chapters.at(-1)?.id).toBe('manuscript/02-book-two/01-arrival')
    expect((await b.scenes()).some((s) => s.id === 'manuscript/02-book-two/01-arrival/01-dock')).toBe(true)
  })

  it('moves a chapter into a part with its scenes, sidecars and ids, and renames parts by their title', async () => {
    const part = await b.createPart('Act I')
    const scenes = (await b.scenes()).filter((s) => s.chapterId === CH).map((s) => s.id)
    // Review state and a chat link that name the chapter's scenes.
    const sidecar = path.join(b.root, '.cyberkitty/scenes/01-the-harbor')
    mkdirSync(sidecar, { recursive: true })
    const stem = scenes[0].split('/').pop()!
    writeFileSync(path.join(sidecar, `${stem}.json`), JSON.stringify({ version: 1, marks: [] }))
    await chatStore.update(() => [{ id: 'c1', role: 'claude', text: `See [the arrival](ck:scene/${scenes[0]}?q=ferry).`, at: new Date().toISOString() }])
    await summaryStore.update(() => ({ [scenes[0]]: { text: 'She arrives.', at: '', seen: true } as never }))
    const to = await moveManuscriptFolder(CH, { parent: part })
    expect(to).toBe(`${part}/01-the-harbor`)
    expect(existsSync(path.join(b.root, CH))).toBe(false)
    expect(existsSync(path.join(b.root, '.cyberkitty/scenes', path.relative('manuscript', to), `${stem}.json`))).toBe(true)
    const moved = scenes[0].replace(CH, to)
    expect((await chatStore.read())[0].text).toContain(`ck:scene/${moved}?q=ferry`)
    expect(Object.keys(await summaryStore.read())).toEqual([moved])
    expect((await b.tree()).chapters[0].parent).toBe(part)
    // A part cannot go inside itself, or inside a part within it.
    await expect(b.moveManuscriptFolder(part, { parent: part })).rejects.toThrow('inside itself')
    await b.renamePart(part, 'Act One')
    expect((await b.tree()).parts[0].title).toBe('Act One')
    expect(readFileSync(path.join(b.root, part, 'part.md'), 'utf8')).toBe('# Act One\n')
    // Out again, to the start of the manuscript.
    const back = await moveManuscriptFolder(to, { parent: 'manuscript', after: null })
    expect((await b.tree()).order[0]).toBe(back)
    await b.removeEmptyFolder(part)
    expect((await b.tree()).parts).toEqual([])
  })

  it('moves a scene within its chapter and into another, with its sidecar and ids', async () => {
    const [arrival, customs] = (await b.scenes()).filter((s) => s.chapterId === CH).map((s) => s.id)
    const sidecar = path.join(b.root, '.cyberkitty/scenes/01-the-harbor')
    mkdirSync(sidecar, { recursive: true })
    writeFileSync(path.join(sidecar, '02-the-customs-shed.json'), JSON.stringify({ version: 1, marks: [] }))
    await summaryStore.update(() => ({ [customs]: { text: 'The shed.', at: '', seen: true } as never }))
    // To the top of its chapter: a number before the first scene, nothing else renamed.
    const top = await b.moveScene(customs, CH, null)
    await rewriteIds(customs, top)
    expect(top).not.toBe(customs)
    expect((await b.scenes()).filter((s) => s.chapterId === CH).map((s) => s.id)).toEqual([top, arrival])
    expect(existsSync(path.join(b.root, `${top}.notes.md`))).toBe(true)
    expect(existsSync(path.join(sidecar, `${top.split('/').pop()}.json`))).toBe(true)
    expect(Object.keys(await summaryStore.read())).toEqual([top])
    // Into another chapter, after its last scene.
    const other = await b.createChapter('The Island')
    const first = await b.createScene(other, 'Landfall')
    const there = await b.moveScene(top, other, first)
    await rewriteIds(top, there)
    expect((await b.scenes()).filter((s) => s.chapterId === other).map((s) => s.id)).toEqual([first, there])
    expect(readFileSync(path.join(b.root, `${there}.notes.md`), 'utf8')).toMatch(/^# The Customs Shed/m)
    expect(Object.keys(await summaryStore.read())).toEqual([there])
    // Dropped where it already is: nothing moves.
    expect(await b.moveScene(there, other, first)).toBe(there)
  })

  it('shows parts to Claude and in the export', async () => {
    const part = await b.createPart('Part One')
    const scene = (await b.scenes())[0].id
    await b.writeDoc({ kind: 'scene', sceneId: scene, file: 'prose' }, '# Arrival\n\nThe ferry was late.\n')
    await moveManuscriptFolder(CH, { parent: part })
    const ctx = await bookContextFor('planner', { style: true, notes: true, history: true }, 0)
    expect(ctx.snapshot).toContain('part="Part One"')
    expect(await manuscriptMarkdown(b)).toMatch(/## Part One\n\n## The Harbor/)
  })
})

describe('notes folders', () => {
  let b: Book
  beforeEach(() => {
    b = openSample()
  })

  it('makes folders inside folders, shows empty ones, and moves and renames them with their notes', async () => {
    const research = await b.createNoteFolder('Research')
    const places = await b.createNoteFolder('Places', research)
    expect(places).toBe('notes/Research/Places')
    const tree0 = await b.tree()
    expect(tree0.noteFolders).toEqual(['notes/Research', 'notes/Research/Places'])
    const harbour = await b.createNote('The harbour', { where: 'notes', folder: places })
    expect(harbour).toBe('notes/Research/Places/the-harbour.md')
    await chatStore.update(() => [{ id: 'c1', role: 'author', text: 'x', at: new Date().toISOString(), place: { label: 'The harbour (a note)', page: 'note', noteId: harbour } }])
    // Move Places to the top of the Notes section, then rename it.
    const top = await moveNoteFolder(places, 'notes')
    expect(top).toBe('notes/Places')
    const renamed = await moveNoteFolder(top, 'notes', 'Settings')
    expect(renamed).toBe('notes/Settings')
    const tree = await b.tree()
    expect(tree.noteFolders).toEqual(['notes/Research', 'notes/Settings'])
    expect(tree.notes.map((n) => n.id)).toContain('notes/Settings/the-harbour.md')
    expect((await chatStore.read())[0].place?.noteId).toBe('notes/Settings/the-harbour.md')
    await expect(b.moveNoteFolder(research, research)).rejects.toThrow('inside itself')
    await expect(b.removeEmptyFolder(renamed)).rejects.toThrow('not empty')
    await b.removeEmptyFolder(research)
    expect((await b.tree()).noteFolders).toEqual(['notes/Settings'])
  })
})

describe('id rewriting', () => {
  it('replaces an id and the ids under it, never a longer name that starts the same', () => {
    const v = { text: 'ck:scene/manuscript/01-a/02-b?q=x and manuscript/01-a-2/01-c', keys: { 'manuscript/01-a/02-b': 1, 'manuscript/01-ab': 2 }, list: ['manuscript/01-a'] }
    expect(replaceIds(v, 'manuscript/01-a', 'manuscript/03-p/01-a')).toEqual({
      text: 'ck:scene/manuscript/03-p/01-a/02-b?q=x and manuscript/01-a-2/01-c',
      keys: { 'manuscript/03-p/01-a/02-b': 1, 'manuscript/01-ab': 2 },
      list: ['manuscript/03-p/01-a']
    })
  })
})
