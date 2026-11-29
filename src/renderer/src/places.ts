// Where things can go: the choices a "Move to…" menu offers for a note, a
// chapter or a part, in book order, leaving out where the thing is now.

import { NOTES_DIR, type BookTree, type NotePlace, type Placement } from '@shared/types'

export interface Option<P> {
  label: string
  place: P
}
export interface Group<P> {
  group: string
  options: Array<Option<P>>
}

const MANUSCRIPT = 'manuscript'

/** The title of anything in the tree. */
export function titleIn(tree: BookTree, id: string): string {
  return (
    tree.chapters.find((c) => c.id === id)?.title ??
    tree.parts.find((p) => p.id === id)?.title ??
    tree.chapters.flatMap((c) => c.scenes).find((s) => s.id === id)?.title ??
    [...tree.notes, ...tree.manuscriptNotes, ...tree.chapters.flatMap((c) => c.notes), ...tree.parts.flatMap((p) => p.notes)].find((n) => n.id === id)?.title ??
    id.split('/').pop() ??
    id
  )
}

/** A part's title with the parts it sits in: "Book One / Part Two". */
export function partPath(tree: BookTree, id: string): string {
  const out: string[] = []
  for (let p = tree.parts.find((x) => x.id === id); p; p = tree.parts.find((x) => x.id === p!.parent)) out.unshift(p.title)
  return out.join(' / ')
}

/** The item ids in a manuscript folder: the manuscript itself, or a part. */
export function orderOf(tree: BookTree, folder: string): string[] {
  return folder === MANUSCRIPT ? tree.order : (tree.parts.find((p) => p.id === folder)?.order ?? [])
}

/** Whether `place` puts `self` exactly where it already is in `order`. */
function isHere(order: string[], self: string, after: string | null): boolean {
  const i = order.indexOf(self)
  return i !== -1 && (i === 0 ? null : order[i - 1]) === after
}

/** Every spot a chapter or part can move to: the start of a folder, or after any item in it. */
export function placementGroups(tree: BookTree, self: string, parent: string): Array<Group<Placement>> {
  const folders = [MANUSCRIPT, ...tree.parts.map((p) => p.id)].filter((f) => f !== self && !f.startsWith(`${self}/`))
  return folders
    .map((folder) => {
      const order = orderOf(tree, folder)
      const items = order.filter((id) => id !== self)
      const options: Array<Option<Placement>> = [
        { label: folder === MANUSCRIPT ? 'At the start' : 'First in this part', place: { parent: folder, after: null } },
        ...items.map((id) => ({ label: `After “${titleIn(tree, id)}”`, place: { parent: folder, after: id } }))
      ].filter((o) => !(folder === parent && isHere(order, self, o.place.after ?? null)))
      return { group: folder === MANUSCRIPT ? 'Top of the manuscript' : `In ${partPath(tree, folder)}`, options }
    })
    .filter((g) => g.options.length)
}

/** Every spot a note can move to: the Notes section and its folders, between chapters, in a part, or in a chapter. */
export function noteGroups(tree: BookTree, self: string, folder: string): Array<Group<NotePlace>> {
  const groups: Array<Group<NotePlace>> = []
  const noteFolders = [NOTES_DIR, ...tree.noteFolders].filter((f) => f !== folder)
  if (noteFolders.length)
    groups.push({
      group: 'Notes',
      options: noteFolders.map((f) => ({ label: f === NOTES_DIR ? 'The Notes section' : `Notes / ${f.slice(NOTES_DIR.length + 1).split('/').join(' / ')}`, place: { where: 'notes', folder: f } }))
    })
  const among = (container: string, base: Omit<NotePlace & { where: 'manuscript' }, 'after'>, label: string, order: string[], first: string): void => {
    const items = order.filter((id) => id !== self)
    const options: Array<Option<NotePlace>> = [
      { label: first, place: { ...base, after: null } },
      ...items.map((id) => ({ label: `After “${titleIn(tree, id)}”`, place: { ...base, after: id } as NotePlace }))
    ].filter((o) => !(folder === container && o.place.where === 'manuscript' && isHere(order, self, o.place.after)))
    if (options.length) groups.push({ group: label, options })
  }
  among(MANUSCRIPT, { where: 'manuscript' }, 'Between chapters', tree.order, 'Before the first chapter')
  for (const p of tree.parts) among(p.id, { where: 'manuscript', partId: p.id }, `In ${partPath(tree, p.id)}`, p.order, 'First in this part')
  for (const c of tree.chapters) among(c.id, { where: 'manuscript', chapterId: c.id }, `Chapter ${c.number}: ${c.title}`, c.order, 'At the start')
  return groups
}
