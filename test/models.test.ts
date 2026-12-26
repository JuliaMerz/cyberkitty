// Moving to a newer model: saved settings follow the defaults once, every
// offered model has a price, and the replies the 5.6 models can end with.

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/defaults'
import { MODEL_CHOICES } from '@shared/pricing'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData }, safeStorage: {} }))

const file = (): string => path.join(userData, 'settings.json')

beforeEach(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), 'ck-models-'))
  vi.resetModules()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('saved settings and new models', () => {
  const old = {
    planner: { model: 'claude-opus-5-5', effort: 'high' },
    writer: { model: 'claude-fable-5-2', effort: 'medium' },
    writerQuick: { model: 'claude-sonnet-5-5', effort: 'low' },
    quick: { model: 'claude-haiku-5-5', effort: 'low' },
    background: { model: 'claude-opus-5-5', effort: 'high' }
  }

  it('moves replaced defaults up, and leaves other models, efforts and settings alone', async () => {
    writeFileSync(file(), JSON.stringify({ lanes: old, dailyCapUsd: 12 }))
    const s = await (await import('../src/main/settings')).loadSettings()
    expect(s.lanes).toEqual({
      planner: { model: 'claude-opus-5-6', effort: 'high' },
      writer: { model: 'claude-fable-5-2', effort: 'medium' },
      writerQuick: { model: 'claude-sonnet-5-6', effort: 'low' },
      quick: { model: 'claude-haiku-5-5', effort: 'low' },
      background: { model: 'claude-opus-5-6', effort: 'high' }
    })
    expect(s.dailyCapUsd).toBe(12)
  })

  it('keeps an older model the author picks afterwards', async () => {
    writeFileSync(file(), JSON.stringify({ lanes: old }))
    const first = await import('../src/main/settings')
    const s = await first.loadSettings()
    await first.saveSettings({ lanes: { ...s.lanes, planner: { model: 'claude-opus-5-5', effort: 'high' } } })
    expect(JSON.parse(readFileSync(file(), 'utf8')).modelGeneration).toBe(1)
    vi.resetModules()
    const again = await (await import('../src/main/settings')).loadSettings()
    expect(again.lanes.planner.model).toBe('claude-opus-5-5')
    expect(again.lanes.background.model).toBe('claude-opus-5-6')
    expect(again).not.toHaveProperty('modelGeneration')
  })

  it('offers every default, with a price', () => {
    for (const lane of Object.values(DEFAULT_SETTINGS.lanes)) expect(MODEL_CHOICES).toContain(lane.model)
  })
})

describe('a structured reply that never matched its schema', () => {
  function reply(stop: string, text: string): Response {
    const events = [
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' }
    ]
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }

  async function ask(...replies: Response[]): Promise<{ result: Promise<unknown>; bodies: Array<Record<string, unknown>> }> {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body))
      return replies.shift()!
    })
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    const { structured } = await import('../src/main/gateway')
    return { result: structured({ lane: DEFAULT_SETTINGS.lanes.planner, system: [], user: 'x', schema: { type: 'object' }, fakeKey: 'x' }), bodies }
  }

  it('is thrown away, even when it parses, and asked for once more', async () => {
    const { result, bodies } = await ask(reply('schema_enforcement_failed', '{"a": 1}'), reply('end_turn', '{"a": 2}'))
    expect(await result).toEqual({ a: 2 })
    expect(bodies).toHaveLength(2)
    expect(bodies[0].model).toBe('claude-opus-5-6')
  })

  it('fails in plain words the second time', async () => {
    const { result, bodies } = await ask(reply('schema_enforcement_failed', '{"a": 1}'), reply('schema_enforcement_failed', '{"a": 1}'))
    await expect(result).rejects.toThrow('could not be read')
    expect(bodies).toHaveLength(2)
  })
})

describe('the planner’s conversation', () => {
  it('starts over when a web search was left unfinished beside its own tools', async () => {
    const { waitingOnServer } = await import('../src/main/planner')
    const search = { type: 'server_tool_use' as const, id: 'srv_1', name: 'web_search' as const, input: {} }
    const found = { type: 'web_search_tool_result' as const, tool_use_id: 'srv_1', content: [] }
    expect(waitingOnServer({ messages: [{ role: 'assistant', content: [search] }, { role: 'user', content: 'hi' }] })).toBe(true)
    expect(waitingOnServer({ messages: [{ role: 'assistant', content: [search, found] }] })).toBe(false)
    expect(waitingOnServer({ messages: [] })).toBe(false)
  })

  it('drops thinking, and only thinking, when its tools change', async () => {
    const { dropThinking } = await import('../src/main/planner')
    const text = { type: 'text' as const, text: 'Yes.' }
    const s = { messages: [{ role: 'user' as const, content: 'hi' }, { role: 'assistant' as const, content: [{ type: 'thinking' as const, thinking: '', signature: 's' }, text] }] }
    dropThinking(s)
    expect(s.messages[1].content).toEqual([text])
  })
})
