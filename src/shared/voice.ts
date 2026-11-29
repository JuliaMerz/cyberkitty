// Find a voice: for an author with no prose of their own to paste, the style
// page is built by choosing between passages. Each round the writer writes
// one short moment twice, differing on one thing; the author picks by ear,
// edits, or says what is wrong with both. A write-up turns the picks into a
// description, keeps one or two picked passages as reference passages, and
// may add ban-list lines. This module holds the pure parts: the session, the
// prompts, and how the result lands on style.md.

import { DESCRIPTION_HINT } from './style'

export const VOICE_DIMENSIONS = [
  { id: 'rhythm', name: 'Sentence rhythm', question: 'How should sentences run?' },
  { id: 'distance', name: 'Distance', question: 'How close should the narration sit to the character?' },
  { id: 'diction', name: 'Words', question: 'Plain words or rich ones?' },
  { id: 'figurative', name: 'Figurative language', question: 'How much metaphor and simile?' },
  { id: 'dialogue', name: 'Dialogue', question: 'How much should talk carry?' },
  { id: 'tone', name: 'Tone', question: 'Earnest or wry?' },
  { id: 'detail', name: 'Detail', question: 'How much does the page notice?' },
  { id: 'pace', name: 'Pace', question: 'Linger or move?' },
  { id: 'person', name: 'Person and tense', question: 'Which person and tense?' },
  { id: 'other', name: 'Something else', question: 'Which of these?' }
] as const

export type VoiceDimension = (typeof VOICE_DIMENSIONS)[number]['id']

export interface VoicePassage {
  /** What this version was going for, shown only after the author picks. */
  label: string
  text: string
}

export type VoicePick = 'a' | 'b' | 'neither' | 'either'

export interface VoiceRound {
  id: string
  dimension: VoiceDimension
  question: string
  /** The moment both passages tell, in a line. */
  moment: string
  a: VoicePassage
  b: VoicePassage
  pick?: VoicePick
  /** The picked passage as the author edited it, when they did. */
  edited?: string
  comment?: string
  at: string
}

export interface VoiceSession {
  touchstones: string
  wants: string
  rounds: VoiceRound[]
  startedAt: string
  /** When the result was written to style.md. */
  writtenAt?: string
}

/** Picks needed before the write-up is offered, and roughly when it is enough. */
export const VOICE_MIN_PICKS = 3
export const VOICE_ENOUGH = 6

export function dimensionName(id: string): string {
  return VOICE_DIMENSIONS.find((d) => d.id === id)?.name ?? id
}

export function answered(s: VoiceSession | null): VoiceRound[] {
  return s ? s.rounds.filter((r) => r.pick) : []
}

/** The round waiting for the author, if any. */
export function openRound(s: VoiceSession | null): VoiceRound | null {
  const last = s?.rounds.at(-1)
  return last && !last.pick ? last : null
}

