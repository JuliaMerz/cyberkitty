// The hover window on suggestions, tested the way a hand uses it. A scene is
// set up with every kind of suggestion (a phrase, a whole paragraph, one over
// Claude's shaded words, an addition after a line, a multi-line block, a
// phrase near the edge of a wrapped line), in the prose and in the notes. For
// each one the pointer rests on many points of the struck words and of the
// proposed words, coming in from elsewhere: the window must open for that
// suggestion and no other. From every point the pointer then travels to Accept
// at a hand's pace: the window must stay, and Accept must be what is under the
// pointer when it gets there. Finally each suggestion is accepted by click.
//
//   npm run build && npm run e2e:hover   (on Linux: xvfb-run -a npm run e2e:hover; npm run e2e runs it too)

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { _electron } = require('playwright')

const app = path.resolve(__dirname, '../..')
const shots = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hover-shots-'))

const PROSE = `# Arrival

The ferry came in an hour late, its lights low over the water, and the gulls went ahead of it as if they had somewhere better to be. Mara stood at the rail until the ropes were thrown.

The ticket office was already shut.

She saw Tomas before he saw her. He was older than she had let him be in her head, and thinner, and he stood the way her mother used to stand at the end of a long shift, with one hand pressed flat against the small of his back.

He turned.

"You look like your mother," he said.

They walked up to the customs shed without saying anything that mattered. She kept her hands in her pockets the whole way, and he did not ask about the bag, and the gulls had gone quiet on the roofs.
`

function anchor(text, quote, nth = 0) {
  let from = -1
  for (let i = 0; i <= nth; i++) from = text.indexOf(quote, from + 1)
  if (from < 0) throw new Error(`no ${quote}`)
  return { quote, prefix: text.slice(Math.max(0, from - 40), from), suffix: text.slice(from + quote.length, from + quote.length + 40), offset: from }
}

const at = new Date().toISOString()
const origin = (note) => ({ source: 'chat', note, at })

