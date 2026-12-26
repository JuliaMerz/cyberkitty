// Claude arranges a folder into a book (spec: "Arranging a folder into a
// book"). Three ways in: a folder that is not a book yet (repair), the open
// book (tidy), and manuscript files, Markdown, text or Word, that become a
// new book (import).
//
// Everything happens on copies first. The folder is copied to a staging
// folder (`before`), Word and text files are converted to Markdown there,
// Claude looks at it with one tool to read lines and proposes a plan of
// moves, cuts and missing CyberKitty pages. The plan runs on another copy
// (`after`), which must keep every line with words in it and every other
// file byte for byte; if it does not, Claude is told why and tries again.
// The author sees the book as it will be and either answers in words (Claude
// revises) or presses Do it. Only then is the real folder touched: what was
// there moves to .cyberkitty/before-arranging/<time>/, the arranged copy
// takes its place, and Put it back reverses exactly that.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import mammoth from 'mammoth'
import type { BetaContentBlock, BetaMessageParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import type { BookTree } from '@shared/types'
import { jobSystem } from '@shared/briefing'
import {
  checkPath,
  contentLines,
  cutText,
  isClutter,
  landmarks,
  missingLines,
  plainPlan,
  stepWords,
  wordCount,
  WRITABLE_PAGES,
  type ArrangePlan,
  type ArrangePreview,
  type ArrangeState,
  type ArrangeStep,
  type SurveyFile
} from '@shared/arrange'
import { Book, META } from './project'
import { RefusedError, agentTurn, describeError, isFake } from './gateway'
import { loadSettings } from './settings'
import { flushUi, send, state } from './state'
import { logEvent } from './eventlog'

/** What index.ts lends this module, so it need not import index.ts. */
export const arrangeHooks: {
  open: (dir: string) => Promise<BookTree | null>
  close: () => Promise<void>
} = {
  open: async () => null,
  close: async () => undefined
}

interface Session {
  state: ArrangeState
  /** The folder being arranged (repair, tidy) or the new book's folder (import). */
  root: string
  stage: string
  before: string
  after: string
  texts: Map<string, string>
  survey: SurveyFile[]
  plan?: ArrangePlan
  messages: BetaMessageParam[]
  /** The propose call the author is answering. */
  pending?: string
  abort: AbortController
  /** Files the agent was told it cannot read (.doc, .rtf, …). */
  unreadable: string[]
}

let session: Session | null = null

function show(): void {
  send('arrange-state', session ? session.state : null)
}

function note(line: string): void {
  if (!session) return
  session.state.activity.push(line)
  show()
}

const abs = (base: string, rel: string): string => path.join(base, ...rel.split('/'))

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

/** Every file under a folder, relative with forward slashes, clutter and CyberKitty's own left out. */
async function walk(dir: string, rel = ''): Promise<string[]> {
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  try {
    entries = await fs.readdir(rel ? abs(dir, rel) : dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (isClutter(e.name)) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...(await walk(dir, r)))
    else if (e.isFile()) out.push(r)
  }
  return out
}

async function copyFile(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true })
  await fs.writeFile(to, await fs.readFile(from))
}

async function copyTree(from: string, to: string): Promise<void> {
  for (const f of await walk(from)) await copyFile(abs(from, f), abs(to, f))
}

/** Remove folders left empty by moves and cuts, outside the Notes section. */
async function prune(dir: string, rel = ''): Promise<boolean> {
  const here = rel ? abs(dir, rel) : dir
  const entries = await fs.readdir(here, { withFileTypes: true })
  let empty = true
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory() && !(await prune(dir, r))) empty = false
    else if (!e.isDirectory()) empty = false
  }
  if (empty && rel && rel !== 'manuscript' && !rel.startsWith('notes')) {
    await fs.rm(here, { recursive: true, force: true })
    return true
  }
  return empty && Boolean(rel)
}

function decode(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
}

