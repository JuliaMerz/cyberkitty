// The book on disk: one folder of Markdown files. Markdown is the source of
// truth for every word; everything CyberKitty adds lives under .cyberkitty/.
//
//   book.md, summary.md, theme.md, tropes.md, characters.md, outline.md
//   style.md                                  the style page
//   bible.md                                  planned bible entries, by hand
//   bible/characters.md, events.md, …        the story bible as Markdown (see shared/biblemd.ts)
//   manuscript/01-the-harbor/chapter.md       # The Harbor, then the chapter's intent
//   manuscript/01-the-harbor/01-arrival.md        prose only
//   manuscript/01-the-harbor/01-arrival.notes.md  the scratchpad
//   manuscript/01-the-harbor/01n-a-thought.note.md a note woven in after that scene (see shared/order.ts)
//   manuscript/01n-between.note.md            a note between chapters 1 and 2
//   manuscript/02-part-two/part.md            a part: a folder of chapters, its title in part.md
//   manuscript/02-part-two/01-the-storm/…     a chapter in that part (parts can hold parts)
//   notes/**/*.md                             the Notes section: the author's scratch notes, in folders at any depth
//   .cyberkitty/scenes/01-the-harbor/01-arrival.json   sidecar for both scene files
//   .cyberkitty/docs/<page>.json              sidecars for pages and chapters
//   .cyberkitty/docs/notes/<note path>.json   sidecars for notes
//   .cyberkitty/*.json                        chat, bible sidecar, summaries, alerts, changes
//   .cyberkitty/history.git                   hidden snapshots

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { healMarks } from '@shared/anchors'
import { firstHeading, humanize, slugify } from '@shared/notes'
import { byName, keyBetween } from '@shared/order'
import { composeStyle, inlineSamples, STYLE_TEMPLATE } from '@shared/style'
import { isNotebookFresh, isSampleId, NOTE_EXT, NOTEBOOK_PAGE, NOTEBOOK_TEMPLATE, NOTES_DIR, type BookTree, type ChapterRef, type DocContent, type DocRef, type MarkRecord, type NotePlace, type NoteRef, type PageName, type PartRef, type Placement, type SceneFile, type SceneRef, type Sidecar, STYLE_DIR } from '@shared/types'

export const MANUSCRIPT = 'manuscript'
export const META = '.cyberkitty'

const NOTES_EXT = '.notes.md'
/** The file that makes a manuscript folder a part, and holds its title. */
export const PART_FILE = 'part.md'

/** A folder of the manuscript and what it is: a part holds chapters (and parts); a chapter holds scenes. */
interface Folder {
  id: string
  kind: 'part' | 'chapter'
  parent: string
}

/** Called after any document's marks are written. */
export const markListeners = new Set<(book: Book, ref: DocRef, marks: MarkRecord[]) => void>()

export function emptySidecar(): Sidecar {
  return { version: 1, marks: [] }
}

export interface SceneText {
  id: string
  chapterId: string
  title: string
  prose: string | null
  notes: string | null
}

export interface NoteText {
  id: string
  title: string
  /** notes, notes/<folder>, manuscript, or a chapter id. */
  folder: string
  text: string
}

/** Whether an id names a note: a Markdown file under notes/, or a .note.md file among the chapters or in a chapter. */
export function isNoteId(id: string): boolean {
  const parts = id.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.')) || !id.endsWith('.md')) return false
  if (parts[0] === NOTES_DIR) return parts.length >= 2
  return parts[0] === MANUSCRIPT && id.endsWith(NOTE_EXT) && parts.length >= 2
}

/** Whether a path is a folder of the Notes section (notes/…), the section itself left out. */
export function isNoteFolder(id: string): boolean {
  const parts = id.split('/')
  return parts[0] === NOTES_DIR && parts.length >= 2 && !parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.'))
}

/** The folder a note is in. */
export function noteFolder(id: string): string {
  return id.split('/').slice(0, -1).join('/')
}

/** A note's file name without its order key and extension: "02n-the-shed.note.md" is "the-shed". */
function noteSlug(id: string): string {
  const name = id.split('/').pop() ?? id
  return name.replace(NOTE_EXT, '').replace(/\.md$/, '').replace(/^\d+[a-z]*-/, '') || 'note'
}

function noteTitle(id: string, text: string | null): string {
  const s = noteSlug(id).replace(/-/g, ' ')
  return firstHeading(text) ?? s.charAt(0).toUpperCase() + s.slice(1)
}

export class Book {
  constructor(public readonly root: string) {}

  static async isBook(dir: string): Promise<boolean> {
    return exists(path.join(dir, MANUSCRIPT))
  }

