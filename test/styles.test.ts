import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

// A rule that loses its closing brace (as in a bad merge) still builds: every
// rule after it silently nests inside it and stops applying. The stylesheet
// uses no nesting, so only at-rules may contain other rules.
test('no style rule swallows the rules after it', () => {
  const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
  const open: string[] = []
  const swallowed: string[] = []
  let line = 1
  let text = ''
  for (const ch of css) {
    if (ch === '\n') line++
    if (ch === '{') {
      const parent = open.at(-1)
      if (parent !== undefined && !parent.startsWith('@')) swallowed.push(`line ${line}: "${text.trim()}" is inside "${parent}"`)
      open.push(text.trim())
      text = ''
    } else if (ch === '}') {
      expect(open.length, `stray } on line ${line}`).toBeGreaterThan(0)
      open.pop()
      text = ''
    } else if (ch === ';') text = ''
    else text += ch
  }
  expect(swallowed).toEqual([])
  expect(open).toEqual([])
})
