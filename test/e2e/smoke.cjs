// End-to-end smoke test: launches the built app on a copy of the sample book
// with a stand-in Claude (no API key, no network) and walks through the v1:
// drafting and review, humanize tools, chat suggestions, the bible and
// timeline, alerts, direction pages, a chapter-scale change and its undo,
// history and diagrams.
//
//   npm run build && npm run e2e        (Linux CI: xvfb-run -a npm run e2e)
//
// Needs the `playwright` package; it is not a dependency of the app.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { _electron } = require('playwright')

/** Marks, not spans: one mark can render as several spans. */
async function countMarks(win, kind = 'unreviewed') {
  const ids = await win.locator(`.cm-content .ck-${kind}`).evaluateAll((els) => els.map((e) => e.dataset.markId))
  return new Set(ids).size
}

const app = path.resolve(__dirname, '../..')
const shots = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'ck-shots-'))

;(async () => {
  const book = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-book-'))
  fs.cpSync(path.join(app, 'resources/sample-book'), book, { recursive: true })
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-userdata-'))
  const exports = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-export-'))
  // No key from the environment, so Settings shows only what was saved there.
  const launchEnv = { ...process.env, ANTHROPIC_API_KEY: '', CYBERKITTY_BOOK: book, CYBERKITTY_FAKE_WRITER: '1', CYBERKITTY_EXPORT_DIR: exports }
  const el = await _electron.launch({
    executablePath: require(path.join(app, 'node_modules/electron')),
    args: [app, '--no-sandbox', `--user-data-dir=${userData}`],
    env: launchEnv
  })
  const win = await el.firstWindow()
  const errors = []
  win.on('pageerror', (e) => errors.push(e.message))
  await win.setViewportSize({ width: 1440, height: 900 })
  const waitFor = async (fn, what) => {
    for (let i = 0; i < 100 && !(await fn()); i++) await win.waitForTimeout(100)
    assert.ok(await fn(), what)
  }

  await win.waitForSelector('.ck-editor-notes')
  // At desktop width the rail, page and chat stand side by side at full height, with no drawer controls.
  const railBox = await win.locator('.app > .rail').boundingBox()
  const chatBox = await win.locator('.app > .chat').boundingBox()
  assert.deepEqual([railBox.x, railBox.y, railBox.height], [0, 0, 900], 'the rail fills the left edge')
  assert.deepEqual([chatBox.x + chatBox.width, chatBox.y, chatBox.height], [1440, 0, 900], 'the chat fills the right edge')
  assert.equal(await win.locator('.drawer-buttons').isVisible(), false, 'no drawer buttons at desktop width')
  await win.screenshot({ path: path.join(shots, '1-notes.png') })

  // Draft the whole scene from its notes.
  await win.click('button:has-text("Draft it")')
  await win.waitForSelector('button:has-text("Draft it")', { timeout: 20000 })
  await win.waitForTimeout(600)
  const proseFile = path.join(book, 'manuscript/01-the-harbor/01-arrival.md')
  const drafted = fs.readFileSync(proseFile, 'utf8')
  assert.match(drafted, /^# Arrival\n\n/)
  assert.match(drafted, /You look like your mother/)
  const marks = await countMarks(win)
  assert.ok(marks > 3, `expected unreviewed paragraphs, got ${marks}`)
  assert.ok(await win.locator('.keybar').isVisible(), 'key is visible')
  await win.screenshot({ path: path.join(shots, '2-drafted.png') })

  // Hover shows the floating buttons; Accept clears one mark and moves nothing.
  const target = win.locator('.cm-content .ck-unreviewed').nth(1)
  const before = await win.locator('.cm-content .ck-unreviewed').nth(2).boundingBox()
  // Rest on the start of the paragraph, then travel slowly to the buttons at its end: the window waits.
  const tbox = await target.boundingBox()
  await win.mouse.move(tbox.x + 6, tbox.y + 6)
  await win.waitForSelector('.ck-hover-btn.accept')
  await win.screenshot({ path: path.join(shots, '3-hover.png') })
  assert.equal(await win.locator('.ck-hover-btn.reject').count(), 0, 'no reject on text already in the file')
  const btn = await win.locator('.ck-hover-btn.accept').boundingBox()
  await win.mouse.move(btn.x + btn.width / 2, btn.y + btn.height / 2, { steps: 30 })
  await win.waitForTimeout(300)
  assert.ok(await win.locator('.ck-hover-btn.accept').isVisible(), 'the window stays while the pointer travels to it')
  // A short trip off the shade and back does not lose it either.
  await win.mouse.move(btn.x + btn.width / 2, btn.y + 120, { steps: 5 })
  await win.waitForTimeout(250)
  await win.mouse.move(btn.x + btn.width / 2, btn.y + btn.height / 2, { steps: 5 })
  await win.waitForTimeout(800)
  assert.ok(await win.locator('.ck-hover-btn.accept').isVisible(), 'a moment off the shade keeps the window')
  await win.locator('.ck-hover-btn.accept').click()
  await win.waitForTimeout(300)
  assert.equal(await countMarks(win), marks - 1)
  const after = await win.locator('.cm-content .ck-unreviewed').nth(1).boundingBox()
  assert.equal(Math.round(after.y), Math.round(before.y), 'accepting does not move the page')
  // The window also opens from the blank space just past the end of a shade, and goes once the pointer is well away.
  const lastLine = await win.locator('.cm-content .ck-unreviewed').nth(1).evaluate((el) => {
    const r = [...el.getClientRects()].at(-1)
    return { x: r.right, y: r.top + r.height / 2 }
  })
  await win.mouse.move(lastLine.x + 40, lastLine.y, { steps: 4 })
  await win.waitForSelector('.ck-hover-btn.accept', { timeout: 2000 })
  await win.mouse.move(120, lastLine.y, { steps: 4 })
  await win.waitForTimeout(1400)
  assert.equal(await win.locator('.ck-hover').count(), 0, 'the window goes once the pointer has left')

  // The author's edits inside Claude's paragraph: only the words they typed lose the shade.
  const firstMark = win.locator('.cm-content .ck-unreviewed').first()
  const firstText = await firstMark.textContent()
  await firstMark.click()
  // End steps through wrap points; enough presses reach the paragraph's real end.
  for (let i = 0; i < 8; i++) await win.keyboard.press('End')
  await win.keyboard.type(' Hm.')
  await win.waitForTimeout(600)
  assert.equal(await countMarks(win), marks - 1, 'typing at the end keeps the paragraph Claude’s')
  assert.ok(!(await win.locator('.cm-content .ck-unreviewed').first().textContent()).includes('Hm.'), 'the typed words are unshaded')
  // A word replaced in the middle splits the shade around it.
  const words = firstText.trim().split(/\s+/)
  assert.ok(words.length > 4, `a paragraph with several words: ${firstText}`)
  for (let i = 0; i < 8; i++) await win.keyboard.press('Home')
  for (let i = 0; i < 2; i++) await win.keyboard.press('Control+ArrowRight')
  await win.keyboard.press('Control+Shift+ArrowRight')
  await win.keyboard.type(' quietly')
  await win.waitForTimeout(600)
  const pieces = await win.locator('.ck-editor-prose .cm-line', { hasText: 'quietly' }).locator('.ck-unreviewed').allTextContents()
  assert.equal(await countMarks(win), marks, `the paragraph is two shaded pieces now: ${JSON.stringify(pieces)}`)
  assert.ok(pieces.every((t) => !t.includes('quietly') && !t.includes('Hm.')), `only Claude's words stay shaded: ${JSON.stringify(pieces)}`)
  assert.equal(await win.locator('.ck-hover').count(), 0, 'typing hides the hover window')
  await win.screenshot({ path: path.join(shots, '3b-edit-keeps-shade.png') })
  // Select the paragraph: Accept on the toolbar takes both pieces at once.
  for (let i = 0; i < 8; i++) await win.keyboard.press('Home')
  for (let i = 0; i < 8; i++) await win.keyboard.press('Shift+End')
  await win.waitForSelector('.ck-seltool.accept')
  assert.match(await win.locator('.ck-seltool.accept').textContent(), /^Accept 2$/)
  await win.screenshot({ path: path.join(shots, '3c-accept-selection.png') })
  await win.click('.ck-seltool.accept')
  await win.waitForTimeout(1200)
  assert.equal(await countMarks(win), marks - 2)
  const sidecar = JSON.parse(fs.readFileSync(path.join(book, '.cyberkitty/scenes/01-the-harbor/01-arrival.json'), 'utf8'))
  assert.equal(sidecar.marks.length, marks - 2)

  // An edit from another app is picked up, and the marks heal around it.
  const text = fs.readFileSync(proseFile, 'utf8')
  fs.writeFileSync(proseFile, text.replace('# Arrival\n\n', '# Arrival\n\nA line added in another editor.\n\n'))
  await win.waitForSelector('text=Picked up changes', { timeout: 5000 })
  assert.equal(await countMarks(win), marks - 2)
  await win.screenshot({ path: path.join(shots, '4-external.png') })

  // Accept all, in the key: every shade on the page goes in one step, and undo brings them back.
  assert.match(await win.locator('.keybar-accept').textContent(), new RegExp(`^Accept all ${marks - 2}$`))
  await win.screenshot({ path: path.join(shots, '4b-accept-all.png') })
  await win.click('.keybar-accept')
  await win.waitForTimeout(300)
  assert.equal(await countMarks(win), 0, 'accept all clears the shades')
  assert.equal(await win.locator('.keybar-accept').count(), 0, 'nothing left to accept')
  await win.locator('.ck-editor-prose .cm-content').focus()
  await win.keyboard.press('Control+z')
  await win.waitForTimeout(300)
  assert.equal(await countMarks(win), marks - 2, 'undo brings the shades back')

  // History has snapshots.
  assert.ok(fs.existsSync(path.join(book, '.cyberkitty/history.git/HEAD')))
  const notesFile = path.join(book, 'manuscript/01-the-harbor/01-arrival.notes.md')

  // Humanize: select a sentence, ask for it plainer; it arrives as a suggestion.
  const line = win.locator('.ck-editor-prose .cm-line', { hasText: 'A line added in another editor.' })
  await line.click()
  await win.keyboard.press('Home')
  await win.keyboard.press('Shift+End')
  await win.waitForSelector('.ck-seltools')
  await win.screenshot({ path: path.join(shots, '5-selection-tools.png') })
  await win.click('.ck-seltool:has-text("Plainer")')
  await win.waitForSelector('.ck-suggestion', { timeout: 10000 })
  await win.locator('.ck-editor-prose .ck-sug-replace').hover()
  await win.waitForSelector('.ck-hover-btn.reject')
  await win.screenshot({ path: path.join(shots, '6-suggestion.png') })
  // The design's order on a suggestion: accept, alternatives, chat, reject.
  const order = await win.locator('.ck-hover .ck-hover-btn').evaluateAll((els) => els.map((e) => [...e.classList].find((c) => c !== 'ck-hover-btn')))
  assert.deepEqual(order, ['accept', 'alt', 'chat', 'reject'], `suggestion hover buttons: ${order}`)
  // Picking an alternative to the proposed words accepts it.
  await win.locator('.ck-hover-btn.alt').click()
  await win.waitForSelector('.alt-option')
  await win.locator('.alt-option').first().click()
  await win.waitForTimeout(800)
  assert.match(fs.readFileSync(proseFile, 'utf8'), /A line added in another editor, plainly, again\./)
  assert.equal(await win.locator('.ck-editor-prose .ck-suggestion').count(), 0, 'the suggestion is gone once an alternative is picked')

  // Chat: from a beat in the notes, ask for a suggestion; it lands in the notes.
  await win.locator('.ck-editor-notes .cm-line', { hasText: 'He turns.' }).click()
  await win.fill('.chat-compose textarea', 'Can you suggest a beat after this one?')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.ck-editor-notes .ck-suggestion', { timeout: 10000 })
  await win.waitForSelector('.chat-entry.claude .ck-link', { timeout: 10000 })
  await win.screenshot({ path: path.join(shots, '7-chat-suggestion.png') })
  assert.ok(!fs.readFileSync(notesFile, 'utf8').includes('gull'), 'a suggestion is not in the file')
  // Claude changes its own waiting suggestion in place.
  const chatReplies = await win.locator('.chat-entry.claude').count()
  await win.fill('.chat-compose textarea', 'Can you change your suggestion to something quieter?')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.ck-editor-notes .ck-suggestion:has-text("and stays there")', { timeout: 10000 })
  await waitFor(async () => (await win.locator('.chat-entry.claude').count()) > chatReplies, 'the revise reply')
  assert.equal(await win.locator('.ck-editor-notes .ck-suggestion').count(), 1, 'one suggestion, revised where it was')
  assert.ok(!fs.readFileSync(notesFile, 'utf8').includes('gull'), 'a revised suggestion is still not in the file')
  await win.locator('.ck-editor-notes .ck-suggestion').hover()
  await win.waitForSelector('.ck-hover-btn.accept')
  await win.locator('.ck-hover-btn.accept').click()
  await win.waitForTimeout(800)
  assert.match(fs.readFileSync(notesFile, 'utf8'), /- He turns\.\n- A gull lands on the rail and stays there\./)
  // Claude writes straight into the open notes: in the file at once, shaded unreviewed like a draft.
  await win.locator('.ck-editor-notes .cm-line', { hasText: 'At the shed he has the key out' }).click()
  await win.fill('.chat-compose textarea', 'Add a beat after this one, straight in.')
  await win.keyboard.press('Enter')
  await waitFor(() => fs.readFileSync(notesFile, 'utf8').includes('- The rope is still wet from the crossing.'), 'the written beat is in the file')
  assert.match(fs.readFileSync(notesFile, 'utf8'), /before they reach the door\.\n- The rope is still wet from the crossing\.\n/)
  const written = win.locator('.ck-editor-notes .ck-unreviewed', { hasText: 'still wet from the crossing' })
  await written.waitFor({ timeout: 10000 })
  await win.screenshot({ path: path.join(shots, '7b-written-in.png') })
  await written.hover()
  await win.waitForSelector('.ck-hover-btn.accept')
  const writtenOrder = await win.locator('.ck-hover .ck-hover-btn').evaluateAll((els) => els.map((e) => [...e.classList].find((c) => c !== 'ck-hover-btn')))
  assert.deepEqual(writtenOrder, ['accept', 'chat'], `unreviewed hover buttons in notes: ${writtenOrder}`)
  await win.locator('.ck-hover-btn.accept').click()
  await waitFor(async () => (await win.locator('.ck-editor-notes .ck-unreviewed', { hasText: 'still wet' }).count()) === 0, 'accepting the written beat unshades it')
  assert.match(fs.readFileSync(notesFile, 'utf8'), /- The rope is still wet from the crossing\.\n/)

  // The bible and timeline fill in from the text.
  await win.click('.rail-row:has-text("Story bible")')
  await win.click('button:has-text("Update from the text")')
  await win.waitForSelector('.bible-entry', { timeout: 10000 })
  // The bible is plain Markdown too.
  const bibleFiles = fs.readdirSync(path.join(book, 'bible'))
  assert.ok(bibleFiles.length > 0, 'the bible has Markdown files')
  assert.match(fs.readFileSync(path.join(book, 'bible', bibleFiles[0]), 'utf8'), /^# .+\n\n## .+\n\n- /)
  await win.screenshot({ path: path.join(shots, '8-bible.png') })
  await win.click('.rail-row:has-text("Timeline")')
  await win.waitForSelector('.timeline-list li')

  // Alerts: a todo in book order.
  await win.click('.rail-row:has-text("Alerts")')
  await win.fill('.todo-add input', 'Plant the key in chapter 1')
  await win.click('.todo-add button')
  await win.waitForSelector('.alert-card:has-text("Plant the key")')
  await win.screenshot({ path: path.join(shots, '9-alerts.png') })
  await win.click('.alert-card:has-text("Plant the key") button:has-text("Done")')
  await win.waitForSelector('.alert-card:has-text("Plant the key")', { state: 'detached' })

  // A direction page is a plain Markdown file.
  await win.click('.rail-row:has-text("Characters")')
  await win.locator('.ck-editor-page .cm-content').click()
  await win.keyboard.press('Control+End')
  await win.keyboard.type('\n\n## Tomas\n\nKeeps the keys.')
  await win.waitForTimeout(900)
  assert.match(fs.readFileSync(path.join(book, 'characters.md'), 'utf8'), /## Tomas\n\nKeeps the keys\./)

  // A chapter-scale change: spec, rewrite, review, merge, undo.
  await win.click('.rail-chapter-title')
  await win.waitForSelector('.scene-card')
  await win.screenshot({ path: path.join(shots, '10-chapter.png') })
  const original = fs.readFileSync(proseFile, 'utf8')
  await win.fill('.chapter-side textarea', 'Make Tomas warmer.')
  await win.click('button:has-text("Propose a change")')
  await win.waitForSelector('button:has-text("Approve and rewrite")', { timeout: 10000 })
  await win.click('button:has-text("Approve and rewrite")')
  await win.waitForSelector('button:has-text("Merge into the book")', { timeout: 20000 })
  await win.screenshot({ path: path.join(shots, '11-change-review.png') })
  await win.click('button:has-text("Accept all")')
  await win.click('button:has-text("Merge into the book")')
  await win.waitForSelector('button:has-text("Undo the whole change")', { timeout: 10000 })
  assert.notEqual(fs.readFileSync(proseFile, 'utf8'), original, 'the merge changed the scene')
  // Through accept all: rewrites of the author's paragraphs land as updated, new paragraphs as unreviewed.
  const merged = JSON.parse(fs.readFileSync(path.join(book, '.cyberkitty/scenes/01-the-harbor/01-arrival.json'), 'utf8')).marks.filter((m) => m.origin.source === 'change')
  const gull = merged.find((m) => m.anchor.quote.includes('gull'))
  assert.equal(gull && gull.kind, 'unreviewed', 'a new paragraph lands as unreviewed')
  assert.ok(merged.some((m) => m.kind === 'updated' && m.acceptedText), 'a rewritten paragraph lands as updated with what it replaced')
  await win.click('button:has-text("Undo the whole change")')
  await win.waitForTimeout(800)
  assert.equal(fs.readFileSync(proseFile, 'utf8'), original, 'undo restored the scene')

  // History and diagrams.
  await win.click('.rail-row:has-text("History")')
  await win.waitForSelector('.history-list li')
  await win.click('.rail-row:has-text("Maps and diagrams")')
  await win.fill('.todo-add input', 'a map of the harbor')
  await win.click('button:has-text("Draw")')
  await win.waitForSelector('.diagram img')
  await win.screenshot({ path: path.join(shots, '12-diagrams.png') })

  // The File menu: a new scene in the current chapter, then closing the book.
  const menuClick = (label) =>
    el.evaluate(({ Menu }, label) => {
      const find = (items) => {
        for (const it of items) {
          if (it.label === label) return it
          const sub = it.submenu && find(it.submenu.items)
          if (sub) return sub
        }
        return null
      }
      find(Menu.getApplicationMenu().items).click()
    }, label)
  // Leaving a scene mid-draft: the rest of the draft still lands in its file, once, and marked.
  const shedFile = path.join(book, 'manuscript/01-the-harbor/02-the-customs-shed.md')
  const slow = (ms) => el.evaluate((_e, ms) => (process.env.CYBERKITTY_FAKE_DELAY_MS = String(ms)), ms)
  await slow(80)
  await win.click('.rail-row:has-text("The Customs Shed")')
  await win.waitForSelector('.ck-editor-notes')
  await win.click('button:has-text("Draft it")')
  await win.waitForFunction(() => document.querySelector('.pane-prose .cm-content')?.textContent.includes('Inside'))
  await win.click('.rail-row:has-text("Timeline")')
  const shedHas = (s) => fs.existsSync(shedFile) && fs.readFileSync(shedFile, 'utf8').includes(s)
  await waitFor(() => shedHas('whose leaving he means'), `the draft finished in the file after leaving the scene: ${fs.existsSync(shedFile) ? JSON.stringify(fs.readFileSync(shedFile, 'utf8')) : 'no file'}`)
  await win.waitForTimeout(400)
  const shed = fs.readFileSync(shedFile, 'utf8')
  assert.equal(shed.split('Tomas makes tea').length, 2, 'each beat drafted once')
  assert.match(shed, /^# The Customs Shed\n\nThe old customs shed, now Tomas's workshop\. Same evening\.\n\nInside: nets/)
  await win.click('.rail-row:has-text("The Customs Shed")')
  await win.waitForSelector('.pane-prose .cm-content .ck-unreviewed')
  assert.equal(await win.locator('.pane-prose .cm-content .ck-unreviewed').evaluateAll((els) => new Set(els.map((e) => e.dataset.markId)).size), 4)

  // Typing above the draft while it streams does not split it.
  await win.locator('.pane-prose .cm-line', { hasText: 'whose leaving he means' }).click()
  await win.keyboard.press('End')
  await win.click('button:has-text("Draft it")')
  await win.waitForFunction(() => (document.querySelector('.pane-prose .cm-content')?.textContent.match(/Inside: nets/g) ?? []).length === 2)
  await win.locator('.pane-prose .cm-line', { hasText: 'Inside: nets' }).first().click()
  await win.keyboard.press('Home')
  await win.keyboard.type('Rain. ')
  await win.waitForSelector('button:has-text("Draft it")', { timeout: 20000 })
  await slow(5)
  await win.waitForTimeout(800)
  const again = fs.readFileSync(shedFile, 'utf8')
  assert.match(again, /Rain\. Inside: nets/)
  assert.match(again, /He says the house is "as she left it" and she can't tell whose leaving he means\.\n\nThe old customs shed[^\n]*\n\nInside: nets[^\n]*\n\nTomas makes tea[^\n]*\n\nHe says the house[^\n]*whose leaving he means\.\n?$/)

  // Notes: one in the Notes section, moved in among the scenes, turned into a scene and back.
  await win.click('.rail-notes .rail-new')
  await win.fill('.rail-notes .rail-input', 'Ferry timetable')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.crumb-current:has-text("Ferry timetable")')
  await win.locator('.single-pane .cm-content').click()
  await win.keyboard.press('Control+End')
  await win.keyboard.type('Two boats a day, none on Sundays.')
  await win.waitForTimeout(800)
  assert.match(fs.readFileSync(path.join(book, 'notes/ferry-timetable.md'), 'utf8'), /^# Ferry timetable\n\nTwo boats a day/)
  assert.ok(await win.locator('.rail-notes .rail-note:has-text("Ferry timetable")').isVisible(), 'the note is in the rail under Notes')
  await win.selectOption('.note-move', JSON.stringify({ where: 'manuscript', chapterId: 'manuscript/01-the-harbor', after: 'manuscript/01-the-harbor/01-arrival' }))
  const woven = path.join(book, 'manuscript/01-the-harbor/01n-ferry-timetable.note.md')
  await waitFor(() => fs.existsSync(woven), 'the note moved in among the scenes')
  assert.ok(!fs.existsSync(path.join(book, 'notes/ferry-timetable.md')))
  await win.waitForSelector('.rail-manuscript .rail-note.indent:has-text("Ferry timetable")')
  const railOrder = await win.locator('.rail-manuscript .rail-row.indent').allTextContents()
  assert.ok(railOrder[0].startsWith('Arrival') && railOrder[1].startsWith('Ferry timetable') && railOrder[2].startsWith('The Customs Shed'), `note in its place: ${railOrder.join(' | ')}`)
  await win.screenshot({ path: path.join(shots, '13-note.png') })
  await win.click('button:has-text("Turn into a scene")')
  await win.waitForSelector('.pane-notes .cm-content:has-text("Two boats a day")')
  assert.ok(fs.existsSync(path.join(book, 'manuscript/01-the-harbor/01n-ferry-timetable.notes.md')), 'the note is now a scene')
  await win.click('button:has-text("Turn into a note")')
  await win.waitForSelector('.crumb-current:has-text("Ferry timetable")')
  await waitFor(() => fs.existsSync(woven), 'the scene is a note again')
  await win.click('.rail-chapter-title')
  await win.waitForSelector('.note-card:has-text("Ferry timetable")')
  await win.screenshot({ path: path.join(shots, '14-chapter-with-note.png') })

  // Find a voice: an author with no samples picks between passages, and the
  // result lands on the style page, unreviewed.
  const stylePath = path.join(book, 'style.md')
  fs.writeFileSync(stylePath, '# Style\n\n## Samples\n\n## Description\n\n## Ban list\n\n- the weight of\n')
  await win.waitForTimeout(400)
  await win.click('.rail-row:has-text("Style")')
  await win.click('.notice button:has-text("find a voice")')
  await win.fill('#voice-touchstones', 'Le Guin')
  await win.click('button:has-text("Start")')
  await win.waitForSelector('.voice-passage')
  await win.screenshot({ path: path.join(shots, '21-find-a-voice.png') })
  await win.locator('.voice-text').nth(0).fill('The ferry was late. Gulls first.')
  await win.locator('.voice-passage button:has-text("This one")').nth(0).click()
  await win.waitForSelector('.voice-history li')
  for (let i = 0; i < 2; i++) {
    await win.waitForSelector('.voice-passage button:has-text("This one"):not([disabled])')
    await win.locator('.voice-passage button:has-text("This one")').nth(1).click()
    await win.waitForSelector(`.voice-history li:nth-child(${i + 2})`)
  }
  await win.waitForSelector('button:has-text("Write my style page"):not([disabled])')
  await win.screenshot({ path: path.join(shots, '22-find-a-voice-picks.png') })
  await win.click('button:has-text("Write my style page")')
  await win.waitForSelector('.crumb-current:has-text("Style")')
  await win.waitForSelector('.cm-content .ck-unreviewed')
  const styled = fs.readFileSync(stylePath, 'utf8')
  assert.match(styled, /## Description\n\nShort sentences, mostly\. Plain words\./)
  assert.match(styled, /## Reference passages\n\n[^\n]+\n\nThe ferry was late\. Gulls first\./, 'the author’s edited pick is the reference')
  assert.match(styled, /- gossamer/)
  assert.equal(await win.locator('.notice:has-text("No samples or description yet")').count(), 0)
  await win.screenshot({ path: path.join(shots, '23-style-from-voice.png') })
  assert.ok(fs.readFileSync(path.join(book, '.cyberkitty/corrections.jsonl'), 'utf8').includes('Gulls first.'), 'the edit is a correction')

  // Style samples are pages of their own: one made from the style page, listed there and under Style in the rail.
  await win.waitForSelector('.samples-panel')
  await win.click('.samples-new')
  await win.waitForSelector('.crumb-current:has-text("New sample")')
  await win.locator('.single-pane .cm-content').click()
  await win.keyboard.press('Control+End')
  await win.keyboard.type('The tide went out and took the jetty with it.')
  const samplePath = path.join(book, 'style/new-sample.md')
  await waitFor(() => fs.existsSync(samplePath) && fs.readFileSync(samplePath, 'utf8').includes('took the jetty'), 'the sample is a file of its own')
  await win.waitForSelector('.rail-sample:has-text("New sample")')
  await win.click('.crumb-parent:has-text("Style")')
  await win.waitForSelector('.sample-card:has-text("New sample")')
  // Samples still written on the page move out into pages of their own.
  fs.writeFileSync(stylePath, fs.readFileSync(stylePath, 'utf8').replace('## Samples\n\n', '## Samples\n\n### Rain\n\nIt rained all week.\n\n'))
  await win.waitForSelector('.samples-move', { timeout: 10000 })
  await win.screenshot({ path: path.join(shots, '23b-style-samples.png') })
  await win.click('.samples-move')
  await win.waitForSelector('.crumb-current:has-text("Rain")')
  assert.match(fs.readFileSync(path.join(book, 'style/rain.md'), 'utf8'), /^# Rain\n\nIt rained all week\.\n$/)
  assert.ok(!fs.readFileSync(stylePath, 'utf8').includes('It rained all week.'), 'the style page no longer holds the moved sample')
  assert.match(fs.readFileSync(stylePath, 'utf8'), /## Description\n\nShort sentences, mostly\./)

  await win.click('.rail-chapter-title')
  await menuClick('New Scene…')
  await win.fill('.modal input', 'The Letter')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.rail-row.current:has-text("The Letter")')
  assert.ok(fs.existsSync(path.join(book, 'manuscript/01-the-harbor/03-the-letter.notes.md')))
  await menuClick('New Chapter…')
  await win.fill('.modal input', 'The Island')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.rail-chapter.current:has-text("The Island")')

  // Folders in the Notes section, at any depth; a note made in one lands in it on disk.
  await win.locator('.rail-notes .rail-new', { hasText: 'New folder' }).click()
  await win.fill('.rail-notes .rail-input', 'Research')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.crumb-current:has-text("Research")')
  await win.click('button:has-text("New folder here")')
  await win.fill('input[aria-label="New folder here"]', 'Places')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.crumb-current:has-text("Places")')
  await win.click('button:has-text("New note here")')
  await win.fill('input[aria-label="New note here"]', 'The harbour')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.crumb-current:has-text("The harbour")')
  await win.locator('.single-pane .cm-content').click()
  await win.keyboard.press('Control+End')
  await win.keyboard.type('Stone quay, one crane.')
  const harbour = path.join(book, 'notes/Research/Places/the-harbour.md')
  await waitFor(() => fs.existsSync(harbour) && fs.readFileSync(harbour, 'utf8').includes('one crane'), 'the note is in its folder on disk')
  await win.waitForSelector('.rail-notes .rail-folder .rail-folder .rail-note:has-text("The harbour")')
  await win.screenshot({ path: path.join(shots, '15-notes-folders.png') })
  // Move Places up to the top of the Notes section; its note goes with it.
  await win.locator('.rail-notes .rail-folder-title', { hasText: 'Places' }).click()
  await win.selectOption('.note-move[aria-label="Move this folder"]', JSON.stringify('notes'))
  const moved = path.join(book, 'notes/Places/the-harbour.md')
  await waitFor(() => fs.existsSync(moved), 'the folder moved with its note')
  assert.ok(!fs.existsSync(path.join(book, 'notes/Research/Places')))
  assert.match(fs.readFileSync(moved, 'utf8'), /one crane/)
  await win.waitForSelector('.page-hint:has-text("notes/Places")')
  // Drag to move: the note goes into Research by dropping it on the folder.
  await win
    .locator('.rail-notes .rail-note', { hasText: 'The harbour' })
    .dragTo(win.locator('.rail-notes .rail-folder-row', { hasText: 'Research' }))
  const dragged = path.join(book, 'notes/Research/the-harbour.md')
  await waitFor(() => fs.existsSync(dragged), 'the dragged note moved into the folder')
  assert.match(fs.readFileSync(dragged, 'utf8'), /one crane/)
  // A section folds from its heading, and unfolds again.
  await win.click('.rail-notes .rail-heading-toggle')
  assert.equal(await win.locator('.rail-notes .rail-note').count(), 0, 'the Notes section folds')
  await win.click('.rail-notes .rail-heading-toggle')
  await win.waitForSelector('.rail-notes .rail-notebook')
  // The manuscript comes before the notes in the rail.
  const headings = await win.locator('.rail-heading-toggle').allTextContents()
  assert.deepEqual(headings.map((h) => h.trim()), ['Direction', 'Manuscript', 'Notes', 'Book'])

  // A part: a folder of chapters. The Island moves into it, files and all.
  await win.locator('.rail-manuscript .rail-new', { hasText: 'New part' }).click()
  await win.fill('.rail-manuscript .rail-input', 'Part Two')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.crumb-current:has-text("Part Two")')
  const partId = 'manuscript/03-part-two'
  assert.equal(fs.readFileSync(path.join(book, partId, 'part.md'), 'utf8'), '# Part Two\n')
  await win.locator('.rail-manuscript .rail-chapter-title', { hasText: 'The Island' }).click()
  await win.selectOption('.note-move[aria-label="Move this chapter"]', JSON.stringify({ parent: partId, after: null }))
  await waitFor(() => fs.existsSync(path.join(book, partId, '01-the-island/chapter.md')), 'the chapter folder moved into the part')
  assert.ok(!fs.existsSync(path.join(book, 'manuscript/02-the-island')))
  await win.waitForSelector('.rail-part .rail-chapter.current:has-text("The Island")')
  await win.waitForSelector('.crumbs:has-text("Part Two")')
  await win.locator('.rail-part-row .rail-folder-title').click()
  await win.waitForSelector('.scene-card:has-text("The Island")')
  await win.screenshot({ path: path.join(shots, '16-part.png') })
  // Drag a scene to the top of its chapter: its files go with it, and the rail shows the new order.
  const firstScene = win.locator('.rail-manuscript .rail-row.indent').first()
  const letterRow = win.locator('.rail-manuscript .rail-row.indent', { hasText: 'The Letter' })
  await letterRow.dragTo(firstScene, { targetPosition: { x: 20, y: 2 } })
  await waitFor(() => !fs.existsSync(path.join(book, 'manuscript/01-the-harbor/03-the-letter.notes.md')), 'the scene was moved')
  const harborFiles = fs.readdirSync(path.join(book, 'manuscript/01-the-harbor')).filter((f) => f.endsWith('.notes.md')).sort()
  assert.match(harborFiles[0], /-the-letter\.notes\.md$/, `the letter is first now: ${harborFiles}`)
  await win.waitForSelector('.rail-manuscript .rail-row.indent >> nth=0 >> text=The Letter')
  await win.screenshot({ path: path.join(shots, '16b-dragged-scene.png') })

  // The web: the planner searches, says so in the chat, and lists the pages it used.
  await win.fill('.chat-compose textarea', 'Can you search the web for ferry timetables in the 1920s?')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.chat-activity:has-text("searched the web")', { timeout: 10000 })
  await win.waitForSelector('.chat-sources a:has-text("Ferry timetables")', { timeout: 10000 })
  await win.screenshot({ path: path.join(shots, '17-web-sources.png') })
  const savedChat = JSON.parse(fs.readFileSync(path.join(book, '.cyberkitty/chat.json'), 'utf8'))
  const withSources = savedChat.filter((e) => e.sources && e.sources.length)
  assert.equal(withSources.at(-1)?.sources[0].url, 'https://example.com/ferry-timetables', 'the sources are kept with the reply')

  // Claude's notebook: first in the Notes group. Asked to remember something, Claude writes it there
  // directly; the rail shows a dot, the line is shaded updated until seen, and leaving the page clears it.
  assert.equal(fs.readFileSync(path.join(book, 'notebook.md'), 'utf8').split('\n')[0], '# Claude’s notebook')
  assert.equal(await win.locator('.rail-notes .rail-row').first().textContent(), 'Claude’s notebook')
  await win.fill('.chat-compose textarea', 'Please remember that I like short replies in the chat.')
  await win.keyboard.press('Enter')
  await win.waitForSelector('.chat-activity:has-text("wrote in its notebook")', { timeout: 10000 })
  await win.waitForSelector('.chat-entry.claude:has-text("my notebook")', { timeout: 10000 })
  assert.match(fs.readFileSync(path.join(book, 'notebook.md'), 'utf8'), /## How we work\n\n- I like short replies in the chat\.\n/)
  await win.waitForSelector('.rail-notebook .rail-dot')
  await win.locator('.chat-activity .ck-link').first().click()
  await win.waitForSelector('.crumb-current:has-text("Claude’s notebook")')
  await win.waitForSelector('.single-pane .cm-content .ck-updated:has-text("I like short replies")')
  await win.keyboard.press('Control+End')
  await win.waitForTimeout(200)
  await win.screenshot({ path: path.join(shots, '18-notebook.png') })
  // The author's own line, typed on the page, is theirs.
  await win.locator('.single-pane .cm-content').click()
  await win.keyboard.press('Control+End')
  await win.keyboard.press('Enter')
  await win.keyboard.type('- Never suggest a prologue.')
  await waitFor(() => fs.readFileSync(path.join(book, 'notebook.md'), 'utf8').includes('Never suggest a prologue.'), 'the author’s line is saved')
  await win.click('.rail-row:has-text("Timeline")')
  await win.waitForSelector('.rail-notebook .rail-dot', { state: 'detached' })
  const nbSidecar = JSON.parse(fs.readFileSync(path.join(book, '.cyberkitty/docs/notebook.md.json'), 'utf8'))
  assert.equal(nbSidecar.marks.filter((m) => m.kind === 'updated').length, 0, 'seen: the shade is gone')

  // The key: saved through Settings. Whether it stays is checked after a restart, below.
  await win.click('.rail-foot .rail-row:has-text("Settings")')
  await win.fill('input[aria-label="Anthropic API key"]', 'sk-ant-e2e-test-key-WXYZ')
  await win.click('button:has-text("Save key")')
  await win.waitForSelector('[data-testid="key-status"] .mono:has-text("WXYZ")')
  const keyLine = await win.locator('[data-testid="key-status"]').textContent()
  const keychain = keyLine.includes('is saved on this computer')
  assert.ok(keychain || keyLine.includes('until CyberKitty closes'), `key status: ${keyLine}`)
  await win.screenshot({ path: path.join(shots, '19-key-saved.png') })
  // Export: the manuscript, the notes and the bible, each as one Markdown file.
  await menuClick('Manuscript…')
  await menuClick('Notes and Planning…')
  await menuClick('Story Bible…')
  await win.waitForTimeout(800)
  const exported = fs.readdirSync(exports).sort()
  assert.equal(exported.length, 3, `three exports, got ${exported.join(', ')}`)
  const manuscript = fs.readFileSync(path.join(exports, exported.find((f) => f.endsWith('manuscript.md'))), 'utf8')
  assert.match(manuscript, /## The Harbor\n\n/)
  assert.ok(!manuscript.includes('- He turns.'), 'no notes in the manuscript')
  const planning = fs.readFileSync(path.join(exports, exported.find((f) => f.endsWith('notes and planning.md'))), 'utf8')
  assert.match(planning, /- A gull lands on the rail/)
  assert.match(planning, /### Note: Ferry timetable\n\nTwo boats a day/)
  assert.ok(!manuscript.includes('Two boats a day'), 'notes stay out of the manuscript')

  await win.click('.rail-book-actions button:has-text("Close")')
  await win.waitForSelector('.welcome-card button:has-text("New book")')

  // The event log saw each kind of thing the author did, in order.
  const log = fs.readFileSync(path.join(book, '.cyberkitty/log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).text)
  const expected = [
    'The author pressed Draft it',
    'The author asked the writer for a plainer version',
    'The writer suggested in the prose',
    'The author did not take a suggestion',
    'The author wrote in the chat',
    'The planner suggested in the notes',
    'The author accepted a suggestion in the notes',
    'New todo',
    'marked done by the author',
    'The author merged the chapter change',
    'The author undid the chapter change',
    'The author started Find a voice',
    'In Find a voice, round 1 (sentence rhythm), the author picked',
    'The author had Claude write the style page from their picks',
    'New document: the notes of “The Letter”'
  ]
  let at = -1
  for (const want of expected) {
    const i = log.findIndex((t, j) => j > at && t.includes(want))
    assert.ok(i > at, `event log is missing, or has out of order: ${want}`)
    at = i
  }

  assert.deepEqual(errors, [])
  await el.close()

  // Start again with the same app data: a key the keychain saved is still there.
  const el2 = await _electron.launch({
    executablePath: require(path.join(app, 'node_modules/electron')),
    args: [app, '--no-sandbox', `--user-data-dir=${userData}`],
    env: { ...launchEnv }
  })
  const win2 = await el2.firstWindow()
  await win2.setViewportSize({ width: 1440, height: 900 })
  await win2.waitForSelector('.rail-foot')
  await win2.click('.rail-foot .rail-row:has-text("Settings")')
  await win2.waitForSelector('[data-testid="key-status"]')
  const keyAfter = await win2.locator('[data-testid="key-status"]').textContent()
  if (keychain) assert.match(keyAfter, /A key ending in …WXYZ is saved on this computer/)
  else assert.match(keyAfter, /No key yet/)
  await win2.screenshot({ path: path.join(shots, '20-key-after-restart.png') })
  await el2.close()
  console.log(keychain ? 'the key was kept across a restart' : 'no keychain on this machine: the key was kept for the session only, and said so')
  console.log(`e2e ok · screenshots in ${shots}`)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
