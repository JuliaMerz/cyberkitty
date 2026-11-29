// Claude's notebook: notebook.md, Claude's own page. It writes there directly,
// its new lines are shaded until seen, the author's lines take its changes as
// suggestions, every role reads it, and the fold and a first fill write to it.

import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isNotebookFresh, NOTEBOOK_TEMPLATE, type ChatEntry } from '@shared/types'

const userData = mkdtempSync(path.join(os.tmpdir(), 'ck-userdata-'))
vi.mock('electron', () => ({ app: { getPath: () => userData }, safeStorage: {} }))
process.env.CYBERKITTY_FAKE_WRITER = '1'

const { Book } = await import('../src/main/project')
const { state } = await import('../src/main/state')
const { eventsSince, logChanges, resetLog } = await import('../src/main/eventlog')
const { bookContextFor, resetSnapshots } = await import('../src/main/snapshot')
const { chatStore } = await import('../src/main/stores')
const { editNotebook, ensureNotebook, NOTEBOOK_REF, readNotebookState } = await import('../src/main/notebook')
const { fillNotebook, foldChat, FOLD_AT } = await import('../src/main/chatmemory')
const { runTool } = await import('../src/main/planner')
const { manuscriptMarkdown, notesMarkdown } = await import('../src/main/export')
const { fileAlert } = await import('../src/main/alerts')

const signal = new AbortController().signal

async function openSample(): Promise<InstanceType<typeof Book>> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ck-notebook-'))
  cpSync(path.resolve('resources/sample-book'), dir, { recursive: true })
  state.book = new Book(dir)
  resetSnapshots()
  resetLog()
  await logChanges()
  return state.book
}

const file = (): string => readFileSync(path.join(state.book!.root, 'notebook.md'), 'utf8')
const logged = (): string[] => eventsSince(0).map((e) => e.text)