/** A Word document as Markdown: headings, paragraphs, lists, bold and italics. Nothing else of Word's survives. */
export async function docxToMarkdown(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const input = { buffer: typeof Buffer !== 'undefined' ? Buffer.from(bytes) : buf, arrayBuffer: buf } as unknown as { buffer: Buffer }
  const { value: html } = await mammoth.convertToHtml(input)
  const inline = (s: string): string =>
    decode(
      s
        .replace(/<br\s*\/?>/g, '\n')
        .replace(/<(strong|b)>([\s\S]*?)<\/\1>/g, '**$2**')
        .replace(/<(em|i)>([\s\S]*?)<\/\1>/g, '*$2*')
        .replace(/<[^>]+>/g, '')
    )
      .replace(/\*\*\s*\*\*/g, '')
      .replace(/(?<!\*)\*\s*\*(?!\*)/g, '')
      .trim()
  const blocks: string[] = []
  for (const m of html.matchAll(/<(h[1-6]|p|li)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
    const text = inline(m[2])
    if (!text) continue
    if (m[1].startsWith('h')) blocks.push(`${'#'.repeat(Number(m[1][1]))} ${text.replace(/\n/g, ' ')}`)
    else if (m[1] === 'li') blocks.push(`- ${text}`)
    else blocks.push(text)
  }
  return blocks.join('\n\n') + '\n'
}

const TEXT_EXT = /\.(md|markdown|txt|text)$/i
const UNREADABLE = /\.(doc|rtf|odt|pages|scriv|epub|pdf)$/i

/** Turn Word and text files in the staging copy into Markdown beside where they were. */
async function convert(s: Session): Promise<Map<string, string>> {
  const from = new Map<string, string>()
  for (const f of await walk(s.before)) {
    const isDocx = /\.docx$/i.test(f)
    if (!isDocx && (!TEXT_EXT.test(f) || /\.md$/i.test(f))) {
      if (UNREADABLE.test(f)) s.unreadable.push(f)
      continue
    }
    const stem = f.replace(/\.[^./]+$/, '')
    let to = `${stem}.md`
    for (let i = 2; await exists(abs(s.before, to)); i++) to = `${stem} (${i}).md`
    const text = isDocx ? await docxToMarkdown(new Uint8Array(await fs.readFile(abs(s.before, f)))) : String(await fs.readFile(abs(s.before, f), 'utf8'))
    await fs.writeFile(abs(s.before, to), text.replace(/\r\n?/g, '\n'))
    await fs.rm(abs(s.before, f))
    from.set(to, f)
    note(`Converted ${f} to Markdown`)
  }
  return from
}

async function survey(s: Session, convertedFrom: Map<string, string>): Promise<void> {
  s.texts.clear()
  s.survey = []
  for (const f of await walk(s.before)) {
    const st = await fs.stat(abs(s.before, f))
    if (!/\.md$/i.test(f)) {
      s.survey.push({ path: f, bytes: st.size })
      continue
    }
    const text = String(await fs.readFile(abs(s.before, f), 'utf8')).replace(/\r\n?/g, '\n')
    s.texts.set(f, text)
    s.survey.push({
      path: f,
      bytes: st.size,
      lines: text.split('\n').length,
      words: wordCount(text),
      landmarks: landmarks(text),
      start: contentLines(text).slice(0, 2).join(' / ').slice(0, 240),
      ...(convertedFrom.has(f) ? { convertedFrom: convertedFrom.get(f) } : {})
    })
  }
}

function surveyText(s: Session): string {
  const lines: string[] = []
  for (const f of s.survey) {
    if (f.lines === undefined) {
      lines.push(`- ${f.path} (${f.bytes} bytes${s.unreadable.includes(f.path) ? ', a format CyberKitty cannot read' : ''})`)
      continue
    }
    lines.push(`- ${f.path}: ${f.lines} lines, ${f.words} words${f.convertedFrom ? ` (converted from ${f.convertedFrom})` : ''}`)
    if (f.start) lines.push(`    starts: ${f.start}`)
    const marks = f.landmarks ?? []
    if (marks.length) lines.push(`    landmarks (line: text): ${marks.map((m) => `${m.line}: ${m.text}`).join(' | ')}${marks.length >= 400 ? ' | … (more; read the file to find them)' : ''}`)
  }
  return lines.join('\n')
}

const INSTRUCTIONS = `<task name="arrange">
You are arranging a folder of the author's files into a CyberKitty book: the folder layout in the guide above (manuscript/ with chapter folders of scene files, parts as folders of chapters, notes/ for scratch notes, the book pages at the top).

How this works, mechanically:
- You see a list of every file in a copy of the folder. Markdown files show their line and word counts, their first words, and their landmarks: headings, chapter lines, numerals on their own, and scene breaks, each with its line number. Word (.docx) and text files have already been converted to Markdown in place; the list says so. read_file shows any lines of a Markdown file, numbered, when the landmarks are not enough to tell what something is.
- You answer with propose_arrangement: a title, a few sentences to the author, and steps. The steps run in order on another copy:
  - move: a file or a whole folder to a new path. Folders it needs are made.
  - split: cut one Markdown file into pieces at line numbers. Each piece runs from its start_line to the line before the next piece's. The first piece starts at line 1 (or the lines before it are blank). A piece with "to": null is dropped, which is allowed only for blank lines and scene-break lines such as "* * *": in CyberKitty a scene break is the edge between two scene files. The file itself is gone afterwards; its lines live in the pieces. A chapter heading line can be a piece of its own going to that chapter's chapter.md, where CyberKitty reads a chapter's title from its first heading; "as_heading": true makes a piece's first line a Markdown heading if it is not one ("Chapter One" becomes "# Chapter One"), which is the only change to a line a plan can make.
  - write: add one of CyberKitty's own small pages that is missing (book.md, part.md, chapter.md, summary.md, theme.md, tropes.md, characters.md, outline.md), usually just "# Title". Never one that exists.
  No step can change or delete words: every line with words in it must still be somewhere afterwards, and every other file must still exist byte for byte. Nothing is ever overwritten. Files you do not mention stay where they are, and CyberKitty ignores files it cannot read.
- After the steps, CyberKitty adds any book pages still missing (style.md, bible.md, notebook.md and the direction pages) and checks the result. If a check fails, propose_arrangement comes back with the reason and you propose again.
- When it passes, the author sees your summary, the steps in words, and the book as it will look: parts, chapters, scenes with word counts, notes. They either press Do it, or answer you in words, which come back as the result of your propose_arrangement call; then you propose again. Only Do it touches their real folder. The old files are kept in .cyberkitty/before-arranging/, and Put it back restores them exactly.

What usually helps the author: chapter folders numbered in reading order (01-slug), scene files numbered within them, titles from the author's own headings, the author's planning or research going into notes/ rather than the manuscript, and leaving alone what already fits. A folder that holds a book one or two levels down (a zip often adds a folder) is lifted up with moves. File names are lower-case slugs for chapters and scenes; notes folders keep the author's words.
</task>`

const MODE_WORDS: Record<ArrangeState['mode'], string> = {
  repair: 'The author opened this folder as a book, and CyberKitty does not recognise it as one. Arrange it so it reads as their book.',
  tidy: 'This is the author’s open book. They asked you to look over how its files are arranged and tidy what does not fit, keeping what already does.',
  import: 'The author is importing these files as a new book. They are all the folder holds so far.'
}

const TOOLS: BetaToolUnion[] = [
  {
    name: 'read_file',
    description: 'Read lines of a Markdown file in the folder, numbered from 1. At most 400 lines per call.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, from_line: { type: 'integer' }, to_line: { type: 'integer' } },
      required: ['path']
    }
  },
  {
    name: 'propose_arrangement',
    description: 'Propose how to arrange the folder. CyberKitty checks it on a copy and shows it to the author, or tells you why it does not work.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The book’s title.' },
        summary: { type: 'string', description: 'To the author, in a few plain sentences: what you found and what you will do.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['move', 'split', 'write'] },
              from: { type: 'string' },
              to: { type: 'string' },
              path: { type: 'string' },
              text: { type: 'string' },
              pieces: {
                type: 'array',
                items: { type: 'object', properties: { to: { type: ['string', 'null'] }, start_line: { type: 'integer' }, as_heading: { type: 'boolean' } }, required: ['to', 'start_line'] }
              }
            },
            required: ['op']
          }
        }
      },
      required: ['title', 'summary', 'steps']
    }
  }
]

