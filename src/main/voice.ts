// Find a voice (see src/shared/voice.ts): rounds of two passages for an author
// with no samples, then a write-up onto style.md. The session lives in
// .cyberkitty/voice.json, so it survives a restart.

import { jobSystem } from '@shared/briefing'
import { makeAnchor } from '@shared/anchors'
import type { DocRef, MarkRecord } from '@shared/types'
import {
  applyVoice,
  answered,
  DEFAULT_DESCRIPTION,
  keptText,
  locate,
  openRound,
  sessionXml,
  VOICE_DIMENSIONS,
  VOICE_ROUND_INSTRUCTIONS,
  VOICE_ROUND_SCHEMA,
  VOICE_WRITEUP_INSTRUCTIONS,
  VOICE_WRITEUP_SCHEMA,
  type VoiceDimension,
  type VoicePassage,
  type VoicePick,
  type VoiceResult,
  type VoiceSession
} from '@shared/voice'
import { directionText } from './context'
import { structured } from './gateway'
import { loadSettings } from './settings'
import { addMarks, newId, requireBook } from './state'
import { logCorrection, voiceStore } from './stores'

const STYLE: DocRef = { kind: 'page', name: 'style.md' }

export function getVoice(): Promise<VoiceSession | null> {
  return voiceStore.read()
}

export async function startVoice(touchstones: string, wants: string): Promise<VoiceSession> {
  await voiceStore.update(() => ({ touchstones, wants, rounds: [], startedAt: new Date().toISOString() }))
  return nextRound()
}

export async function resetVoice(): Promise<null> {
  await voiceStore.update(() => null)
  return null
}

/** Write the next pair, unless one is already waiting. */
export async function nextRound(): Promise<VoiceSession> {
  const s = await voiceStore.read()
  if (!s) throw new Error('Find a voice has not started.')
  if (openRound(s)) return s
  const res = await structured<{ dimension: VoiceDimension; question: string; moment: string; a: VoicePassage; b: VoicePassage }>({
    lane: (await loadSettings()).lanes.writer,
    system: jobSystem(VOICE_ROUND_INSTRUCTIONS),
    user: `${await directionText()}\n\n${sessionXml(s)}\n\n<task>Write round ${answered(s).length + 1}.</task>`,
    schema: VOICE_ROUND_SCHEMA,
    maxTokens: 8000,
    fakeKey: 'voice-round'
  })
  // Which side a version lands on is up to chance, so the side says nothing.
  const swap = Math.random() < 0.5
  const dimension = VOICE_DIMENSIONS.some((d) => d.id === res.dimension) ? res.dimension : 'other'
  return voiceStore.update((cur) => {
    if (!cur) throw new Error('Find a voice was started over.')
    if (openRound(cur)) return cur
    const round = { id: newId('v'), dimension, question: res.question, moment: res.moment, a: swap ? res.b : res.a, b: swap ? res.a : res.b, at: new Date().toISOString() }
    return { ...cur, rounds: [...cur.rounds, round] }
  }) as Promise<VoiceSession>
}

export async function pickVoice(roundId: string, pick: VoicePick, edited: string | undefined, comment: string | undefined): Promise<VoiceSession> {
  const s = (await voiceStore.update((cur) => {
    if (!cur) throw new Error('Find a voice has not started.')
    return {
      ...cur,
      rounds: cur.rounds.map((r) => {
        if (r.id !== roundId) return r
        const base = pick === 'a' ? r.a.text : pick === 'b' ? r.b.text : ''
        const edit = edited && base && edited.trim() !== base.trim() ? edited.trim() : undefined
        return { ...r, pick, edited: edit, comment: comment?.trim() || undefined }
      })
    }
  })) as VoiceSession
  // An edit to Claude's words is a correction, like an edit to drafted prose.
  const r = s.rounds.find((x) => x.id === roundId)
  if (r?.edited) await logCorrection({ before: (r.pick === 'a' ? r.a : r.b).text.trim(), after: r.edited, at: new Date().toISOString() })
  return s
}

/** Put the result on style.md, shaded unreviewed. */
async function land(result: VoiceResult, note: string): Promise<void> {
  const b = requireBook()
  const cur = (await b.readDoc(STYLE)).text
  const { text, added } = applyVoice(cur, result)
  await b.writeDoc(STYLE, text)
  const at = new Date().toISOString()
  const marks: MarkRecord[] = locate(text, added).map((r) => ({
    id: newId('m'),
    kind: 'unreviewed',
    file: 'prose',
    anchor: makeAnchor(text, r.from, r.to),
    origin: { source: 'chat', note, at }
  }))
  await addMarks(STYLE, marks)
}

export async function writeUpVoice(): Promise<VoiceSession> {
  const s = await voiceStore.read()
  if (!s || !answered(s).length) throw new Error('Pick between a few pairs first.')
  const res = await structured<{ description: string; references: number[]; ban: string[] }>({
    lane: (await loadSettings()).lanes.planner,
    system: jobSystem(VOICE_WRITEUP_INSTRUCTIONS),
    user: `${await directionText()}\n\n<style_page>\n${(await requireBook().readPage('style.md')).trim() || '(empty)'}\n</style_page>\n\n${sessionXml(s)}\n\n<task>Write up the voice.</task>`,
    schema: VOICE_WRITEUP_SCHEMA,
    maxTokens: 8000,
    fakeKey: 'voice-writeup'
  })
  const seen = new Set<number>()
  const references = res.references
    .filter((n) => !seen.has(n) && (seen.add(n), true))
    .map((n) => s.rounds[n - 1])
    .flatMap((r) => (r ? [keptText(r)] : []))
    .filter((t): t is string => !!t)
    .slice(0, 2)
  await land({ description: res.description, references, ban: res.ban }, 'from Find a voice')
  return (await voiceStore.update((cur) => (cur ? { ...cur, writtenAt: new Date().toISOString() } : cur))) as VoiceSession
}

export async function useDefaultVoice(): Promise<void> {
  await land({ description: DEFAULT_DESCRIPTION, references: [], ban: [] }, 'the plain default voice')
}
