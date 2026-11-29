// The manuscript in reading order, parts included: what a snapshot, an export
// or a list needs when it walks the book from the first page to the last.

import type { BookTree, ChapterRef, NoteRef, PartRef } from './types'

export type ReadingItem =
  | { kind: 'part'; part: PartRef; depth: number }
  | { kind: 'chapter'; chapter: ChapterRef; depth: number }
  | { kind: 'note'; note: NoteRef; depth: number }

/** Every part, chapter and between-chapter note, depth first, each part before what is in it. */
export function readingOrder(tree: BookTree): ReadingItem[] {
  const out: ReadingItem[] = []
  const walk = (order: string[], notes: NoteRef[], depth: number): void => {
    for (const id of order) {
      const part = tree.parts.find((p) => p.id === id)
      if (part) {
        out.push({ kind: 'part', part, depth })
        walk(part.order, part.notes, depth + 1)
        continue
      }
      const chapter = tree.chapters.find((c) => c.id === id)
      if (chapter) {
        out.push({ kind: 'chapter', chapter, depth })
        continue
      }
      const note = notes.find((n) => n.id === id)
      if (note) out.push({ kind: 'note', note, depth })
    }
  }
  walk(tree.order, tree.manuscriptNotes, 0)
  return out
}

/** The titles of the parts a chapter or part is in, outermost first. */
export function partTitles(tree: BookTree, id: string): string[] {
  const out: string[] = []
  let parent = tree.chapters.find((c) => c.id === id)?.parent ?? tree.parts.find((p) => p.id === id)?.parent
  for (let p = tree.parts.find((x) => x.id === parent); p; p = tree.parts.find((x) => x.id === parent)) {
    out.unshift(p.title)
    parent = p.parent
  }
  return out
}