  /** Create a new, empty book in an existing folder. Nothing already there is changed. */
  static async create(dir: string, title: string): Promise<Book> {
    await fs.mkdir(path.join(dir, MANUSCRIPT), { recursive: true })
    const seed: Array<[string, string]> = [
      ['book.md', `# ${title}\n`],
      ['style.md', STYLE_TEMPLATE],
      ['summary.md', '# Summary\n\n'],
      ['theme.md', '# Theme\n\n'],
      ['tropes.md', '# Tropes and subversions\n\n'],
      ['characters.md', '# Characters\n\n'],
      ['outline.md', '# Outline\n\n'],
      ['bible.md', BIBLE_TEMPLATE],
      [NOTEBOOK_PAGE, NOTEBOOK_TEMPLATE]
    ]
    for (const [name, text] of seed) {
      if (!(await exists(path.join(dir, name)))) await fs.writeFile(path.join(dir, name), text)
    }
    return new Book(dir)
  }

  abs(rel: string): string {
    const p = path.resolve(this.root, rel)
    if (p !== this.root && !p.startsWith(this.root + path.sep)) throw new Error(`Path outside the book: ${rel}`)
    return p
  }

  scenePath(sceneId: string, file: SceneFile): string {
    return this.abs(sceneId + (file === 'notes' ? NOTES_EXT : '.md'))
  }

  docPath(ref: DocRef): string {
    if (ref.kind === 'note') {
      if (!isNoteId(ref.id) && !isSampleId(ref.id)) throw new Error(`Not a note: ${ref.id}`)
      return this.abs(ref.id)
    }
    if (ref.kind === 'scene') return this.scenePath(ref.sceneId, ref.file)
    if (ref.kind === 'chapter') return this.abs(`${ref.chapterId}/chapter.md`)
    return this.abs(ref.name)
  }

  sidecarPath(ref: DocRef): string {
    if (ref.kind === 'note') return this.abs(path.join(META, 'docs', 'notes', ref.id.replace(/\.md$/, '') + '.json'))
    if (ref.kind === 'scene') return this.abs(path.join(META, 'scenes', path.relative(MANUSCRIPT, ref.sceneId) + '.json'))
    if (ref.kind === 'chapter') return this.abs(path.join(META, 'docs', 'chapters', path.relative(MANUSCRIPT, ref.chapterId) + '.json'))
    return this.abs(path.join(META, 'docs', ref.name + '.json'))
  }

  async title(): Promise<string> {
    return firstHeading(await readOrNull(this.abs('book.md'))) ?? path.basename(this.root)
  }

  async scenes(): Promise<SceneText[]> {
    const out: SceneText[] = []
    for (const c of await this.chapterDirs()) {
      for (const stem of await this.sceneStems(c)) {
        const id = `${c}/${stem}`
        const prose = await readOrNull(this.scenePath(id, 'prose'))
        const notes = await readOrNull(this.scenePath(id, 'notes'))
        out.push({ id, chapterId: c, title: firstHeading(prose) ?? firstHeading(notes) ?? humanize(stem), prose, notes })
      }
    }
    return out
  }

  /**
   * The manuscript's folders in reading order, depth first. A folder is a part
   * when it has a part.md, or when it holds only folders (and notes); anything
   * else is a chapter, so a folder made outside the app reads the way it looks.
   */
  async folders(): Promise<Folder[]> {
    const out: Folder[] = []
    const walk = async (dir: string): Promise<void> => {
      const subs = (await listDir(this.abs(dir))).filter((d) => d.isDirectory() && !d.name.startsWith('.')).sort((a, b) => byName(a.name, b.name))
      for (const d of subs) {
        const id = `${dir}/${d.name}`
        const inside = (await listDir(this.abs(id))).filter((e) => !e.name.startsWith('.'))
        const files = inside.filter((e) => e.isFile()).map((e) => e.name)
        const chapterish = files.some((f) => f === 'chapter.md' || (f.endsWith('.md') && !f.endsWith(NOTE_EXT) && f !== PART_FILE))
        const part = files.includes(PART_FILE) || (!chapterish && inside.some((e) => e.isDirectory()))
        out.push({ id, kind: part ? 'part' : 'chapter', parent: dir })
        if (part) await walk(id)
      }
    }
    await walk(MANUSCRIPT)
    return out
  }

  private async chapterDirs(): Promise<string[]> {
    return (await this.folders()).filter((f) => f.kind === 'chapter').map((f) => f.id)
  }

  async isChapter(id: string): Promise<boolean> {
    return (await this.chapterDirs()).includes(id)
  }

  async isPart(id: string): Promise<boolean> {
    return (await this.folders()).some((f) => f.id === id && f.kind === 'part')
  }