describe("Claude's notebook", () => {
  beforeEach(async () => {
    await openSample()
  })

  it('starts with four headings, in a new book and in one from before the notebook, without logging it as the author’s', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ck-new-'))
    await Book.create(dir, 'New')
    expect(readFileSync(path.join(dir, 'notebook.md'), 'utf8')).toBe(NOTEBOOK_TEMPLATE)
    expect(existsSync(path.join(state.book!.root, 'notebook.md'))).toBe(false)
    await ensureNotebook()
    expect(file()).toBe(NOTEBOOK_TEMPLATE)
    await logChanges()
    expect(logged().some((t) => t.includes('notebook'))).toBe(false)
  })

  it('takes Claude’s lines in directly, shaded until seen, and logs them in Claude’s words', async () => {
    const out = await editNotebook(
      [
        { op: 'add', heading: 'How we work', text: 'Julia wants drafts flagged in one line, not a summary.' },
        { op: 'add', heading: 'Decisions, and why', text: '2026-11-29: the ferry runs twice a day, so the late boat matters.' },
        { op: 'add', heading: 'Threads I am watching', text: 'Whether Tomas knew about the letter.' }
      ],
      { source: 'chat', chatId: 'c1' }
    )
    expect(out.changed).toBe(3)
    expect(out.activity).toContain('wrote in its notebook: added [“Julia wants drafts')
    expect(out.activity).toContain('](ck:page/notebook.md?q=')
    expect(file()).toBe(
      '# Claude’s notebook\n\n## How we work\n\n- Julia wants drafts flagged in one line, not a summary.\n\n## Decisions, and why\n\n- 2026-11-29: the ferry runs twice a day, so the late boat matters.\n\n## Open questions\n\n## What I am holding\n\n## Threads I am watching\n\n- Whether Tomas knew about the letter.\n'
    )
    const marks = (await state.book!.readDoc(NOTEBOOK_REF)).marks
    expect(marks.filter(isNotebookFresh).map((m) => m.anchor.quote)).toEqual([
      'Julia wants drafts flagged in one line, not a summary.',
      '2026-11-29: the ferry runs twice a day, so the late boat matters.',
      'Whether Tomas knew about the letter.'
    ])
    expect((await state.book!.tree()).notebookFresh).toBe(3)
    await logChanges()
    const log = logged()
    expect(log.filter((t) => t.includes('Claude wrote in its notebook'))).toHaveLength(1)
    expect(log.some((t) => t.includes('Changes in Claude’s notebook'))).toBe(false)
    // The same entry again is not added twice.
    expect((await editNotebook([{ op: 'add', heading: 'How we work', text: '- Julia wants drafts flagged in one line, not a summary.' }], { source: 'chat' })).changed).toBe(0)
  })

  it('rewrites and removes its own lines, and suggests instead on a line the author wrote or changed', async () => {
    await editNotebook(
      [
        { op: 'add', heading: 'Open questions', text: 'Is the brother alive?' },
        { op: 'add', heading: 'Open questions', text: 'Does the shed burn?' }
      ],
      { source: 'chat' }
    )
    await editNotebook([{ op: 'rewrite', line: 'Is the brother alive?', text: 'Is the brother alive, and does Mara know?' }], { source: 'chat' })
    expect(file()).toContain('- Is the brother alive, and does Mara know?\n- Does the shed burn?')
    // The author corrects one line and adds one of their own.
    writeFileSync(path.join(state.book!.root, 'notebook.md'), file().replace('Does the shed burn?', 'Does the shed burn? (I think yes.)').replace('## What I am holding', '- Keep the ending open.\n\n## What I am holding'))
    await logChanges()
    expect(logged().some((t) => t.includes('Changes in Claude’s notebook') && t.includes('I think yes'))).toBe(true)
    const out = await editNotebook(
      [
        { op: 'rewrite', line: 'Does the shed burn? (I think yes.)', text: 'Does the shed burn? Yes, in chapter 3.' },
        { op: 'remove', line: 'Keep the ending open.' },
        { op: 'remove', line: 'Is the brother alive, and does Mara know?' }
      ],
      { source: 'chat' }
    )
    expect(out.report[0]).toContain("That line is the author's")
    expect(file()).toContain('- Does the shed burn? (I think yes.)')
    expect(file()).toContain('- Keep the ending open.')
    expect(file()).not.toContain('brother')
    const suggested = (await state.book!.readDoc(NOTEBOOK_REF)).marks.filter((m) => m.kind === 'suggested')
    expect(suggested.map((m) => [m.anchor.quote, m.replacement])).toEqual([
      ['Does the shed burn? (I think yes.)', 'Does the shed burn? Yes, in chapter 3.'],
      ['- Keep the ending open.', '']
    ])
    // Every Claude reads it, with the author's lines named as theirs.
    const ctx = await bookContextFor('writer', { style: true, notes: true, history: true }, 0)
    expect(ctx.snapshot).toContain('<claude_notebook file="notebook.md">')
    expect(ctx.snapshot).toMatch(/<authors_lines>\n- Does the shed burn\? \(I think yes\.\)\n- Keep the ending open\.\n<\/authors_lines>/)
    const scan = await bookContextFor('scan', { style: false, notes: false, history: false }, 0)
    expect(scan.snapshot).toContain('<claude_notebook')
    // A missing line is said plainly.
    expect((await editNotebook([{ op: 'remove', line: 'Nothing like this' }], { source: 'chat' })).report[0]).toContain('No line of the notebook reads')
  })

  it('is the planner’s write_notebook tool, logged once', async () => {
    const out = await runTool('write_notebook', { edits: [{ op: 'add', heading: 'How we work', text: 'Short replies in the chat.' }] }, 'c1', signal)
    expect(out.text).toContain('Added under “How we work”')
    expect(out.text).toContain('Link: ck:page/notebook.md')
    expect(out.activity).toContain('wrote in its notebook')
    expect((out as { logged?: boolean }).logged).toBe(true)
  })

  it('is not canon: no alerts on it, in the planning export, not the manuscript', async () => {
    await editNotebook([{ op: 'add', heading: 'Decisions, and why', text: 'The harbour stays unnamed.' }], { source: 'chat' })
    const scene = (await state.book!.scenes())[0].id
    await state.book!.writeDoc({ kind: 'scene', sceneId: scene, file: 'prose' }, '# Arrival\n\nThe harbour at Kell was quiet.\n')
    const alert = await fileAlert({
      kind: 'continuity',
      title: 'x',
      explanation: 'y',
      sides: [
        { ref: NOTEBOOK_REF, quote: 'The harbour stays unnamed.' },
        { ref: { kind: 'scene', sceneId: scene, file: 'prose' }, quote: 'The harbour at Kell' }
      ]
    })
    expect(alert).toBeNull()
    expect(await notesMarkdown(state.book!)).toMatch(/## Claude’s notebook\n\n### How we work\n\n### Decisions, and why\n\n- The harbour stays unnamed\./)
    expect(await manuscriptMarkdown(state.book!)).not.toContain('unnamed')
  })
})

function entry(i: number, text: string, role: ChatEntry['role'] = i % 2 ? 'claude' : 'author'): ChatEntry {
  return { id: `c${i}`, role, text, at: new Date(Date.UTC(2026, 10, 1, 10, i % 60)).toISOString() }
}

describe('the notebook and the conversation', () => {
  beforeEach(async () => {
    await openSample()
  })

  it('keeps what matters from turns before they fold into the summary', async () => {
    const long = 'x'.repeat(2000)
    await chatStore.update(() => Array.from({ length: 120 }, (_, i) => entry(i, i === 0 ? `I prefer short replies. ${long}` : `${i} ${long}`)))
    expect(120 * 2000).toBeGreaterThan(FOLD_AT)
    await foldChat()
    expect(file()).toContain('## How we work\n\n- The author prefers short replies.')
    const chat = await chatStore.read()
    expect(chat.at(-1)?.role).toBe('activity')
    expect(chat.at(-1)?.text).toContain('kept from older turns')
  })

  it('fills the notebook once for a book whose conversation came first, and says so', async () => {
    await chatStore.update(() => [entry(0, 'Should the brother be alive?'), entry(1, 'Maybe.')])
    await ensureNotebook()
    await fillNotebook()
    expect(file()).toContain('## Open questions\n\n- From the chat so far: Should the brother be alive?')
    expect((await readNotebookState()).filled).toBe(true)
    const chat = await chatStore.read()
    expect(chat.at(-1)?.text).toMatch(/^started its notebook from your conversation so far, with 1 entry: \[Claude’s notebook\]\(ck:page\/notebook\.md\)/)
    await fillNotebook()
    expect((await chatStore.read()).length).toBe(chat.length)
  })
})