/** Run the steps on the `after` copy. Throws with a reason Claude can act on. */
async function runSteps(dir: string, steps: ArrangeStep[]): Promise<void> {
  const fail = (i: number, why: string): never => {
    throw new Error(`Step ${i + 1}: ${why}`)
  }
  for (const [i, s] of steps.entries()) {
    if (s.op === 'move') {
      for (const p of [s.from, s.to]) {
        const bad = checkPath(p)
        if (bad) fail(i, bad)
      }
      if (!(await exists(abs(dir, s.from)))) fail(i, `${s.from} does not exist at this point`)
      if (await exists(abs(dir, s.to))) fail(i, `${s.to} already exists; nothing is ever overwritten`)
      if (s.to.startsWith(s.from + '/')) fail(i, 'a folder cannot move inside itself')
      await fs.mkdir(path.dirname(abs(dir, s.to)), { recursive: true })
      await fs.rename(abs(dir, s.from), abs(dir, s.to))
    } else if (s.op === 'split') {
      const bad = checkPath(s.from)
      if (bad) fail(i, bad)
      if (!/\.md$/i.test(s.from) || !(await exists(abs(dir, s.from)))) fail(i, `${s.from} is not a Markdown file here`)
      const cut = cutText(String(await fs.readFile(abs(dir, s.from), 'utf8')), s.pieces ?? [])
      if (!cut.ok) fail(i, cut.error)
      else {
        const seen = new Set<string>()
        for (const p of cut.parts) {
          const to = p.to!
          const why = checkPath(to)
          if (why) fail(i, why)
          if (!/\.md$/.test(to)) fail(i, `${to} must end in .md`)
          if (seen.has(to)) fail(i, `two pieces go to ${to}`)
          seen.add(to)
          if (to !== s.from && (await exists(abs(dir, to)))) fail(i, `${to} already exists; nothing is ever overwritten`)
        }
        await fs.rm(abs(dir, s.from))
        for (const p of cut.parts) {
          await fs.mkdir(path.dirname(abs(dir, p.to!)), { recursive: true })
          await fs.writeFile(abs(dir, p.to!), p.text)
        }
      }
    } else if (s.op === 'write') {
      const bad = checkPath(s.path)
      if (bad) fail(i, bad)
      if (!WRITABLE_PAGES.has(s.path.split('/').pop()!)) fail(i, `only CyberKitty's own pages can be written (${[...WRITABLE_PAGES].join(', ')})`)
      if (await exists(abs(dir, s.path))) fail(i, `${s.path} already exists`)
      if ((s.text ?? '').length > 2000) fail(i, 'a written page is a title and a line or two, not text of the book')
      await fs.mkdir(path.dirname(abs(dir, s.path)), { recursive: true })
      await fs.writeFile(abs(dir, s.path), (s.text ?? '').replace(/\s*$/, '\n'))
    } else fail(i, `unknown op ${(s as { op: string }).op}`)
  }
}