/** The text the author ended up with in a round: their edit, else the picked passage. */
export function keptText(r: VoiceRound): string | null {
  if (r.edited?.trim()) return r.edited.trim()
  if (r.pick === 'a') return r.a.text.trim()
  if (r.pick === 'b') return r.b.text.trim()
  return null
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** The session so far, as Claude reads it. */
export function sessionXml(s: VoiceSession): string {
  const parts = [`<voice_session>`, `<touchstones>${s.touchstones.trim() || '(none given)'}</touchstones>`, `<wants>${s.wants.trim() || '(none given)'}</wants>`]
  s.rounds.forEach((r, i) => {
    if (!r.pick) return
    const pickWords =
      r.pick === 'neither' ? 'neither' : r.pick === 'either' ? 'either is fine' : `${r.pick.toUpperCase()} (${r.pick === 'a' ? r.a.label : r.b.label})`
    parts.push(
      `<round n="${i + 1}" dimension="${r.dimension}" moment="${esc(r.moment)}">`,
      `<a label="${esc(r.a.label)}">\n${r.a.text.trim()}\n</a>`,
      `<b label="${esc(r.b.label)}">\n${r.b.text.trim()}\n</b>`,
      `<pick>${pickWords}</pick>`,
      ...(r.edited?.trim() ? [`<author_edit>\n${r.edited.trim()}\n</author_edit>`] : []),
      ...(r.comment?.trim() ? [`<comment>${r.comment.trim()}</comment>`] : []),
      `</round>`
    )
  })
  parts.push('</voice_session>')
  return parts.join('\n')
}

export const VOICE_ROUND_INSTRUCTIONS = `You are the writer, working in Find a voice. This author has no prose of their own on the style page yet, so they are building it by choosing between passages. How the page works:
- Each round shows the author two versions of the same short moment from their book, side by side as A and B. What each version was going for (your label) stays hidden until they pick, so they choose by ear. Afterwards the label shows under each passage, with the round's question.
- The author can pick one, edit the passage they pick before picking it (the edit is the strongest signal you get), write a line about what is wrong with both, or answer Neither or Either is fine.
- Every earlier round comes with this request: both passages, the labels, the pick, the author's edit and comment.
- After a few rounds the planner writes the style page's description from all of this, and one or two of the passages the author picked (as they edited them) become reference passages, which the writer imitates for the rest of the book.

So a round is most useful when the two versions differ clearly on one dimension and as little as possible on everything else, and when both are good writing that a real author could have chosen. Carry everything the author has already settled into both versions. Choose the dimension that tells you the most now: one still open, or one an edit or a comment has called into question. Use this book's people and places when the direction pages give you any, a different moment each round; with nothing to go on, an ordinary moment between two people. About 120 to 180 words each, Markdown paragraphs, no headings.

The labels are for the author: a few plain words each ("long, rolling sentences", "short and clipped"). The question is one short line naming what the round asked.`

export const VOICE_ROUND_SCHEMA = {
  type: 'object',
  properties: {
    dimension: { type: 'string', enum: VOICE_DIMENSIONS.map((d) => d.id) },
    question: { type: 'string', description: 'What this round asks, in one short line, shown after the pick.' },
    moment: { type: 'string', description: 'The moment both passages tell, in one line.' },
    a: { type: 'object', properties: { label: { type: 'string' }, text: { type: 'string' } }, required: ['label', 'text'], additionalProperties: false },
    b: { type: 'object', properties: { label: { type: 'string' }, text: { type: 'string' } }, required: ['label', 'text'], additionalProperties: false }
  },
  required: ['dimension', 'question', 'moment', 'a', 'b'],
  additionalProperties: false
}

export const VOICE_WRITEUP_INSTRUCTIONS = `You are the planner, finishing Find a voice. This author has no prose of their own on the style page, so they chose between pairs of passages the writer wrote: each round two versions of one moment that differed on one dimension, picked by ear, sometimes edited, sometimes with a comment. Their rounds come with this request, with the style page as it reads now.

What you write lands on style.md, shaded unreviewed, for the author to edit:
- description: goes under ## Description. The writer reads it in every call, beside the reference passages, so it should say how this prose works (rhythm, distance, diction, imagery, dialogue, tone, detail, pace, person and tense, and what this author cuts) in terms a writer can act on, drawn from what the author actually picked, edited and said. Where the rounds left something open, say so rather than inventing a preference. Markdown paragraphs or a short list.
- references: the round numbers of the one or two passages that best carry the voice as a whole, usually late rounds where the picks had converged. The author's edited version is used where there is one. Only rounds where the author picked A or B.
- ban: words or patterns the author removed in their edits or complained about, as short lines for the ban list. Leave it empty when there are none.`

export const VOICE_WRITEUP_SCHEMA = {
  type: 'object',
  properties: {
    description: { type: 'string' },
    references: { type: 'array', items: { type: 'integer' } },
    ban: { type: 'array', items: { type: 'string' } }
  },
  required: ['description', 'references', 'ban'],
  additionalProperties: false
}

/** For an author who would rather not choose. Plain, and away from the usual tells. */
export const DEFAULT_DESCRIPTION = `Close third person, past tense, staying with one character at a time.

- Mostly short and medium sentences, with a longer one when a moment needs room.
- Plain, everyday words. A precise noun or verb over an adjective.
- Concrete detail the character would actually notice. One image rather than three.
- Dialogue carries a lot. Tag it with "said" or not at all.
- Feelings show in what people do and say, and are rarely named.
- Scenes and paragraphs end when they end, without a summing-up line.`

export interface VoiceResult {
  description: string
  /** Passages to keep under Reference passages, in order. */
  references: string[]
  ban: string[]
}

export const REFERENCE_HEADING = 'Reference passages'
export const REFERENCE_NOTE =
  'Chosen in Find a voice: passages Claude wrote that you picked and edited. They stand in for samples until you have prose of your own; replace them with your own writing whenever you like.'

interface Section {
  heading: string | null
  body: string
}

function sections(md: string): Section[] {
  const parts = md.replace(/\r\n/g, '\n').split(/^(?=## )/m)
  return parts.map((p) => {
    const m = /^## ([^\n]*)\n?/.exec(p)
    return m ? { heading: m[1].trim(), body: p.slice(m[0].length) } : { heading: null, body: p }
  })
}

function join(secs: Section[]): string {
  return (
    secs
      .map((s) => (s.heading === null ? s.body.trimEnd() : `## ${s.heading}\n\n${s.body.trim()}`.trimEnd()))
      .filter((s) => s.length)
      .join('\n\n') + '\n'
  )
}

const isHeading = (s: Section, name: string): boolean => s.heading?.toLowerCase() === name.toLowerCase()

/**
 * Put a voice result onto the style page. Never removes the author's words:
 * a description they wrote stays and the new one follows it, earlier
 * reference passages stay, and ban lines already there are not repeated.
 * Returns the new text and the pieces that are Claude's, to shade unreviewed.
 */
export function applyVoice(md: string | null, r: VoiceResult): { text: string; added: string[] } {
  const secs = sections(md?.trim() ? md : '# Style\n')
  const added: string[] = []
  const blocks = (s: string): string[] => s.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean)

  // Description.
  let desc = secs.find((s) => isHeading(s, 'Description'))
  if (!desc) {
    desc = { heading: 'Description', body: '' }
    const samples = secs.findIndex((s) => isHeading(s, 'Samples'))
    secs.splice(samples >= 0 ? samples + 1 : secs.length, 0, desc)
  }
  const own = desc.body.split(DESCRIPTION_HINT).join('').trim()
  const newDesc = r.description.trim()
  if (newDesc) {
    desc.body = own ? `${own}\n\n${newDesc}` : newDesc
    added.push(...blocks(newDesc))
  }

  // Reference passages, after the description.
  const refs = r.references.map((x) => x.trim()).filter(Boolean)
  if (refs.length) {
    let sec = secs.find((s) => isHeading(s, REFERENCE_HEADING))
    const body = refs.join('\n\n* * *\n\n')
    if (!sec) {
      sec = { heading: REFERENCE_HEADING, body: `${REFERENCE_NOTE}\n\n${body}` }
      secs.splice(secs.indexOf(desc) + 1, 0, sec)
    } else sec.body = sec.body.trim() ? `${sec.body.trim()}\n\n* * *\n\n${body}` : body
    for (const ref of refs) added.push(...blocks(ref))
  }

  // Ban list.
  const ban = r.ban.map((x) => x.replace(/^[-*]\s*/, '').trim()).filter(Boolean)
  if (ban.length) {
    let sec = secs.find((s) => isHeading(s, 'Ban list'))
    if (!sec) {
      sec = { heading: 'Ban list', body: '' }
      secs.push(sec)
    }
    const have = new Set(
      sec.body
        .split('\n')
        .map((l) => l.replace(/^\s*[-*]\s*/, '').trim().toLowerCase())
        .filter(Boolean)
    )
    const fresh = ban.filter((b) => !have.has(b.toLowerCase()) && (have.add(b.toLowerCase()), true))
    if (fresh.length) {
      const lines = fresh.map((b) => `- ${b}`)
      sec.body = sec.body.trim() ? `${sec.body.trim()}\n${lines.join('\n')}` : lines.join('\n')
      added.push(...lines)
    }
  }

  return { text: join(secs), added }
}

/** Where each added piece sits in the new text, in order, for shading. */
export function locate(text: string, pieces: string[]): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = []
  let from = 0
  for (const p of pieces) {
    const i = text.indexOf(p, from)
    if (i < 0) continue
    out.push({ from: i, to: i + p.length })
    from = i + p.length
  }
  return out
}
