// What makes the planner feel like one long collaboration: the conversation
// survives sessions (a running summary, search over every turn), it can make
// chapters and scenes and bring in the author's pasted prose, and it can use
// the web, with its sources kept.

import { cpSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatEntry } from '@shared/types'
import { costUsd } from '@shared/pricing'

const userData = mkdtempSync(path.join(os.tmpdir(), 'ck-userdata-'))
vi.mock('electron', () => ({ app: { getPath: () => userData }, safeStorage: {} }))
process.env.CYBERKITTY_FAKE_WRITER = '1'

const { Book } = await import('../src/main/project')
const { state } = await import('../src/main/state')
const { resetLog } = await import('../src/main/eventlog')
const { resetSnapshots } = await import('../src/main/snapshot')
const { chatStore } = await import('../src/main/stores')
const { chatText, foldChat, healChat, searchChat, FOLD_AT, readSummary } = await import('../src/main/chatmemory')
const { runTool } = await import('../src/main/planner')
const { webSources, webTools, webUse } = await import('../src/main/gateway')

const CH = 'manuscript/01-the-harbor'
const signal = new AbortController().signal

function openSample(): InstanceType<typeof Book> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ck-cowriter-'))
  cpSync(path.resolve('resources/sample-book'), dir, { recursive: true })
  state.book = new Book(dir)
  resetSnapshots()
  resetLog()
  return state.book
}

function entry(i: number, text: string, role: ChatEntry['role'] = i % 2 ? 'claude' : 'author'): ChatEntry {
  return { id: `c${i}`, role, text, at: new Date(Date.UTC(2026, 10, 1 + Math.floor(i / 100), 10, i % 60)).toISOString() }
}

describe('the conversation across sessions', () => {
  beforeEach(() => {
    openSample()
  })

  it('gives a long conversation as a running summary plus the newer turns, and folds old turns in', async () => {
    const long = 'x'.repeat(2000)
    const turns = Array.from({ length: 120 }, (_, i) => entry(i, i === 3 ? `We agreed the lighthouse keeper is Mara's aunt. ${long}` : `${i} ${long}`))
    await chatStore.update(() => turns)
    // Before any folding: the oldest are left out with a pointer to search, the newest kept.
    const before = await chatText()
    expect(before).toContain('search_chat finds them')
    expect(before).toContain('Planner: 119 ')
    expect(before.length).toBeLessThan(FOLD_AT + 5000)
    await foldChat()
    const summary = await readSummary()
    expect(summary?.count).toBeGreaterThan(0)
    const after = await chatText()
    expect(after).toContain(`<earlier_summary entries="${summary!.count}"`)
    expect(after).not.toContain('search_chat finds them')
    expect(after).toContain('--- 2026-11-02 ---')
    // Nothing is lost: search finds the folded turn word for word.
    const hits = await searchChat('lighthouse aunt')
    expect(hits).toContain("lighthouse keeper is Mara's aunt")
  })

  it('closes off a reply the app quit in the middle of', async () => {
    await chatStore.update(() => [entry(0, 'What next?'), { ...entry(1, 'Maybe she'), streaming: true }, { ...entry(2, ''), role: 'claude', streaming: true }])
    await healChat()
    const all = await chatStore.read()
    expect(all.some((e) => e.streaming)).toBe(false)
    expect(all[1].text).toBe('Maybe she …')
    expect(all[2].error).toBe(true)
  })
})