  /** Every folder of the Notes section, empty ones too, in order. */
  async noteFolders(): Promise<string[]> {
    const out: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const d of (await listDir(this.abs(dir))).filter((e) => e.isDirectory() && !e.name.startsWith('.')).sort((a, b) => byName(a.name, b.name))) {
        out.push(`${dir}/${d.name}`)
        await walk(`${dir}/${d.name}`)
      }
    }
    await walk(NOTES_DIR)
    return out
  }

  private async sceneStems(chapterId: string): Promise<string[]> {
    const files = (await listDir(this.abs(chapterId))).filter((f) => f.isFile()).map((f) => f.name)
    const stems = new Set<string>()
    for (const f of files) {
      if (f === 'chapter.md' || f.endsWith(NOTE_EXT)) continue
      if (f.endsWith(NOTES_EXT)) stems.add(f.slice(0, -NOTES_EXT.length))
      else if (f.endsWith('.md')) stems.add(f.slice(0, -3))
    }
    return [...stems].sort()
  }

  /** Every note: the Notes section first, then the woven ones in manuscript order. */
  async notes(): Promise<NoteText[]> {
    const ids: string[] = []
    const walk = async (dir: string): Promise<void> => {
      const entries = (await listDir(this.abs(dir))).filter((e) => !e.name.startsWith('.')).sort((a, b) => byName(a.name, b.name))
      for (const e of entries) if (e.isFile() && e.name.endsWith('.md')) ids.push(`${dir}/${e.name}`)
      for (const e of entries) if (e.isDirectory()) await walk(`${dir}/${e.name}`)
    }
    await walk(NOTES_DIR)
    for (const dir of [MANUSCRIPT, ...(await this.folders()).map((f) => f.id)]) {
      for (const e of await listDir(this.abs(dir))) if (e.isFile() && e.name.endsWith(NOTE_EXT)) ids.push(`${dir}/${e.name}`)
    }
    const out: NoteText[] = []
    for (const id of ids) {
      const text = (await readOrNull(this.abs(id))) ?? ''
      out.push({ id, title: noteTitle(id, text), folder: noteFolder(id), text })
    }
    return out
  }

  async readNote(id: string): Promise<NoteText | null> {
    if (!isNoteId(id) && !isSampleId(id)) return null
    const text = await readOrNull(this.abs(id))
    return text === null ? null : { id, title: noteTitle(id, text), folder: noteFolder(id), text }
  }

  /** What sits in a manuscript folder, in reading order: parts, chapters or scenes, and notes, by name. */
  private async orderIn(folder: string, notes?: NoteText[], folders?: Folder[]): Promise<Array<{ id: string; name: string }>> {
    const all = notes ?? (await this.notes())
    const dirs = folders ?? (await this.folders())
    const isChapter = dirs.some((f) => f.id === folder && f.kind === 'chapter')
    const items = isChapter
      ? (await this.sceneStems(folder)).map((stem) => ({ id: `${folder}/${stem}`, name: stem }))
      : dirs.filter((f) => f.parent === folder).map((f) => ({ id: f.id, name: f.id.slice(folder.length + 1) }))
    for (const n of all) if (n.folder === folder) items.push({ id: n.id, name: n.id.slice(folder.length + 1, -NOTE_EXT.length) })
    return items.sort((a, b) => byName(a.name, b.name))
  }

  async tree(): Promise<BookTree> {
    const chapters: ChapterRef[] = []
    const parts: PartRef[] = []
    const scenes = await this.scenes()
    const notes = await this.notes()
    const folders = await this.folders()
    const noteRef = (n: NoteText): NoteRef => ({ id: n.id, title: n.title, folder: n.folder, words: countWords(stripHeading(n.text)) })
    for (const f of folders) {
      const base = f.id.slice(f.parent.length + 1)
      if (f.kind === 'part') {
        parts.push({
          id: f.id,
          title: firstHeading(await readOrNull(this.abs(`${f.id}/${PART_FILE}`))) ?? humanize(base),
          parent: f.parent,
          order: (await this.orderIn(f.id, notes, folders)).map((x) => x.id),
          notes: notes.filter((n) => n.folder === f.id).map(noteRef)
        })
        continue
      }
      const dir = f.id
      const chapterMd = await readOrNull(this.abs(`${dir}/chapter.md`))
      const refs: SceneRef[] = []
      for (const s of scenes.filter((x) => x.chapterId === dir)) {
        const sidecar = await this.readSidecar({ kind: 'scene', sceneId: s.id, file: 'prose' })
        const live = s.prose === null ? [] : healMarks(s.prose, sidecar.marks.filter((m) => m.file === 'prose')).marks
        const body = s.prose ? stripHeading(s.prose) : ''
        refs.push({
          id: s.id,
          chapterId: dir,
          title: s.title,
          hasProse: body.trim().length > 0,
          hasNotes: s.notes !== null && stripHeading(s.notes).trim().length > 0,
          toReview: live.filter((m) => m.kind === 'unreviewed' || m.kind === 'updated').length,
          conflicts: live.filter((m) => m.kind === 'conflict').length,
          words: countWords(body)
        })
      }
      chapters.push({
        id: dir,
        number: chapters.length + 1,
        title: firstHeading(chapterMd) ?? humanize(base),
        parent: f.parent,
        scenes: refs,
        notes: notes.filter((n) => n.folder === dir).map(noteRef),
        order: (await this.orderIn(dir, notes, folders)).map((x) => x.id)
      })
    }
    return {
      root: this.root,
      title: await this.title(),
      chapters,
      parts,
      notes: notes.filter((n) => n.folder === NOTES_DIR || n.folder.startsWith(`${NOTES_DIR}/`)).map(noteRef),
      noteFolders: await this.noteFolders(),
      manuscriptNotes: notes.filter((n) => n.folder === MANUSCRIPT).map(noteRef),
      order: (await this.orderIn(MANUSCRIPT, notes, folders)).map((x) => x.id),
      openAlerts: 0,
      divergedOutline: 0,
      notebookFresh: (await this.readDoc({ kind: 'page', name: NOTEBOOK_PAGE })).marks.filter(isNotebookFresh).length,
      samples: (await this.samples()).map(noteRef)
    }
  }

  // ---- Style samples: the author's prose, one page each in style/ ----------

  /** Every sample page, by file name. */
  async samples(): Promise<NoteText[]> {
    const out: NoteText[] = []
    const entries = (await listDir(this.abs(STYLE_DIR))).filter((e) => e.isFile() && isSampleId(`${STYLE_DIR}/${e.name}`)).sort((a, b) => byName(a.name, b.name))
    for (const e of entries) {
      const id = `${STYLE_DIR}/${e.name}`
      const text = (await readOrNull(this.abs(id))) ?? ''
      out.push({ id, title: noteTitle(id, text), folder: STYLE_DIR, text })
    }
    return out
  }

  /** The style page as every Claude reads it: style.md with the sample pages under its Samples heading. */
  async styleText(): Promise<string | null> {
    return composeStyle(await this.readText('style.md'), await this.samples())
  }

  /** A new sample page holding `body`, titled; returns its id. */
  async createSample(title: string, body = ''): Promise<string> {
    const name = title.trim() || 'Sample'
    const id = await this.freeName(STYLE_DIR, (i) => `${slugify(name) || 'sample'}${i > 1 ? `-${i}` : ''}.md`, (x) => exists(this.abs(x)))
    await fs.mkdir(this.abs(STYLE_DIR), { recursive: true })
    await atomicWrite(this.abs(id), `# ${name}\n\n${body.trim() ? `${body.trim()}\n` : ''}`)
    return id
  }

  /** Remove a sample page and what the app kept for it. History still has it. */
  async removeSample(id: string): Promise<void> {
    if (!isSampleId(id)) throw new Error(`Not a style sample: ${id}`)
    await fs.rm(this.abs(id), { force: true })
    await fs.rm(this.sidecarPath({ kind: 'note', id }), { force: true })
  }

  /** Bring in files of the author's prose as sample pages, one each: a title from the first heading, else the file name. */
  async importSamples(files: string[]): Promise<string[]> {
    const ids: string[] = []
    for (const file of [...files].sort()) {
      const text = (await fs.readFile(file, 'utf8')).replace(/\r\n/g, '\n')
      const title = firstHeading(text) ?? path.basename(file).replace(/\.(md|markdown|txt)$/i, '').replace(/^\d+[-_ ]*/, '').replace(/[-_]+/g, ' ')
      ids.push(await this.createSample(title, text.replace(/^\s*#\s[^\n]*\n?/, '')))
    }
    return ids
  }

  /** Move the samples written on style.md itself into pages of their own; style.md keeps the rest. Returns the new ids. */
  async samplesFromStylePage(): Promise<string[]> {
    const split = inlineSamples(await this.readText('style.md'))
    if (!split) return []
    const ids: string[] = []
    for (const x of split.samples) ids.push(await this.createSample(x.title, x.text))
    await atomicWrite(this.abs('style.md'), split.rest)
    return ids
  }

  /**
   * The name prefix for something new in a manuscript folder: the next number
   * at the end, or a key that sorts between its neighbours (see order.ts).
   */
  private async slotKey(folder: string, after: string | null | undefined, self?: string): Promise<string> {
    const items = (await this.orderIn(folder)).filter((x) => x.id !== self)
    // An empty folder starts at 01, as if the item were appended.
    if (after === undefined || !items.length) return pad(Math.max(0, ...items.map((x) => parseInt(x.name, 10) || 0)) + 1)
    const at = after === null ? -1 : items.findIndex((x) => x.id === after)
    const i = at === -1 && after !== null ? items.length - 1 : at
    return keyBetween(items[i]?.name ?? null, items[i + 1]?.name ?? null)
  }

  /** A free name in a folder: the base, or the base with -2, -3… */
  private async freeName(folder: string, base: (n: number) => string, taken: (id: string) => Promise<boolean>, self?: string): Promise<string> {
    for (let i = 1; ; i++) {
      const id = `${folder}/${base(i)}`
      if (id === self || !(await taken(id))) return id
    }
  }

  /** The id a note would have at a place: a slug under notes/, or a name that sorts into its spot in the manuscript. */
  private async noteIdAt(place: NotePlace, slug: string, self?: string): Promise<string> {
    let folder: string
    let name: (n: number) => string
    if (place.where === 'notes') {
      folder = place.folder && (place.folder === NOTES_DIR || place.folder.startsWith(`${NOTES_DIR}/`)) ? place.folder : NOTES_DIR
      name = (i) => `${slug}${i > 1 ? `-${i}` : ''}.md`
    } else {
      folder = place.chapterId ?? place.partId ?? MANUSCRIPT
      if (folder !== MANUSCRIPT && !(await this.folders()).some((f) => f.id === folder)) throw new Error(`No such chapter or part: ${folder}`)
      const key = await this.slotKey(folder, place.after, self)
      name = (n) => `${key}-${slug}${n > 1 ? `-${n}` : ''}${NOTE_EXT}`
    }
    for (let i = 1; ; i++) {
      const id = `${folder}/${name(i)}`
      if (id === self || !(await exists(this.abs(id)))) return id
    }
  }

  async createNote(title: string, place: NotePlace, body = ''): Promise<string> {
    const id = await this.noteIdAt(place, slugify(title))
    await atomicWrite(this.abs(id), `# ${title}\n\n${body}`)
    return id
  }

  /** Move a note between the Notes section and the manuscript, or to another spot. Its marks go with it. */
  async moveNote(id: string, place: NotePlace): Promise<string> {
    if (!isNoteId(id) || !(await exists(this.abs(id)))) throw new Error(`No such note: ${id}`)
    const to = await this.noteIdAt(place, noteSlug(id), id)
    if (to === id) return id
    await this.renameDoc({ kind: 'note', id }, { kind: 'note', id: to })
    return to
  }

  /** A note in a chapter becomes the notes file of a new scene, in the same place. */
  async noteToScene(id: string): Promise<string> {
    const folder = noteFolder(id)
    if (!isNoteId(id) || !id.endsWith(NOTE_EXT) || !(await this.isChapter(folder))) throw new Error('Only a note inside a chapter can become a scene. Move it into a chapter first.')
    const sceneId = id.slice(0, -NOTE_EXT.length)
    if ((await exists(this.scenePath(sceneId, 'notes'))) || (await exists(this.scenePath(sceneId, 'prose')))) throw new Error('A scene with that name already exists.')
    await this.renameDoc({ kind: 'note', id }, { kind: 'scene', sceneId, file: 'notes' })
    return sceneId
  }

  /** A scene with no prose yet becomes a note in its place. */
  async sceneToNote(sceneId: string): Promise<string> {
    const prose = await readOrNull(this.scenePath(sceneId, 'prose'))
    if (prose !== null && stripHeading(prose).trim()) throw new Error('This scene has prose. Only a scene with no prose yet can become a note.')
    const id = `${sceneId}${NOTE_EXT}`
    if (await exists(this.abs(id))) throw new Error('A note with that name already exists.')
    const notesFile = this.scenePath(sceneId, 'notes')
    if (await exists(notesFile)) await this.renameDoc({ kind: 'scene', sceneId, file: 'notes' }, { kind: 'note', id })
    else await atomicWrite(this.abs(id), `# ${firstHeading(prose) ?? humanize(sceneId.split('/').pop() ?? '')}\n\n`)
    if (prose !== null) await fs.rm(this.scenePath(sceneId, 'prose'), { force: true })
    await fs.rm(this.sidecarPath({ kind: 'scene', sceneId, file: 'notes' }), { force: true })
    return id
  }

  /** Rename a document's file and carry its marks to the new place. */
  private async renameDoc(from: DocRef, to: DocRef): Promise<void> {
    const src = this.docPath(from)
    const dst = this.docPath(to)
    await fs.mkdir(path.dirname(dst), { recursive: true })
    await fs.rename(src, dst)
    // Written straight to the sidecar: the marks are not new, so listeners need not hear of them.
    const marks = (await this.readSidecar(from)).marks.filter((m) => m.file === (from.kind === 'scene' ? from.file : 'prose'))
    if (marks.length) {
      const file: SceneFile = to.kind === 'scene' ? to.file : 'prose'
      const cur = await this.readSidecar(to)
      const p = this.sidecarPath(to)
      await fs.mkdir(path.dirname(p), { recursive: true })
      await atomicWrite(p, JSON.stringify({ version: 1, marks: [...cur.marks.filter((m) => m.file !== file), ...marks.map((m) => ({ ...m, file }))] }, null, 2) + '\n')
    }
    if (from.kind === 'scene') {
      const cur = await this.readSidecar(from)
      const rest = cur.marks.filter((m) => m.file !== from.file)
      if (rest.length) await atomicWrite(this.sidecarPath(from), JSON.stringify({ version: 1, marks: rest }, null, 2) + '\n')
      else await fs.rm(this.sidecarPath(from), { force: true })
    } else await fs.rm(this.sidecarPath(from), { force: true })
  }

  /** A new chapter, at the end of the manuscript or of a part, or after a given item. */
  async createChapter(title: string, at: Placement = { parent: MANUSCRIPT }): Promise<string> {
    await this.requireContainer(at.parent)
    const key = await this.slotKey(at.parent, at.after)
    const id = await this.freeName(at.parent, (i) => `${key}-${slugify(title)}${i > 1 ? `-${i}` : ''}`, (x) => exists(this.abs(x)))
    await fs.mkdir(this.abs(id), { recursive: true })
    await atomicWrite(this.abs(`${id}/chapter.md`), `# ${title}\n\n`)
    return id
  }

  /** A new part: a folder for chapters, with its title in part.md. */
  async createPart(title: string, at: Placement = { parent: MANUSCRIPT }): Promise<string> {
    await this.requireContainer(at.parent)
    const key = await this.slotKey(at.parent, at.after)
    const id = await this.freeName(at.parent, (i) => `${key}-${slugify(title)}${i > 1 ? `-${i}` : ''}`, (x) => exists(this.abs(x)))
    await fs.mkdir(this.abs(id), { recursive: true })
    await atomicWrite(this.abs(`${id}/${PART_FILE}`), `# ${title}\n`)
    return id
  }

  async renamePart(id: string, title: string): Promise<void> {
    if (!(await this.isPart(id))) throw new Error(`No such part: ${id}`)
    const p = this.abs(`${id}/${PART_FILE}`)
    const text = await readOrNull(p)
    await atomicWrite(p, text && /^#\s+.*$/m.test(text) ? text.replace(/^#\s+.*$/m, `# ${title}`) : `# ${title}\n${text ? `\n${text}` : ''}`)
  }

  private async requireContainer(folder: string): Promise<void> {
    if (folder !== MANUSCRIPT && !(await this.isPart(folder))) throw new Error(`No such part: ${folder}`)
  }

  /** Move a chapter or a part to another place in the manuscript. Its scenes and notes go with it; returns its new id. */
  async moveManuscriptFolder(id: string, at: Placement): Promise<string> {
    const folders = await this.folders()
    const self = folders.find((f) => f.id === id)
    if (!self) throw new Error(`No such chapter or part: ${id}`)
    await this.requireContainer(at.parent)
    if (at.parent === id || at.parent.startsWith(`${id}/`)) throw new Error('A part cannot go inside itself.')
    const key = await this.slotKey(at.parent, at.after, id)
    const slug = (id.split('/').pop() ?? '').replace(/^\d+[a-z]*-/, '') || 'untitled'
    const to = await this.freeName(at.parent, (i) => `${key}-${slug}${i > 1 ? `-${i}` : ''}`, (x) => exists(this.abs(x)), id)
    if (to === id) return id
    await this.moveFolder(id, to)
    return to
  }

  /** A new folder in the Notes section. */
  async createNoteFolder(name: string, parent: string = NOTES_DIR): Promise<string> {
    if (parent !== NOTES_DIR && !isNoteFolder(parent)) throw new Error(`Not a notes folder: ${parent}`)
    const id = await this.freeName(parent, (i) => `${folderName(name)}${i > 1 ? ` ${i}` : ''}`, (x) => exists(this.abs(x)))
    await fs.mkdir(this.abs(id), { recursive: true })
    return id
  }

  /** Rename a notes folder, or move it into another one. Its notes go with it; returns its new id. */
  async moveNoteFolder(id: string, parent: string, name?: string): Promise<string> {
    if (!isNoteFolder(id) || !(await exists(this.abs(id)))) throw new Error(`No such folder: ${id}`)
    if (parent !== NOTES_DIR && !isNoteFolder(parent)) throw new Error(`Not a notes folder: ${parent}`)
    if (parent === id || parent.startsWith(`${id}/`)) throw new Error('A folder cannot go inside itself.')
    const base = name ? folderName(name) : (id.split('/').pop() ?? 'folder')
    const to = await this.freeName(parent, (i) => `${base}${i > 1 ? ` ${i}` : ''}`, (x) => exists(this.abs(x)), id)
    if (to === id) return id
    await this.moveFolder(id, to)
    return to
  }

  /** Remove an empty folder: a notes folder or a part with nothing in it. */
  async removeEmptyFolder(id: string): Promise<void> {
    const inNotes = isNoteFolder(id)
    if (!inNotes && !(await this.isPart(id))) throw new Error(`Not a folder that can be removed: ${id}`)
    const left = (await listDir(this.abs(id))).filter((e) => !(e.isFile() && e.name === PART_FILE) && !e.name.startsWith('.'))
    if (left.length) throw new Error('This folder is not empty. Move what is in it first.')
    await fs.rm(this.abs(id), { recursive: true, force: true })
  }

  /**
   * Rename a folder and carry everything CyberKitty keeps about what is in it:
   * scene, chapter and note sidecars. Ids elsewhere (chat, alerts, the bible)
   * are the caller's to rewrite, through the stores.
   */
  private async moveFolder(from: string, to: string): Promise<void> {
    await fs.mkdir(path.dirname(this.abs(to)), { recursive: true })
    await fs.rename(this.abs(from), this.abs(to))
    const moves: Array<[string, string]> = []
    if (from.startsWith(`${MANUSCRIPT}/`)) {
      const a = path.relative(MANUSCRIPT, from)
      const b = path.relative(MANUSCRIPT, to)
      moves.push([path.join(META, 'scenes', a), path.join(META, 'scenes', b)])
      moves.push([path.join(META, 'docs', 'chapters', a), path.join(META, 'docs', 'chapters', b)])
      moves.push([path.join(META, 'docs', 'chapters', `${a}.json`), path.join(META, 'docs', 'chapters', `${b}.json`)])
    }
    moves.push([path.join(META, 'docs', 'notes', from), path.join(META, 'docs', 'notes', to)])
    for (const [a, b] of moves) {
      if (!(await exists(this.abs(a)))) continue
      await fs.mkdir(path.dirname(this.abs(b)), { recursive: true })
      await fs.rename(this.abs(a), this.abs(b))
    }
  }

  async createScene(chapterId: string, title: string, notes?: string, prose?: string, after?: string | null): Promise<string> {
    if (!(await this.isChapter(chapterId))) throw new Error(`No such chapter: ${chapterId}`)
    // After everything in the chapter, notes included, unless told where.
    const key = await this.slotKey(chapterId, after)
    const id = await this.freeName(chapterId, (i) => `${key}-${slugify(title)}${i > 1 ? `-${i}` : ''}`, async (x) => (await exists(this.scenePath(x, 'notes'))) || (await exists(this.scenePath(x, 'prose'))))
    // A new scene starts as notes only: a scene not drafted yet.
    await atomicWrite(this.scenePath(id, 'notes'), notes ?? `# ${title}\n\n`)
    if (prose !== undefined) await atomicWrite(this.scenePath(id, 'prose'), prose)
    return id
  }

  /** Move a scene to another spot in its chapter, or into another chapter. Its notes, prose and marks go with it; returns its new id. */
  async moveScene(sceneId: string, chapterId: string, after: string | null | undefined): Promise<string> {
    const present: SceneFile[] = []
    for (const f of ['notes', 'prose'] as const) if (await exists(this.scenePath(sceneId, f))) present.push(f)
    if (!present.length) throw new Error(`No such scene: ${sceneId}`)
    if (!(await this.isChapter(chapterId))) throw new Error(`No such chapter: ${chapterId}`)
    if (after === sceneId) return sceneId
    const key = await this.slotKey(chapterId, after, sceneId)
    const slug = (sceneId.split('/').pop() ?? '').replace(/^\d+[a-z]*-/, '') || 'untitled'
    const to = await this.freeName(chapterId, (i) => `${key}-${slug}${i > 1 ? `-${i}` : ''}`, async (x) => (await exists(this.scenePath(x, 'notes'))) || (await exists(this.scenePath(x, 'prose'))), sceneId)
    if (to === sceneId) return sceneId
    for (const f of present) {
      await fs.mkdir(path.dirname(this.scenePath(to, f)), { recursive: true })
      await fs.rename(this.scenePath(sceneId, f), this.scenePath(to, f))
    }
    // One sidecar holds both files' marks.
    const from = this.sidecarPath({ kind: 'scene', sceneId, file: 'prose' })
    if (await exists(from)) {
      const dst = this.sidecarPath({ kind: 'scene', sceneId: to, file: 'prose' })
      await fs.mkdir(path.dirname(dst), { recursive: true })
      await fs.rename(from, dst)
    }
    return to
  }

  /** Rename by rewriting the title heading; the file name stays, so links and history hold. */
  async renameScene(sceneId: string, title: string): Promise<void> {
    for (const file of ['prose', 'notes'] as const) {
      const p = this.scenePath(sceneId, file)
      const text = await readOrNull(p)
      if (text === null) continue
      const next = /^#\s+.*$/m.test(text) ? text.replace(/^#\s+.*$/m, `# ${title}`) : `# ${title}\n\n${text}`
      await atomicWrite(p, next)
    }
  }

  async readDoc(ref: DocRef): Promise<DocContent> {
    const text = await readOrNull(this.docPath(ref))
    const stored = await this.readSidecar(ref)
    const file: SceneFile = ref.kind === 'scene' ? ref.file : 'prose'
    // Heal against whatever is on disk now; edits made outside the app count.
    const marks = healMarks(text ?? '', stored.marks.filter((m) => m.file === file)).marks
    return { text, marks }
  }

  async writeDoc(ref: DocRef, text: string): Promise<void> {
    await atomicWrite(this.docPath(ref), text)
  }

  async readSidecar(ref: DocRef): Promise<Sidecar> {
    const raw = await readOrNull(this.sidecarPath(ref))
    if (!raw) return emptySidecar()
    try {
      const parsed = JSON.parse(raw) as Sidecar
      return parsed && Array.isArray(parsed.marks) ? parsed : emptySidecar()
    } catch {
      // A broken sidecar loses review state, never words.
      return emptySidecar()
    }
  }

  /**
   * Replace the marks of one document; a scene's other file keeps its marks.
   * Every mark write in the app comes through here, from the editor or from
   * the main process, so listeners (the event log) see each mark once it is
   * on disk.
   */
  async writeDocMarks(ref: DocRef, marks: MarkRecord[]): Promise<void> {
    const file: SceneFile = ref.kind === 'scene' ? ref.file : 'prose'
    const cur = await this.readSidecar(ref)
    const next: Sidecar = { version: 1, marks: [...cur.marks.filter((m) => m.file !== file), ...marks.map((m) => ({ ...m, file }))] }
    const p = this.sidecarPath(ref)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await atomicWrite(p, JSON.stringify(next, null, 2) + '\n')
    for (const l of markListeners) l(this, ref, marks)
  }

  async addDocMarks(ref: DocRef, marks: MarkRecord[]): Promise<void> {
    const cur = await this.readDoc(ref)
    await this.writeDocMarks(ref, [...cur.marks, ...marks])
  }

  async readText(rel: string): Promise<string | null> {
    return readOrNull(this.abs(rel))
  }

  async readPage(name: PageName): Promise<string> {
    return (await readOrNull(this.abs(name))) ?? ''
  }

  /** Map an absolute file path back to the document it is. */
  refForPath(abs: string): DocRef | null {
    const rel = path.relative(this.root, abs).split(path.sep).join('/')
    if (!rel.includes('/') && rel.endsWith('.md')) return { kind: 'page', name: rel as PageName }
    if (isNoteId(rel) || isSampleId(rel)) return { kind: 'note', id: rel }
    if (!rel.startsWith(MANUSCRIPT + '/')) return null
    if (rel.endsWith(`/${PART_FILE}`)) return null
    if (rel.endsWith('/chapter.md')) return { kind: 'chapter', chapterId: rel.slice(0, -'/chapter.md'.length) }
    if (rel.endsWith(NOTES_EXT)) return { kind: 'scene', sceneId: rel.slice(0, -NOTES_EXT.length), file: 'notes' }
    if (rel.endsWith('.md')) return { kind: 'scene', sceneId: rel.slice(0, -3), file: 'prose' }
    return null
  }

  /** Store for app data under .cyberkitty/. */
  async readJson<T>(name: string, fallback: T): Promise<T> {
    const raw = await readOrNull(this.abs(path.join(META, name)))
    if (!raw) return fallback
    try {
      return JSON.parse(raw) as T
    } catch {
      return fallback
    }
  }

  async writeJson(name: string, value: unknown): Promise<void> {
    await atomicWrite(this.abs(path.join(META, name)), JSON.stringify(value, null, 2) + '\n')
  }
}

export const BIBLE_TEMPLATE = `# Planned

Facts you have decided before any scene says them. One bullet each; start with who or what it is about.

-
`

export function countWords(text: string): number {
  return (text.match(/[\p{L}\p{N}’']+/gu) ?? []).length
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** A folder name for the Notes section: the author's words, without characters a file system refuses. */
function folderName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '') || 'Folder'
}

export function stripHeading(md: string): string {
  return md.replace(/^\s*#\s+[^\n]*\n?/, '')
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function readOrNull(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
  }
}

async function listDir(p: string): Promise<import('node:fs').Dirent[]> {
  try {
    return await fs.readdir(p, { withFileTypes: true })
  } catch {
    return []
  }
}

let tmpSeq = 0
/** Errors Windows gives while another program (OneDrive, an antivirus scanner, another editor) briefly holds a file. */
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Write a file whole or not at all: a temp file, then a rename over the real
 * one. On Windows the rename can be refused for a moment while something else
 * has the file open, so it is retried for about two seconds; then the file is
 * written in place, which works whenever the file itself can be written.
 */
export async function atomicWrite(p: string, text: string, waits = [50, 100, 200, 400, 600, 800]): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.${tmpSeq++}.tmp`
  await fs.writeFile(tmp, text)
  for (let i = 0; ; i++) {
    try {
      await fs.rename(tmp, p)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!BUSY.has(code)) {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
        throw err
      }
      if (i >= waits.length) break
      await new Promise((r) => setTimeout(r, waits[i]))
    }
  }
  try {
    await fs.writeFile(p, text)
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
}