;(async () => {
  const book = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hover-book-'))
  fs.cpSync(path.join(app, 'resources/sample-book'), book, { recursive: true })
  const proseFile = path.join(book, 'manuscript/01-the-harbor/01-arrival.md')
  const notesFile = path.join(book, 'manuscript/01-the-harbor/01-arrival.notes.md')
  fs.writeFileSync(proseFile, PROSE)
  const notes = fs.readFileSync(notesFile, 'utf8')
  const p = (q) => anchor(PROSE, q)
  const para = (start) => PROSE.split('\n\n').find((x) => x.startsWith(start))
  const marks = [
    // Claude's drafted paragraphs, shaded unreviewed.
    { id: 'u1', kind: 'unreviewed', file: 'prose', anchor: p(para('The ferry came in')), origin: { source: 'draft', note: 'draft', at } },
    { id: 'u3', kind: 'unreviewed', file: 'prose', anchor: p(para('She saw Tomas')), origin: { source: 'draft', note: 'draft', at } },
    { id: 'u6', kind: 'unreviewed', file: 'prose', anchor: p(para('They walked up')), origin: { source: 'draft', note: 'draft', at } },
    // Suggestions of every shape.
    { id: 'sPhraseInShade', kind: 'suggested', file: 'prose', anchor: p('as if they had somewhere better to be'), origin: origin('a phrase inside Claude’s words'), replacement: 'as if late were their idea' },
    { id: 'sWholePara', kind: 'suggested', file: 'prose', anchor: p('The ticket office was already shut.'), origin: origin('a whole short paragraph'), replacement: 'The ticket office had shut at six.' },
    {
      id: 'sOverShade',
      kind: 'suggested',
      file: 'prose',
      anchor: p(para('She saw Tomas')),
      origin: origin('a whole shaded paragraph'),
      replacement: 'She saw Tomas first. He was older than she had allowed him to be, and thinner, and he stood the way her mother had stood after a double shift, one hand flat on the small of his back.'
    },
    { id: 'sAfter', kind: 'suggested', file: 'prose', anchor: p('He turned.'), origin: origin('an addition after a line'), replacement: 'He did not smile. He took her bag without asking.', insert: 'after' },
    { id: 'sShort', kind: 'suggested', file: 'prose', anchor: p('he said'), origin: origin('two words'), replacement: 'Tomas said, and that was all' },
    { id: 'sEdge', kind: 'suggested', file: 'prose', anchor: p('the gulls had gone quiet on the roofs.'), origin: origin('the end of a wrapped paragraph'), replacement: 'the gulls had settled on the roofs.\n\nNobody else was on the quay.' },
    { id: 'nAfter', kind: 'suggested', file: 'notes', anchor: anchor(notes, '- He turns.'), origin: origin('a new beat'), replacement: '- A gull lands on the rail and nobody shoos it.', insert: 'after' },
    { id: 'nPhrase', kind: 'suggested', file: 'notes', anchor: anchor(notes, 'The ticket office is already shut.'), origin: origin('a beat reworded'), replacement: 'The ticket office shut at six.' }
  ]
  const sidecar = path.join(book, '.cyberkitty/scenes/01-the-harbor/01-arrival.json')
  fs.mkdirSync(path.dirname(sidecar), { recursive: true })
  fs.writeFileSync(sidecar, JSON.stringify({ version: 1, marks }, null, 2))

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hover-userdata-'))
  const el = await _electron.launch({
    executablePath: require(path.join(app, 'node_modules/electron')),
    args: [app, '--no-sandbox', `--user-data-dir=${userData}`],
    env: { ...process.env, ANTHROPIC_API_KEY: '', CYBERKITTY_BOOK: book, CYBERKITTY_FAKE_WRITER: '1' }
  })
  const win = await el.firstWindow()
  const errors = []
  win.on('pageerror', (e) => errors.push(e.message))
  await win.setViewportSize({ width: 1440, height: 900 })
  await win.waitForSelector('.ck-editor-prose .ck-suggestion')
  await win.waitForTimeout(500)
  await win.screenshot({ path: path.join(shots, 'h0-suggestions.png') })

  const suggestions = marks.filter((m) => m.kind === 'suggested')
  const failures = []
  let probes = 0
  const shown = () => win.evaluate(() => [...document.querySelectorAll('.ck-hover')].map((e) => e.dataset.for))
  // The middle of the first line of an element's text.
  const firstLine = (loc) =>
    loc.evaluate((w) => {
      const r = document.createRange()
      r.selectNodeContents(w)
      const first = [...r.getClientRects()].find((x) => x.width > 2)
      return { x: first.left + first.width / 2, y: first.top + first.height / 2 }
    })
  const caretNow = () =>
    win.evaluate(() => {
      const sel = document.getSelection()
      return sel && sel.anchorNode ? `${document.activeElement?.className}|${sel.anchorNode.textContent?.slice(0, 30)}|${sel.anchorOffset}` : `${document.activeElement?.className}|none`
    })
  const away = async () => {
    await win.mouse.move(120, 450, { steps: 6 })
    for (let i = 0; i < 40 && (await shown()).length; i++) await win.waitForTimeout(50)
    if ((await shown()).length) failures.push('the window did not close once the pointer was away')
  }

  for (const s of suggestions) {
    const pane = s.file === 'prose' ? '.ck-editor-prose' : '.ck-editor-notes'
    const widget = win.locator(`${pane} .ck-suggestion[data-mark-id="${s.id}"]`)
    await widget.scrollIntoViewIfNeeded()
    await win.waitForTimeout(150)
    // Points to rest on: start, middle and end of every line of the proposed words, and of the struck words.
    const points = await win.evaluate(
      ({ pane, id, insert }) => {
        const lines = (el) => {
          const r = document.createRange()
          r.selectNodeContents(el)
          return [...r.getClientRects()].filter((x) => x.width > 2)
        }
        const out = []
        const add = (what, rects) => {
          for (const [i, r] of rects.entries()) {
            const y = r.top + r.height / 2
            out.push({ what: `${what} line ${i + 1} start`, x: r.left + 3, y })
            out.push({ what: `${what} line ${i + 1} middle`, x: r.left + r.width / 2, y })
            out.push({ what: `${what} line ${i + 1} end`, x: r.right - 3, y })
          }
        }
        const w = document.querySelector(`${pane} .ck-suggestion[data-mark-id="${id}"]`)
        if (w) add('proposed', lines(w))
        if (!insert) for (const m of document.querySelectorAll(`${pane} .ck-sug-replace[data-mark-id="${id}"]`)) add('struck', lines(m))
        return out
      },
      { pane, id: s.id, insert: s.insert === 'after' }
    )
    assert.ok(points.length >= 3, `${s.id}: nothing to hover`)
    // Rest on every point; then click a few, after the window opened and before it could.
    const clicks = points.filter((pt) => / line 1 middle$/.test(pt.what) || /proposed line \d+ end$/.test(pt.what))
    const runs = [
      ...points.map((pt) => ({ pt, how: 'resting on' })),
      ...clicks.map((pt) => ({ pt, how: 'clicking (after a rest) on' })),
      ...clicks.map((pt) => ({ pt, how: 'clicking straight away on' })),
      ...clicks.map((pt) => ({ pt, how: 'pressing with a shaky hand on' }))
    ]
    for (const { pt, how } of runs) {
      probes++
      await away()
      await win.mouse.move(pt.x, pt.y, { steps: 10 })
      if (how.startsWith('clicking (after')) await win.waitForTimeout(450)
      const caret = await caretNow()
      if (how.startsWith('clicking')) {
        await win.mouse.down()
        await win.mouse.up()
      }
      if (how.startsWith('pressing')) {
        await win.mouse.down()
        await win.mouse.move(pt.x + 2, pt.y + 1, { steps: 2 })
        await win.mouse.up()
      }
      await win.waitForTimeout(450)
      const open = await shown()
      if (open.length !== 1 || open[0] !== s.id) {
        failures.push(`${s.id} (${s.origin.note}), ${how} the ${pt.what}: ${open.length ? `the window for ${open.join(', ')} opened instead` : 'no window'}`)
        continue
      }
      // The proposed words are not in the file: a press on them must not throw the cursor somewhere else.
      if (how !== 'resting on' && pt.what.startsWith('proposed') && (await caretNow()) !== caret) {
        failures.push(`${s.id} (${s.origin.note}), ${how} the ${pt.what}: the cursor jumped`)
      }
      // To Accept at a hand's pace, then the button must be what is under the pointer.
      const btn = await win.locator(`.ck-hover[data-for="${s.id}"] .ck-hover-btn.accept`).boundingBox()
      const bx = btn.x + btn.width / 2
      const by = btn.y + btn.height / 2
      const dist = Math.hypot(bx - pt.x, by - pt.y)
      await win.mouse.move(bx, by, { steps: Math.max(8, Math.round(dist / 12)) })
      await win.waitForTimeout(120)
      const after = await shown()
      const hit = await win.evaluate(({ x, y, id }) => !!document.elementFromPoint(x, y)?.closest(`.ck-hover[data-for="${id}"] .ck-hover-btn.accept`), { x: bx, y: by, id: s.id })
      if (after.length !== 1 || after[0] !== s.id || !hit) {
        failures.push(`${s.id} (${s.origin.note}), ${how} the ${pt.what}, then to Accept (${Math.round(dist)}px): ${!after.includes(s.id) ? (after.length ? `the window switched to ${after.join(', ')}` : 'the window closed on the way') : 'Accept was not under the pointer'}`)
      }
    }
  }
  await win.screenshot({ path: path.join(shots, 'h1-after-probes.png') })

  // A long rest on the words and then on the window keeps it; so does a change Claude or another
  // program makes elsewhere on the page while it is open.
  {
    const s = suggestions[0]
    const words = win.locator(`.ck-editor-prose .ck-suggestion[data-mark-id="${s.id}"]`)
    await words.scrollIntoViewIfNeeded()
    const at = await firstLine(words)
    await away()
    await win.mouse.move(at.x, at.y, { steps: 10 })
    await win.waitForTimeout(2500)
    if ((await shown())[0] !== s.id) failures.push(`${s.id}: the window went during a long rest on the words (showing: ${(await shown()).join(', ') || 'none'})`)
    const loc = win.locator(`.ck-hover[data-for="${s.id}"] .ck-hover-btn.reject`)
    const btn = (await loc.count()) ? await loc.boundingBox() : null
    if (btn) {
      await win.mouse.move(btn.x + btn.width / 2, btn.y + btn.height / 2, { steps: 12 })
      await win.waitForTimeout(2500)
      if ((await shown())[0] !== s.id) failures.push(`${s.id}: the window went during a long rest on it`)
      fs.writeFileSync(proseFile, fs.readFileSync(proseFile, 'utf8').replace('# Arrival', '# Arrival at night'))
      await win.waitForFunction(() => document.querySelector('.ck-editor-prose .cm-content')?.textContent?.includes('Arrival at night'), null, { timeout: 5000 }).catch(() => failures.push('the change from outside never reached the page'))
      await win.waitForTimeout(300)
      if ((await shown())[0] !== s.id) failures.push(`${s.id}: the window went when the page changed elsewhere`)
    } else failures.push(`${s.id}: no window for the long rest`)
  }

  // Accepting each by click puts its words in the file.
  for (const s of suggestions) {
    const pane = s.file === 'prose' ? '.ck-editor-prose' : '.ck-editor-notes'
    const widget = win.locator(`${pane} .ck-suggestion[data-mark-id="${s.id}"]`)
    await widget.scrollIntoViewIfNeeded()
    await away()
    const box = await firstLine(widget)
    await win.mouse.move(box.x, box.y, { steps: 8 })
    await win.waitForSelector(`.ck-hover[data-for="${s.id}"] .ck-hover-btn.accept`, { timeout: 2000 }).catch(() => undefined)
    const btn = win.locator(`.ck-hover[data-for="${s.id}"] .ck-hover-btn.accept`)
    if (!(await btn.count())) {
      failures.push(`${s.id}: no window to accept from`)
      continue
    }
    const b = await btn.boundingBox()
    await win.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 15 })
    await win.mouse.down()
    await win.mouse.up()
    await win.waitForTimeout(250)
    if (await win.locator(`${pane} .ck-suggestion[data-mark-id="${s.id}"]`).count()) failures.push(`${s.id}: still on the page after Accept`)
  }
  await win.waitForTimeout(900)
  const prose = fs.readFileSync(proseFile, 'utf8')
  const noted = fs.readFileSync(notesFile, 'utf8')
  for (const s of suggestions) {
    const text = s.file === 'prose' ? prose : noted
    if (!text.includes(s.replacement.split('\n')[0])) failures.push(`${s.id}: its words are not in the file after Accept`)
  }
  await win.screenshot({ path: path.join(shots, 'h2-accepted.png') })

  await el.close()
  if (errors.length) failures.push(`page errors: ${errors.join('; ')}`)
  if (failures.length) {
    console.error(`${failures.length} of ${probes} hover probes (and the accepts) failed:\n- ${failures.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`hover ok · ${probes} probes over ${suggestions.length} suggestions · screenshots in ${shots}`)
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