describe('the planner makes chapters and scenes', () => {
  beforeEach(() => {
    openSample()
  })

  it('makes a chapter with its intent shaded unreviewed, in a part or after an item', async () => {
    const b = state.book!
    const part = await b.createPart('Part Two')
    const out = await runTool('create_chapter', { title: 'The Storm', intent: 'The weather turns, and so does Mara.', part_id: part }, 'c1', signal)
    expect(out.text).toContain(`${part}/01-the-storm`)
    const doc = await b.readDoc({ kind: 'chapter', chapterId: `${part}/01-the-storm` })
    expect(doc.text).toBe('# The Storm\n\nThe weather turns, and so does Mara.\n')
    expect(doc.marks.map((m) => [m.kind, m.anchor.quote])).toEqual([['unreviewed', 'The weather turns, and so does Mara.']])
    await runTool('create_chapter', { title: 'Interlude', after_id: CH }, 'c1', signal)
    expect((await b.tree()).order).toEqual([CH, 'manuscript/01n-interlude', part])
  })

  it('brings in prose the author pasted, word for word and unshaded, and refuses anything else', async () => {
    const b = state.book!
    const pasted = 'Here is my opening, bring it in:\n\nThe ferry was late, as it always was in March.\n\n“You look like your mother,” the purser said.\n\nShe did not answer him.'
    await chatStore.update(() => [entry(0, pasted)])
    const out = await runTool(
      'create_scene',
      { chapter_id: CH, title: 'The crossing', notes: '- Mara on deck', prose_from_chat: { starts_with: 'The ferry was late', ends_with: 'did not answer him.' } },
      'c1',
      signal
    )
    expect(out.activity).toBe('brought in your prose as a new scene: The crossing')
    const scene = (await b.scenes()).find((s) => s.title === 'The crossing')!
    const prose = await b.readDoc({ kind: 'scene', sceneId: scene.id, file: 'prose' })
    expect(prose.text).toBe('# The crossing\n\nThe ferry was late, as it always was in March.\n\n“You look like your mother,” the purser said.\n\nShe did not answer him.\n')
    expect(prose.marks).toEqual([])
    const notes = await b.readDoc({ kind: 'scene', sceneId: scene.id, file: 'notes' })
    expect(notes.marks.map((m) => m.kind)).toEqual(['unreviewed'])
    // Straight quotes for curly ones still find it; words the author never wrote do not.
    await expect(runTool('create_scene', { chapter_id: CH, title: 'x', prose_from_chat: { starts_with: '"You look like', ends_with: 'did not answer him.' } }, 'c1', signal)).resolves.toBeTruthy()
    await expect(runTool('create_scene', { chapter_id: CH, title: 'y', prose_from_chat: { starts_with: 'The ferry was early', ends_with: 'him.' } }, 'c1', signal)).rejects.toThrow('word for word')
    await chatStore.update((e) => [...e, entry(2, 'She ran. She ran. Then she stopped.')])
    await expect(runTool('create_scene', { chapter_id: CH, title: 'z', prose_from_chat: { starts_with: 'She ran.', ends_with: 'stopped.' } }, 'c1', signal)).rejects.toThrow('more than once')
  })

  it('searches the conversation', async () => {
    await chatStore.update(() => [entry(0, 'The cat should be called Biscuit.'), entry(1, 'Biscuit it is.')])
    const out = await runTool('search_chat', { query: 'biscuit' }, 'c1', signal)
    expect(out.text).toContain('2 matches')
  })
})

describe('the web', () => {
  it('picks the web tools a model has, and keeps the pages a reply drew on', () => {
    expect(webTools('claude-opus-5-5').map((t) => t.type)).toEqual(['web_search_20260209', 'web_fetch_20260209'])
    expect(webTools('claude-haiku-5-5').map((t) => t.type)).toEqual(['web_search_20250305', 'web_fetch_20250910'])
    const content = [
      { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'ferry timetables 1920s' } },
      { type: 'text', text: 'Ferries ran twice a day.', citations: [{ type: 'web_search_result_location', url: 'https://a.example/t', title: 'Timetables', cited_text: '', encrypted_index: '' }] },
      { type: 'server_tool_use', id: 's2', name: 'web_fetch', input: { url: 'https://b.example/p' } },
      { type: 'web_fetch_tool_result', tool_use_id: 's2', content: { type: 'web_fetch_result', url: 'https://b.example/p', retrieved_at: null, content: { type: 'document', title: 'A page', source: { type: 'text', media_type: 'text/plain', data: '' } } } },
      { type: 'text', text: 'Again.', citations: [{ type: 'web_search_result_location', url: 'https://a.example/t', title: 'Timetables', cited_text: '', encrypted_index: '' }] }
    ] as never[]
    expect(content.map((b) => webUse(b))).toEqual([{ kind: 'search', query: 'ferry timetables 1920s' }, null, { kind: 'fetch', url: 'https://b.example/p' }, null, null])
    expect(webSources(content)).toEqual([
      { url: 'https://a.example/t', title: 'Timetables' },
      { url: 'https://b.example/p', title: 'A page' }
    ])
  })

  it('counts each web search in the spend', () => {
    const base = costUsd('claude-opus-5-5', { input_tokens: 1000, output_tokens: 100 })
    expect(costUsd('claude-opus-5-5', { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 3 } }) - base).toBeCloseTo(0.03)
  })
})
