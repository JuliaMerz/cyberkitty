// A stand-in for Claude, for tests and demos without a key or network:
// CYBERKITTY_FAKE_WRITER=1. It is deliberately simple and deterministic.

import Anthropic from '@anthropic-ai/sdk'
import type { AgentTurnArgs, AgentTurnResult, StreamTextArgs, StreamTextResult } from './gateway'

async function trickle(text: string, onText: ((d: string) => void) | undefined, signal?: AbortSignal): Promise<void> {
  for (const chunk of text.match(/.{1,12}/gs) ?? []) {
    if (signal?.aborted) throw new Anthropic.APIUserAbortError()
    onText?.(chunk)
    // The pace can be slowed for tests that act while a draft streams.
    await new Promise((r) => setTimeout(r, Number(process.env.CYBERKITTY_FAKE_DELAY_MS) || 5))
  }
}

function firstSentence(s: string): string {
  return (/^[^.!?]+[.!?]/.exec(s.trim())?.[0] ?? s.trim()).trim()
}

export const fake = {
  async text(args: StreamTextArgs & { user: string }): Promise<StreamTextResult> {
    const notes = /<scene_notes[^>]*>([\s\S]*?)<\/scene_notes>/.exec(args.user)?.[1]
    const beats = /Draft only these beats from the notes:\n([\s\S]*?)(?:\n\n|<\/task>)/.exec(args.user)?.[1] ?? notes ?? ''
    const lines = beats
      .split('\n')
      .map((l) => l.replace(/^\s*[-*+]\s+/, '').trim())
      .filter((l) => l && !l.startsWith('#'))
    const span = /<span>([\s\S]*?)<\/span>/.exec(args.user)?.[1]
    let text: string
    if (span) text = `${span.trim().replace(/[.!?]?$/, '')}, plainly.`
    else if (args.user.includes('<ghost/>')) text = ' She did not look back.'
    else
      text = (lines.length ? lines : ['The ferry was late.'])
        .map((l) => (/^["“]/.test(l) ? l : `${l.charAt(0).toUpperCase()}${l.slice(1).replace(/[.]?$/, '.')}`))
        .join('\n\n')
    await trickle(text, args.onText, args.signal)
    return { text, model: 'fake-writer', costUsd: 0, refused: false }
  },

  structured(key: string, user: string): unknown {
    const sentence = /<sentence>([\s\S]*?)<\/sentence>/.exec(user)?.[1]?.trim() ?? 'It was late.'
    switch (key) {
      case 'alternatives':
        return { alternatives: [sentence.replace(/\.$/, ', again.'), `Plainly: ${sentence}`, sentence.split(' ').slice(0, 6).join(' ') + '.'] }
      case 'settle': {
        const prose = /<prose>([\s\S]*?)<\/prose>/.exec(user)?.[1] ?? ''
        const first = firstSentence(prose.replace(/^#[^\n]*\n/, ''))
        return {
          summary: first ? `In this scene: ${first}` : 'Nothing written yet.',
          entries: first
            ? [{ type: 'event', subject: 'Arrival', text: first, story_time: 'day 1', order: 1, quote: first, from: '', to: '' }]
            : []
        }
      }
      case 'scan':
        return { findings: [] }
      case 'change':
        return { title: 'Proposed change', spec: '## Goal\n\nA fake change spec.\n\n## Scene by scene\n\n- Every scene: as asked.\n\n## Must not change\n\n- Pinned lines.', scenes: [] }
      case 'diagram':
        return { title: 'Sketch', kind: 'other', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="50">diagram</text></svg>' }
      case 'voice-round': {
        const n = (user.match(/<round /g) ?? []).length + 1
        return {
          dimension: 'rhythm',
          question: 'How should sentences run?',
          moment: `Round ${n}: the ferry comes in late.`,
          a: { label: 'long, rolling sentences', text: `The ferry came in late, round ${n}, with its lights low over the water and the gulls going ahead of it as if they had somewhere to be.` },
          b: { label: 'short and clipped', text: `The ferry was late. Round ${n}. Gulls first, then the lights.` }
        }
      }
      case 'voice-writeup':
        return { description: 'Short sentences, mostly. Plain words.', references: [1], ban: ['gossamer'] }
      case 'outline-check':
        return { diverged: [] }
      case 'fold': {
        const turns = /<turns_to_fold_in>\n([\s\S]*?)\n<\/turns_to_fold_in>/.exec(user)?.[1] ?? ''
        const first = turns.split('\n').find((l) => !l.startsWith('---')) ?? ''
        return { summary: `Earlier: ${first.slice(0, 200)}`, notebook: /prefer/i.test(turns) ? [{ heading: 'How we work', text: 'The author prefers short replies.' }] : [] }
      }
      case 'notebook-fill': {
        const chat = /<conversation_so_far>\n([\s\S]*?)\n<\/conversation_so_far>/.exec(user)?.[1] ?? ''
        const said = /Author[^:]*: ([^\n]+)/.exec(chat)?.[1] ?? ''
        return { entries: said ? [{ heading: 'Open questions', text: `From the chat so far: ${said.slice(0, 120)}` }] : [] }
      }
      default:
        return {}
    }
  },

  async agent(args: AgentTurnArgs): Promise<AgentTurnResult> {
    const last = args.messages[args.messages.length - 1]
    const blocks = Array.isArray(last.content) ? last.content : [{ type: 'text' as const, text: String(last.content) }]
    const toolResult = blocks.find((b) => b.type === 'tool_result')
    let reply: string
    if (toolResult && toolResult.type === 'tool_result') {
      const out = typeof toolResult.content === 'string' ? toolResult.content : JSON.stringify(toolResult.content)
      const link = /Link: (ck:\S+)/.exec(out)?.[1]
      if (link?.startsWith('ck:page/notebook.md')) reply = `I put that in [my notebook](${link}).`
      else if (out.startsWith('Added')) reply = `I added [a beat](${link}) to your notes.`
      else if (out.startsWith('Revised')) reply = `I changed [my suggestion](${link}).`
      else if (out.startsWith('Withdrawn')) reply = 'I took my suggestion back.'
      else reply = link ? `I suggested [a new beat](${link}) in your notes.` : `That did not work: ${out}`
    } else {
      const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
      const scene = /scene_id="([^"]+)"/.exec(text)?.[1]
      const file = /file="(notes|prose)"/.exec(text)?.[1]
      const paragraph = /<paragraph>([\s\S]*?)<\/paragraph>/.exec(text)?.[1]?.trim()
      const message = /<message>([\s\S]*?)<\/message>/.exec(text)?.[1] ?? text
      const use = (name: string, input: Record<string, unknown>): AgentTurnResult => ({
        content: [
          { type: 'text', text: 'On it.', citations: null },
          { type: 'tool_use', id: `toolu_fake_${Date.now()}`, name, input, caller: { type: 'direct' } }
        ] as AgentTurnResult['content'],
        stopReason: 'tool_use',
        model: 'fake-planner',
        costUsd: 0
      })
      if (scene && file === 'notes' && /change your suggestion/i.test(message)) {
        return use('revise_suggestion', { doc: { scene_id: scene, file: 'notes' }, suggestion: 'A gull lands on the rail', replacement: '- A gull lands on the rail and stays there.', note: 'quieter' })
      }
      if (scene && file === 'notes' && /withdraw/i.test(message)) {
        return use('withdraw_suggestion', { doc: { scene_id: scene, file: 'notes' }, suggestion: 'A gull lands', why: 'the author asked' })
      }
      if (scene && file === 'notes' && paragraph && /straight in/i.test(message)) {
        return use('write_in_doc', { doc: { scene_id: scene, file: 'notes' }, edits: [{ op: 'add', after_quote: paragraph, text: '- The rope is still wet from the crossing.' }] })
      }
      if (scene && file === 'notes' && paragraph && /suggest/i.test(message)) {
        return {
          content: [
            { type: 'text', text: 'Let me suggest something.', citations: null },
            {
              type: 'tool_use',
              id: `toolu_fake_${Date.now()}`,
              name: 'suggest_insert',
              input: { doc: { scene_id: scene, file: 'notes' }, after_quote: paragraph, text: '- A gull lands on the rail and nobody shoos it.', note: 'texture' },
              caller: { type: 'direct' }
            }
          ] as AgentTurnResult['content'],
          stopReason: 'tool_use',
          model: 'fake-planner',
          costUsd: 0
        }
      }
      if (/\bremember\b/i.test(message)) {
        const what = message.replace(/^[\s\S]*?\bremember\b( that)?\s*/i, '').trim().replace(/[.!?]*$/, '.') || 'The author asked me to remember this.'
        return {
          content: [
            { type: 'text', text: 'I will keep that.', citations: null },
            { type: 'tool_use', id: `toolu_fake_${Date.now()}`, name: 'write_notebook', input: { edits: [{ op: 'add', heading: 'How we work', text: what.charAt(0).toUpperCase() + what.slice(1) }] }, caller: { type: 'direct' } }
          ] as AgentTurnResult['content'],
          stopReason: 'tool_use',
          model: 'fake-planner',
          costUsd: 0
        }
      }
      if (/look (it )?up|search the web/i.test(message)) {
        const query = message.replace(/^[\s\S]*?(look (it )?up|search the web)( for)?\s*/i, '').trim() || 'ferry timetables'
        const url = 'https://example.com/ferry-timetables'
        const lead = 'Let me look that up.'
        const found = 'The last ferry of the day usually leaves before dusk.'
        await trickle(lead, args.onText, args.signal)
        args.onText?.('\n\n')
        await trickle(found, args.onText, args.signal)
        return {
          content: [
            { type: 'text', text: lead, citations: null },
            { type: 'server_tool_use', id: 'srvtoolu_fake', name: 'web_search', input: { query } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_fake', content: [{ type: 'web_search_result', url, title: 'Ferry timetables', encrypted_content: '', page_age: null }] },
            { type: 'text', text: found, citations: [{ type: 'web_search_result_location', url, title: 'Ferry timetables', cited_text: found, encrypted_index: '' }] }
          ] as unknown as AgentTurnResult['content'],
          stopReason: 'end_turn',
          model: 'fake-planner',
          costUsd: 0
        }
      }
      reply = 'Noted. Tell me more about what this scene is for.'
    }
    await trickle(reply, args.onText, args.signal)
    return { content: [{ type: 'text', text: reply, citations: null }] as AgentTurnResult['content'], stopReason: 'end_turn', model: 'fake-planner', costUsd: 0 }
  }
}
