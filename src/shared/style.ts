// The style page as a new book starts it, and the style page as the writer
// should read it. A new book's style.md holds instructions for the author
// ("Paste a few thousand words…") under each heading; until the author
// replaces them, those instructions are not the author's style, so the writer
// and the planner get the page without them. The starter ban list is kept: it
// is real advice, and the author can edit it like any other line.

export const SAMPLES_HINT =
  'Paste a few thousand words of your own prose here. A finished short story is a good start. Claude matches these more closely than anything you write about them.'
export const DESCRIPTION_HINT = 'How your prose works: rhythm, diction, point of view and tense, dialogue, imagery, and what you never do.'

export const STYLE_TEMPLATE = `# Style

## Description

${DESCRIPTION_HINT}

## Ban list

- something shifted
- a breath she didn't know she was holding
- the weight of
- testament to
- couldn't help but
`

const HINTS = [SAMPLES_HINT, DESCRIPTION_HINT]
const HEADING = /^#{1,6}\s[^\n]*\n?/

/** The style page without the starter instructions, and without sections they leave empty. Empty when nothing is left. */
export function filledStyle(md: string | null): string {
  if (!md) return ''
  let text = md.replace(/\r\n/g, '\n')
  for (const hint of HINTS) text = text.split(hint).join('')
  const sections = text.split(/(?=^#{1,6}\s)/m).filter((s) => !HEADING.test(s) || s.replace(HEADING, '').trim() || /^#\s/.test(s))
  const out = sections.join('').replace(/\n{3,}/g, '\n\n').trim()
  return out.replace(/^#\s[^\n]*/, '').trim() ? out : ''
}

/** Whether the page says anything about the author's voice: samples or a description, not just a ban list. */
export function styleHasVoice(md: string | null): boolean {
  return !!filledStyle(md)
    .replace(/^#\s[^\n]*/, '')
    .replace(/^#{1,6}\s*ban list\s*$[\s\S]*?(?=^#{1,6}\s|(?![\s\S]))/im, '')
    .trim()
}

/** Whether the page carries reference passages from Find a voice. */
export function hasReferences(md: string | null): boolean {
  return /^##\s+reference passages\s*$/im.test(md ?? '')
}

export interface SamplePage {
  id: string
  title: string
  text: string
}

/** A sample's prose as it goes under the style page: no title, and its own headings below the sample's. */
function sampleBody(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^\s*#\s[^\n]*\n?/, '')
    .replace(/^#{1,6}\s/gm, '#### ')
    .trim()
}

/**
 * The style page as every Claude reads it: style.md with each sample page
 * (style/*.md) under its Samples heading, after any samples written on the
 * page itself. A book whose page has no Samples heading gets one after the
 * title. Sample pages with no words add nothing.
 */
export function composeStyle(md: string | null, samples: SamplePage[]): string | null {
  const blocks = samples.map((x) => ({ x, body: sampleBody(x.text) })).filter((b) => b.body).map((b) => `### ${b.x.title} (${b.x.id})\n\n${b.body}`)
  if (!blocks.length) return md
  const base = (md ?? '# Style\n').replace(/\r\n/g, '\n')
  const heading = /^##\s+samples\s*$/im.exec(base)
  if (heading) {
    const start = heading.index + heading[0].length
    const next = base.slice(start).search(/^##\s/m)
    const at = next === -1 ? base.length : start + next
    const rest = base.slice(at)
    return `${base.slice(0, at).replace(/\s*$/, '')}\n\n${blocks.join('\n\n')}\n${rest ? `\n${rest}` : ''}`
  }
  const title = /^#\s[^\n]*\n?/.exec(base)
  const at = title ? title[0].length : 0
  const rest = base.slice(at).replace(/^\n+/, '')
  return `${base.slice(0, at).replace(/\s*$/, '')}${at ? '\n\n' : ''}## Samples\n\n${blocks.join('\n\n')}\n${rest ? `\n${rest}` : ''}`
}

/**
 * Samples written on style.md itself, under its Samples heading, to move into
 * pages of their own: one per ### heading there, or one for the whole section
 * when it has none. `rest` is the page without them. Null when the section
 * holds nothing but the starter instructions.
 */
export function inlineSamples(md: string | null): { samples: Array<{ title: string; text: string }>; rest: string } | null {
  if (!md) return null
  const text = md.replace(/\r\n/g, '\n')
  const heading = /^##\s+samples\s*$/im.exec(text)
  if (!heading) return null
  const start = heading.index + heading[0].length
  const next = text.slice(start).search(/^##\s/m)
  const end = next === -1 ? text.length : start + next
  const body = text.slice(start, end).split(SAMPLES_HINT).join('').trim()
  if (!body) return null
  const parts = body.split(/^(?=###\s)/m).map((p) => p.trim()).filter(Boolean)
  const samples: Array<{ title: string; text: string }> = []
  let n = 0
  for (const p of parts) {
    const h = /^###\s+([^\n]*)\n?/.exec(p)
    const words = (h ? p.slice(h[0].length) : p).trim()
    if (!words) continue
    n++
    samples.push({ title: h?.[1].trim() || (parts.length > 1 ? `Sample ${n}` : 'Samples from the style page'), text: words })
  }
  if (!samples.length) return null
  const rest = `${text.slice(0, heading.index).replace(/\s*$/, '')}\n\n${text.slice(end).replace(/^\n+/, '')}`.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '')
  return { samples, rest: rest.endsWith('\n') ? rest : `${rest}\n` }
}
