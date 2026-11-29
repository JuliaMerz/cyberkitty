import { describe, expect, it } from 'vitest'
import { STYLE_TEMPLATE, filledStyle, styleHasVoice } from '@shared/style'
import { applyVoice, keptText, locate, openRound, REFERENCE_HEADING, sessionXml, type VoiceRound, type VoiceSession } from '@shared/voice'
import { writerSystem } from '@shared/prompts'

const round = (over: Partial<VoiceRound> = {}): VoiceRound => ({
  id: 'v1',
  dimension: 'rhythm',
  question: 'How should sentences run?',
  moment: 'Mara reads the letter.',
  a: { label: 'long', text: 'She read it twice, slowly, the way you read a thing you already know.' },
  b: { label: 'short', text: 'She read it. Twice.' },
  at: '2026-11-29T00:00:00Z',
  ...over
})

describe('Find a voice', () => {
  it('fills the starter page: description replaces the hint, references follow it, ban lines are added once', () => {
    const { text, added } = applyVoice(STYLE_TEMPLATE, {
      description: 'Short sentences.\n\nPlain words.',
      references: ['She read it. Twice.'],
      ban: ['the weight of', 'gossamer']
    })
    expect(text).not.toContain('How your prose works')
    expect(text.indexOf('## Description')).toBeLessThan(text.indexOf(`## ${REFERENCE_HEADING}`))
    expect(text.indexOf(`## ${REFERENCE_HEADING}`)).toBeLessThan(text.indexOf('## Ban list'))
    expect(text.match(/the weight of/g)?.length).toBe(1)
    expect(text).toContain('- gossamer')
    expect(added).toEqual(['Short sentences.', 'Plain words.', 'She read it. Twice.', '- gossamer'])
    expect(locate(text, added).map((r) => text.slice(r.from, r.to))).toEqual(added)
    expect(styleHasVoice(text)).toBe(true)
  })

  it('never removes what the author wrote', () => {
    const md = '# Style\n\n## Description\n\nI like semicolons.\n\n## Ban list\n\n- delve\n'
    const { text } = applyVoice(md, { description: 'Long sentences.', references: [], ban: [] })
    expect(text).toContain('I like semicolons.\n\nLong sentences.')
    expect(text).toContain('- delve')
    const again = applyVoice(applyVoice(text, { description: '', references: ['One.'], ban: [] }).text, { description: '', references: ['Two.'], ban: [] }).text
    expect(again).toContain('One.')
    expect(again).toContain('Two.')
    expect(again.match(new RegExp(`## ${REFERENCE_HEADING}`, 'g'))?.length).toBe(1)
  })

  it('keeps the author’s edit over the picked passage', () => {
    expect(keptText(round({ pick: 'b' }))).toBe('She read it. Twice.')
    expect(keptText(round({ pick: 'a', edited: 'She read it twice.' }))).toBe('She read it twice.')
    expect(keptText(round({ pick: 'neither' }))).toBeNull()
  })

  it('shows Claude only answered rounds, with picks, edits and comments', () => {
    const s: VoiceSession = {
      touchstones: 'Le Guin',
      wants: '',
      startedAt: '',
      rounds: [round({ pick: 'a', edited: 'She read it twice.', comment: 'less fussy' }), round({ id: 'v2' })]
    }
    const xml = sessionXml(s)
    expect(xml).toContain('<pick>A (long)</pick>')
    expect(xml).toContain('<author_edit>\nShe read it twice.')
    expect(xml).toContain('<comment>less fussy</comment>')
    expect(xml.match(/<round /g)?.length).toBe(1)
    expect(openRound(s)?.id).toBe('v2')
  })

  it('tells the writer reference passages are Claude’s words the author picked', () => {
    const { text } = applyVoice(STYLE_TEMPLATE, { description: 'Plain.', references: ['She read it. Twice.'], ban: [] })
    const style = writerSystem(text).find((b) => b.text.startsWith('<style_page>'))!.text
    expect(style).toContain('written by Claude in Find a voice')
    expect(style).toContain('She read it. Twice.')
    expect(filledStyle(STYLE_TEMPLATE)).not.toContain(REFERENCE_HEADING)
    expect(writerSystem(STYLE_TEMPLATE).find((b) => b.text.startsWith('<style_page>'))!.text).not.toContain('Find a voice')
  })
})
