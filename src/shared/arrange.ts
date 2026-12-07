// Arranging a folder into a book: the plan Claude proposes, the checks that
// keep every word, and a plain fallback plan for tests and the fake writer.
// Pure functions only; the file work is in src/main/arrange.ts.

/** One thing the plan does to the folder. Paths are relative to the folder, with forward slashes. */
export type ArrangeStep =
  | { op: 'move'; from: string; to: string }
  | { op: 'split'; from: string; pieces: SplitPiece[] }
  | { op: 'write'; path: string; text: string }

/** A piece of a cut file. as_heading makes its first line a Markdown heading (a title CyberKitty reads), if it is not one already. */
export interface SplitPiece {
  to: string | null
  start_line: number
  as_heading?: boolean
}

export interface ArrangePlan {
  /** The book's title, for book.md when it has none. */
  title: string
  /** What Claude found and what it will do, in a few sentences to the author. */
  summary: string
  steps: ArrangeStep[]
}

/** A Markdown file as the agent first sees it. */
export interface SurveyFile {
  path: string
  bytes: number
  /** Text files only. */
  lines?: number
  words?: number
  /** Headings, chapter lines and scene breaks, with their line numbers (from 1). */
  landmarks?: Array<{ line: number; text: string }>
  /** The first words, for a feel of what the file is. */
  start?: string
  /** It was converted from this file (a .docx or .txt). */
  convertedFrom?: string
}

/** Pages CyberKitty itself reads, that a plan may write when they are missing. */
export const WRITABLE_PAGES = new Set(['book.md', 'part.md', 'chapter.md', 'summary.md', 'theme.md', 'tropes.md', 'characters.md', 'outline.md'])

/** Files and folders that are never part of a book and never moved: system clutter and CyberKitty's own. */
export function isClutter(name: string): boolean {
  return name.startsWith('.') || name === '__MACOSX' || name === 'Thumbs.db' || name === 'desktop.ini' || name.startsWith('~$')
}