/** A cheap fingerprint of a file's bytes. */
function fingerprint(b: Uint8Array): string {
  let h = 0x811c9dc5
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193) >>> 0
  return `${b.length}:${h.toString(16)}`
}

async function fingerprints(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const f of await walk(dir)) if (!/\.md$/i.test(f)) out.push(fingerprint(new Uint8Array(await fs.readFile(abs(dir, f)))))
  return out
}

async function preview(dir: string): Promise<ArrangePreview> {
  const b = new Book(dir)
  const tree = await b.tree()
  const parts: ArrangePreview['parts'] = []
  for (const c of tree.chapters) {
    const partTitle = tree.parts.find((p) => p.id === c.parent)?.title ?? ''
    let part = parts[parts.length - 1]
    if (!part || part.title !== partTitle) parts.push((part = { title: partTitle, chapters: [] }))
    part.chapters.push({ title: c.title, scenes: c.scenes.map((s) => ({ title: s.title, words: s.words })), notes: c.notes.length })
  }
  const files = await walk(dir)
  const read = (f: string): boolean =>
    /\.md$/i.test(f) && (f.startsWith('manuscript/') || f.startsWith('notes/') || f.startsWith('style/') || f.startsWith('bible/') || !f.includes('/'))
  return {
    title: tree.title,
    words: tree.chapters.reduce((n, c) => n + c.scenes.reduce((m, s) => m + s.words, 0), 0),
    parts,
    notes: tree.notes.map((n) => n.id.replace(/^notes\//, '')),
    pages: files.filter((f) => !f.includes('/')),
    other: files.filter((f) => !read(f)).slice(0, 30)
  }
}

/** Try a plan on a fresh copy. Throws with a reason Claude can act on. */
async function dryRun(s: Session, plan: ArrangePlan): Promise<ArrangePreview> {
  if (!Array.isArray(plan.steps)) throw new Error('steps must be a list')
  await fs.rm(s.after, { recursive: true, force: true })
  await copyTree(s.before, s.after)
  await runSteps(s.after, plan.steps)
  await prune(s.after)
  await Book.create(s.after, (plan.title || path.basename(s.root)).trim())
  const afterTexts: string[] = []
  for (const f of await walk(s.after)) if (/\.md$/i.test(f)) afterTexts.push(String(await fs.readFile(abs(s.after, f), 'utf8')))
  const lost = missingLines([...s.texts.values()], afterTexts)
  if (lost.length) throw new Error(`These lines would be lost: ${lost.map((l) => `“${l.slice(0, 80)}”`).join(', ')}. Every line with words must end up in some file.`)
  const have = await fingerprints(s.after)
  for (const fp of await fingerprints(s.before)) {
    const i = have.indexOf(fp)
    if (i < 0) throw new Error('A file that is not Markdown went missing or changed; files can move, never vanish.')
    have.splice(i, 1)
  }
  const p = await preview(s.after)
  // Words in files that could be prose: not CyberKitty's pages, notes, samples, the bible or scene scratchpads.
  const maybeProse = s.survey
    .filter((f) => {
      const name = f.path.split('/').pop()!
      return !/\.notes?\.md$/.test(name) && !/^(notes|style|bible)\//.test(f.path) && !(['style.md', 'bible.md', 'notebook.md'].includes(name) || WRITABLE_PAGES.has(name))
    })
    .reduce((n, f) => n + (f.words ?? 0), 0)
  if (maybeProse > 200 && p.words === 0)
    throw new Error('The book would have no scenes with prose in them, although the folder has prose. Chapters are folders in manuscript/ holding scene files (NN-slug.md).')
  return p
}

function input(block: BetaContentBlock): Record<string, unknown> {
  return (block.type === 'tool_use' ? block.input : {}) as Record<string, unknown>
}

async function readLines(s: Session, args: Record<string, unknown>): Promise<string> {
  const p = String(args.path ?? '')
  const text = s.texts.get(p)
  if (text === undefined) throw new Error(`${p} is not a Markdown file in the folder`)
  const lines = text.split('\n')
  const from = Math.max(1, Number(args.from_line) || 1)
  const to = Math.min(lines.length, Number(args.to_line) || from + 199, from + 399)
  note(`Read ${p}, lines ${from}–${to}`)
  return lines
    .slice(from - 1, to)
    .map((l, i) => `${from + i}: ${l}`)
    .join('\n')
}

function asPlan(args: Record<string, unknown>): ArrangePlan {
  return { title: String(args.title ?? ''), summary: String(args.summary ?? ''), steps: (args.steps ?? []) as ArrangeStep[] }
}

/** Show a plan that passed its dry run. */
function offer(s: Session, plan: ArrangePlan, p: ArrangePreview): void {
  s.plan = plan
  s.state.plan = { title: plan.title, summary: plan.summary, steps: plan.steps.map(stepWords) }
  s.state.preview = p
  s.state.phase = 'plan'
  s.state.talk.push({ who: 'claude', text: plan.summary })
  show()
}

/** Claude's turns until a plan passes its dry run. */
async function think(s: Session): Promise<void> {
  if (isFake()) {
    const plan = plainPlan(s.survey, s.texts, path.basename(s.root))
    note('Looked at every file')
    offer(s, plan, await dryRun(s, plan))
    return
  }
  const lane = (await loadSettings()).lanes.planner
  const system = jobSystem(INSTRUCTIONS)
  for (let turn = 0; turn < 24; turn++) {
    if (session !== s) return
    let said = ''
    const res = await agentTurn({ lane, system, tools: TOOLS, messages: s.messages, signal: s.abort.signal, onText: (d) => (said += d) })
    if (res.stopReason === 'refusal') throw new RefusedError()
    s.messages.push({ role: 'assistant', content: res.content })
    if (said.trim()) note(said.trim().split('\n')[0].slice(0, 200))
    const uses = res.content.filter((b) => b.type === 'tool_use')
    if (!uses.length) {
      s.messages.push({ role: 'user', content: 'Answer with propose_arrangement: it is how the author sees your plan.' })
      continue
    }
    const results: Array<{ type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }> = []
    let offered: { id: string; plan: ArrangePlan; p: ArrangePreview } | null = null
    for (const u of uses) {
      if (u.type !== 'tool_use') continue
      try {
        if (u.name === 'read_file') results.push({ type: 'tool_result', tool_use_id: u.id, content: await readLines(s, input(u)) })
        else if (u.name === 'propose_arrangement' && !offered) {
          const plan = asPlan(input(u))
          note('Trying the plan on a copy')
          offered = { id: u.id, plan, p: await dryRun(s, plan) }
        } else results.push({ type: 'tool_result', tool_use_id: u.id, content: 'One plan at a time.', is_error: true })
      } catch (err) {
        if (u.name === 'propose_arrangement') note(`The plan did not pass: ${err instanceof Error ? err.message : String(err)}`)
        results.push({ type: 'tool_result', tool_use_id: u.id, content: err instanceof Error ? err.message : String(err), is_error: true })
      }
    }
    if (offered) {
      // The author's answer becomes this call's result, with any others.
      s.pending = offered.id
      s.messages.push({ role: 'user', content: results })
      offer(s, offered.plan, offered.p)
      return
    }
    s.messages.push({ role: 'user', content: results })
  }
  throw new Error('Claude did not settle on a plan. Try again, or tell it more about the folder.')
}

async function run(s: Session, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (err) {
    if (session !== s) return
    s.state.phase = 'failed'
    s.state.error = describeError(err)
    show()
  }
}

async function begin(mode: ArrangeState['mode'], root: string, sourceWords: string, fill: (before: string) => Promise<void>): Promise<void> {
  await cancelArrange()
  const stage = path.join(app.getPath('temp'), `cyberkitty-arrange-${Date.now().toString(36)}`)
  const s: Session = {
    state: { mode, source: sourceWords, phase: 'looking', activity: [], talk: [] },
    root,
    stage,
    before: path.join(stage, 'before'),
    after: path.join(stage, 'after'),
    texts: new Map(),
    survey: [],
    messages: [],
    abort: new AbortController(),
    unreadable: []
  }
  session = s
  show()
  void run(s, async () => {
    await fs.mkdir(s.before, { recursive: true })
    await fill(s.before)
    const converted = await convert(s)
    await survey(s, converted)
    if (!s.survey.length) throw new Error('There is nothing in it to arrange.')
    note(`Found ${s.survey.length} file${s.survey.length === 1 ? '' : 's'}`)
    s.messages = [{ role: 'user', content: `${MODE_WORDS[mode]}\n\n<folder name="${path.basename(root)}">\n${surveyText(s)}\n</folder>` }]
    await think(s)
  })
}

/** A folder that is not a book yet. */
export function arrangeFolder(dir: string): Promise<void> {
  return begin('repair', dir, path.basename(dir), (before) => copyTree(dir, before))
}

/** The open book. */
export async function tidyBook(): Promise<void> {
  const b = state.book
  if (!b) return
  await flushUi()
  return begin('tidy', b.root, await b.title(), async (before) => {
    for (const f of await walk(b.root)) await copyFile(abs(b.root, f), abs(before, f))
  })
}

/** Manuscript files into a new book at `target`, which must be empty or new. */
export async function importFiles(files: string[], target: string): Promise<void> {
  const names = files.map((f) => path.basename(f))
  return begin('import', target, names.join(', '), async (before) => {
    if ((await walk(target)).length) throw new Error(`${target} already has files in it. Pick a new folder for the book.`)
    for (const f of files) {
      let name = path.basename(f)
      for (let i = 2; await exists(path.join(before, name)); i++) name = path.basename(f).replace(/(\.[^.]+)?$/, ` (${i})$1`)
      await copyFile(f, path.join(before, name))
    }
  })
}

export function getArrange(): ArrangeState | null {
  return session?.state ?? null
}

/** The author answered the plan in words. */
export async function reviseArrange(text: string): Promise<void> {
  const s = session
  if (!s || s.state.phase !== 'plan' || !text.trim()) return
  s.state.talk.push({ who: 'author', text: text.trim() })
  s.state.phase = 'looking'
  show()
  void run(s, async () => {
    const answer = `The author read the plan and the book as it would look, and answered: ${text.trim()}`
    const last = s.messages[s.messages.length - 1]
    if (isFake()) {
      // The fake writer has no ears; it shows the same plan again.
      await think(s)
      return
    }
    if (s.pending && last?.role === 'user' && Array.isArray(last.content)) {
      last.content.push({ type: 'tool_result', tool_use_id: s.pending, content: answer })
      s.pending = undefined
    } else s.messages.push({ role: 'user', content: answer })
    await think(s)
  })
}

/** Do it: the arranged copy takes the folder's place. */
export async function applyArrange(): Promise<void> {
  const s = session
  if (!s || s.state.phase !== 'plan' || !s.plan) return
  s.state.phase = 'applying'
  show()
  await run(s, async () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    if (s.state.mode === 'import') {
      await fs.mkdir(s.root, { recursive: true })
      if ((await walk(s.root)).length) throw new Error(`${s.root} has files in it now. Pick a new folder for the book.`)
      await copyTree(s.after, s.root)
    } else {
      if (state.book?.root === s.root) {
        await flushUi()
        await state.history?.snapshot('Before Claude arranged the book')
        await arrangeHooks.close()
      }
      // Everything that was there moves aside, as it was, then the arranged copy comes in.
      const backup = `${META}/before-arranging/${stamp}`
      await fs.mkdir(abs(s.root, backup), { recursive: true })
      for (const e of await fs.readdir(s.root, { withFileTypes: true })) {
        if (isClutter(e.name)) continue
        await fs.rename(path.join(s.root, e.name), abs(s.root, `${backup}/${e.name}`))
      }
      await copyTree(s.after, s.root)
      await carryMeta(s, backup)
      s.state.backup = backup
      s.state.canUndo = true
    }
    const tree = await arrangeHooks.open(s.root)
    if (tree) {
      send('book-opened', tree)
      logEvent('app', `Claude arranged the book's files, with the author's go-ahead. ${s.plan!.summary} Steps: ${s.state.plan!.steps.join('; ')}.`)
      void state.history?.snapshot('Claude arranged the book')
    }
    s.state.phase = 'done'
    show()
    void fs.rm(s.stage, { recursive: true, force: true }).catch(() => undefined)
  })
}

/**
 * A book lifted out of the folder it was wrapped in brings its CyberKitty data
 * along (review state, chat, history), so nothing but the files' place changes.
 */
async function carryMeta(s: Session, backup: string): Promise<void> {
  for (const st of s.plan?.steps ?? []) {
    if (st.op !== 'move' || !/(^|\/)(manuscript|book\.md)$/.test(st.from) || !['manuscript', 'book.md'].includes(st.to) || !st.from.includes('/')) continue
    const meta = abs(s.root, `${backup}/${path.posix.dirname(st.from)}/${META}`)
    if (!(await exists(meta))) continue
    await fs.cp(meta, path.join(s.root, META), { recursive: true, force: false, errorOnExist: false })
    return
  }
}

/** Put it back: the folder exactly as it was before Do it. */
export async function undoArrange(): Promise<void> {
  const s = session
  if (!s || s.state.phase !== 'done' || !s.state.backup) return
  await run(s, async () => {
    if (state.book?.root === s.root) {
      await flushUi()
      await arrangeHooks.close()
    }
    const backup = s.state.backup!
    const aside = `${backup}-arranged`
    await fs.mkdir(abs(s.root, aside), { recursive: true })
    for (const e of await fs.readdir(s.root, { withFileTypes: true })) {
      if (isClutter(e.name)) continue
      await fs.rename(path.join(s.root, e.name), abs(s.root, `${aside}/${e.name}`))
    }
    for (const e of await fs.readdir(abs(s.root, backup), { withFileTypes: true })) await fs.rename(abs(s.root, `${backup}/${e.name}`), path.join(s.root, e.name))
    await fs.rm(abs(s.root, backup), { recursive: true, force: true })
    s.state.canUndo = false
    s.state.phase = 'undone'
    if (await Book.isBook(s.root)) {
      const tree = await arrangeHooks.open(s.root)
      if (tree) send('book-opened', tree)
    }
    show()
  })
}

/** Stop and forget the arrangement. Nothing in the real folder has changed unless Do it was pressed. */
export async function cancelArrange(): Promise<void> {
  const s = session
  if (!s) return
  session = null
  s.abort.abort()
  show()
  await fs.rm(s.stage, { recursive: true, force: true }).catch(() => undefined)
}

/** Whether a folder has anything in it worth arranging. */
export async function hasFiles(dir: string): Promise<boolean> {
  return (await walk(dir)).length > 0
}