/** A relative path a plan may name: no climbing out, no hidden or empty parts. */
export function checkPath(p: string): string | null {
  if (typeof p !== 'string' || !p.trim()) return 'an empty path'
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.includes('\\')) return `“${p}” is not a path inside the folder (use forward slashes, relative to the folder)`
  const parts = p.split('/')
  if (parts.some((x) => !x || x === '.' || x === '..')) return `“${p}” has an empty, “.” or “..” part`
  if (parts.some((x) => x.startsWith('.'))) return `“${p}” names a hidden file or folder, which belongs to CyberKitty or the system`
  if (parts.some((x) => /[<>:"|?*]/.test(x))) return `“${p}” has a character Windows refuses in file names`
  return null
}

const BREAK = /^\s*(?:[*#~=_\-•·]\s*){3,}$|^\s*[§⁂❦]\s*$/
const CHAPTER = /^\s*(?:#{1,6}\s*)?(chapter|part|book|prologue|epilogue|interlude|act|kapitel|teil|prolog|epilog)\b.{0,80}$/i
const NUMERAL = /^\s*(?:#{1,6}\s*)?(?:[IVXLC]+|\d{1,3})\.?\s*$/

/** The lines worth knowing about to cut a manuscript: headings, chapter lines, numerals alone, scene breaks. */
export function landmarks(text: string, limit = 400): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const l = lines[i]
    if (/^#{1,6}\s/.test(l) || BREAK.test(l) || (l.length < 90 && (CHAPTER.test(l) || NUMERAL.test(l)))) out.push({ line: i + 1, text: l.slice(0, 120) })
  }
  return out
}

export function wordCount(text: string): number {
  return (text.match(/[\p{L}\p{N}’']+/gu) ?? []).length
}

/** Lines with something in them, trimmed, heading marks left off: what must survive an arrangement. */
export function contentLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim().replace(/^#{1,6}\s+/, ''))
    .filter((l) => /[\p{L}\p{N}]/u.test(l))
}

/**
 * Every line with words in it before must still be somewhere after, as often
 * as it was. Returns the lines that went missing (at most a few), or none.
 * Lines may be added (a title), never lost.
 */
export function missingLines(before: string[], after: string[]): string[] {
  const have = new Map<string, number>()
  for (const t of after) for (const l of contentLines(t)) have.set(l, (have.get(l) ?? 0) + 1)
  const missing: string[] = []
  for (const t of before)
    for (const l of contentLines(t)) {
      const n = have.get(l) ?? 0
      if (n > 0) have.set(l, n - 1)
      else if (missing.length < 5) missing.push(l)
    }
  return missing
}

/**
 * Cut a text at the pieces' first lines. Lines before the first piece must be
 * blank; a piece going nowhere (to: null) may only hold blank lines and scene
 * breaks. Returns the pieces' texts, or why the cut is not allowed.
 */
export function cutText(text: string, pieces: SplitPiece[]): { ok: true; parts: Array<{ to: string | null; text: string }> } | { ok: false; error: string } {
  const lines = text.split('\n')
  if (!pieces.length) return { ok: false, error: 'a split needs at least one piece' }
  for (let i = 0; i < pieces.length; i++) {
    const s = pieces[i].start_line
    if (!Number.isInteger(s) || s < 1 || s > lines.length) return { ok: false, error: `start_line ${s} is outside the file (it has ${lines.length} lines)` }
    if (i && s <= pieces[i - 1].start_line) return { ok: false, error: 'pieces must be in order, each starting after the one before' }
  }
  const lead = lines.slice(0, pieces[0].start_line - 1)
  if (lead.some((l) => /[\p{L}\p{N}]/u.test(l))) return { ok: false, error: `lines 1–${pieces[0].start_line - 1} have words in them but go to no piece; start the first piece at line 1` }
  const parts: Array<{ to: string | null; text: string }> = []
  for (let i = 0; i < pieces.length; i++) {
    const chunk = lines.slice(pieces[i].start_line - 1, i + 1 < pieces.length ? pieces[i + 1].start_line - 1 : lines.length)
    let body = chunk.join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '')
    if (pieces[i].as_heading && body && !/^#{1,6}\s/.test(body)) body = `# ${body.replace(/^\s+/, '')}`
    if (pieces[i].to === null) {
      if (chunk.some((l) => /[\p{L}\p{N}]/u.test(l) && !BREAK.test(l))) return { ok: false, error: `the piece from line ${pieces[i].start_line} has words in it, so it needs a file to go to (only blank lines and scene breaks can be left out)` }
      continue
    }
    parts.push({ to: pieces[i].to, text: body ? body + '\n' : '' })
  }
  return { ok: true, parts }
}

/** One step in words, for the author. */
export function stepWords(s: ArrangeStep): string {
  if (s.op === 'move') return `Move ${s.from} to ${s.to}`
  if (s.op === 'write') return `Add ${s.path}${s.text.trim() ? `: “${s.text.trim().split('\n')[0].replace(/^#+\s*/, '')}”` : ''}`
  const kept = s.pieces.filter((p) => p.to)
  const folders = new Set(kept.map((p) => p.to!.split('/').slice(0, -1).join('/')))
  const into = folders.size > 1 ? `${kept.length} files in ${folders.size} folders (${[...folders].slice(0, 3).map((f) => f.split('/').pop()).join(', ')}${folders.size > 3 ? ', …' : ''})` : `${kept.length} file${kept.length === 1 ? '' : 's'} in ${[...folders][0] || 'the top folder'}`
  return `Cut ${s.from} into ${into}`
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/^#+\s*/, '')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'untitled'
  )
}

const pad = (n: number): string => String(n).padStart(2, '0')

/**
 * A plain plan without Claude, for tests and the fake writer: lift a book out
 * of the one folder it is wrapped in; cut a single manuscript at its chapter
 * lines; give loose chapter files a folder each.
 */
export function plainPlan(files: SurveyFile[], texts: Map<string, string>, name: string): ArrangePlan {
  const steps: ArrangeStep[] = []
  const tops = new Set(files.map((f) => f.path.split('/')[0]))
  // A book one folder down: lift everything in that folder up.
  if (tops.size === 1 && files.every((f) => f.path.includes('/'))) {
    const top = [...tops][0]
    if (top !== 'manuscript' && files.some((f) => f.path.startsWith(`${top}/manuscript/`) || f.path === `${top}/book.md`)) {
      const inside = new Set(files.map((f) => f.path.split('/')[1]))
      for (const n of [...inside].sort()) steps.push({ op: 'move', from: `${top}/${n}`, to: n })
      return { title: top, summary: `The book was one folder down, inside “${top}”. I will lift it up so this folder is the book.`, steps }
    }
  }
  // Loose Markdown files: at the top, or straight inside manuscript/.
  const loose = files.filter((f) => f.lines !== undefined && (!f.path.includes('/') ? !WRITABLE_PAGES.has(f.path) && !['style.md', 'bible.md', 'notebook.md'].includes(f.path) : /^manuscript\/[^/]+\.md$/.test(f.path) && !f.path.endsWith('.note.md')))
  let n = 0
  for (const f of loose.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const text = texts.get(f.path) ?? ''
    const marks = (f.landmarks ?? []).filter((l) => CHAPTER.test(l.text) || /^#\s/.test(l.text))
    if (marks.length >= 2) {
      const pieces: SplitPiece[] = []
      const total = text.split('\n').length
      const firstMark = marks[0].line
      if (contentLines(text.split('\n').slice(0, firstMark - 1).join('\n')).length) {
        n++
        pieces.push({ to: `manuscript/${pad(n)}-opening/01-opening.md`, start_line: 1 })
      }
      for (const [j, m] of marks.entries()) {
        n++
        const dir = `manuscript/${pad(n)}-${slug(m.text)}`
        // The chapter line is the chapter's title; what follows is its first scene.
        pieces.push({ to: `${dir}/chapter.md`, start_line: m.line, as_heading: true })
        const next = j + 1 < marks.length ? marks[j + 1].line : total + 1
        if (m.line + 1 < next) pieces.push({ to: `${dir}/01-${slug(m.text)}.md`, start_line: m.line + 1 })
      }
      steps.push({ op: 'split', from: f.path, pieces })
    } else {
      n++
      const base = slug(f.path.split('/').pop()!.replace(/\.md$/, '').replace(/^\d+[-_ ]*/, ''))
      steps.push({ op: 'move', from: f.path, to: `manuscript/${pad(n)}-${base}/01-${base}.md` })
    }
  }
  return {
    title: name,
    summary: steps.length ? `I found ${loose.length} manuscript file${loose.length === 1 ? '' : 's'} and will give each chapter a folder of its own.` : 'This folder already reads as a book; I will only add the pages that are missing.',
    steps
  }
}

/** Where an arrangement stands, as the UI shows it. */
export interface ArrangeState {
  /** repair: a folder that is not a book yet; tidy: the open book; import: manuscript files into a new book. */
  mode: 'repair' | 'tidy' | 'import'
  /** What is being arranged, in words: a folder name or file names. */
  source: string
  phase: 'looking' | 'plan' | 'applying' | 'done' | 'failed' | 'undone'
  /** What Claude has done so far, one line each. */
  activity: string[]
  /** The author's words and Claude's answers. */
  talk: Array<{ who: 'author' | 'claude'; text: string }>
  plan?: { title: string; summary: string; steps: string[] }
  /** The book as it will be. */
  preview?: ArrangePreview
  error?: string
  /** Done, and the folder can be put back as it was. */
  canUndo?: boolean
  /** Where the old files are kept, relative to the book. */
  backup?: string
}

export interface ArrangePreview {
  title: string
  words: number
  parts: Array<{ title: string; chapters: Array<{ title: string; scenes: Array<{ title: string; words: number }>; notes: number }> }>
  notes: string[]
  pages: string[]
  /** Files left where they were that CyberKitty does not read. */
  other: string[]
}
