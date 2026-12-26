// End-to-end: Claude arranging files into a book, with the stand-in Claude
// (its plain plan, no network). Imports a Word manuscript into a new book from
// the welcome screen, then opens a folder that holds a book one folder down,
// arranges it, and puts it back.
//
//   npm run build && xvfb-run -a node test/e2e/arrange.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { _electron } = require('playwright')
const JSZip = require('jszip')

const app = path.resolve(__dirname, '../..')
const shots = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'ck-shots-'))

async function wordFile(file, chapters) {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/_rels/document.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
  zip.file('word/styles.xml', '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>')
  const p = (t, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`
  const body = chapters.map(([title, paras]) => p(title, 'Heading1') + paras.map((x) => p(x)).join('')).join('')
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`)
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }))
}

;(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-arrange-e2e-'))
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-userdata-'))
  const docx = path.join(work, 'The Hollow Library.docx')
  await wordFile(docx, [
    ['Chapter One: The Letter', ['The letter came on a Tuesday, which was the first wrong thing about it.', 'Mara read it twice at the kitchen table and then once more on the stairs.']],
    ['Chapter Two: Admissions', ['The college stood where the map said a lake should be.', 'Nobody at the gate asked her name. They already knew it.']],
    ['Chapter Three: The Stacks', ['Below the reading room the shelves went down further than the building went up.']]
  ])
  const newBook = path.join(work, 'books', 'The Hollow Library')

  const el = await _electron.launch({
    executablePath: require(path.join(app, 'node_modules/electron')),
    args: [app, '--no-sandbox', `--user-data-dir=${userData}`],
    env: { ...process.env, ANTHROPIC_API_KEY: '', CYBERKITTY_FAKE_WRITER: '1' }
  })
  const win = await el.firstWindow()
  const errors = []
  win.on('pageerror', (e) => errors.push(e.message))
  await win.setViewportSize({ width: 1440, height: 900 })
  await win.waitForSelector('.welcome')

  // Import a Word manuscript from the welcome screen.
  await el.evaluate(({ dialog }, a) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [a.docx] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: a.newBook })
  }, { docx, newBook })
  await win.screenshot({ path: path.join(shots, 'arrange-0-welcome.png') })
  await win.click('button:has-text("Import a manuscript")')
  await win.waitForSelector('.arrange button:has-text("Do it")')
  assert.match(await win.locator('.arrange-tree').innerText(), /Chapter One: The Letter[\s\S]*Chapter Three: The Stacks/)
  assert.ok(!fs.existsSync(newBook), 'nothing is made before Do it')
  await win.click('.arrange-steps summary')
  await win.screenshot({ path: path.join(shots, 'arrange-1-import-plan.png') })
  await win.click('.arrange button:has-text("Do it")')
  await win.waitForSelector('.arrange button:has-text("Start writing")')
  assert.ok(fs.existsSync(path.join(newBook, 'manuscript/01-chapter-one-the-letter/chapter.md')))
  assert.ok(fs.existsSync(docx), 'the Word file stays where it was')
  await win.click('.arrange button:has-text("Start writing")')
  await win.waitForSelector('.rail')
  assert.match(await win.locator('.rail').innerText(), /The Letter/)
  await win.screenshot({ path: path.join(shots, 'arrange-2-imported-book.png') })

  // A folder that holds a book one folder down, as a zip leaves it.
  const messy = path.join(work, 'DarkAcademia (from OneDrive)')
  fs.cpSync(path.join(app, 'resources/sample-book'), path.join(messy, 'DarkAcademia'), { recursive: true })
  fs.writeFileSync(path.join(messy, 'DarkAcademia', 'cover sketch.png'), 'png')
  fs.writeFileSync(path.join(messy, 'DarkAcademia/manuscript/01-the-harbor/01-arrival.md'), '# Arrival\n\nThe ferry was late, and the harbor smelled of diesel and rain.\n')
  await el.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })
    dialog.showMessageBox = async () => ({ response: 0 })
  }, messy)
  await win.evaluate(() => window.ck.openBookDialog())
  await win.waitForSelector('.arrange button:has-text("Do it")')
  assert.match(await win.locator('.arrange-talk').innerText(), /one folder down/)
  await win.screenshot({ path: path.join(shots, 'arrange-3-repair-plan.png') })
  await win.fill('.arrange-answer', 'Keep the cover sketch with the notes, please.')
  await win.click('.arrange button:has-text("Send")')
  await win.waitForSelector('.arrange button:has-text("Do it")')
  await win.click('.arrange button:has-text("Do it")')
  await win.waitForSelector('.arrange button:has-text("Put it back")')
  assert.ok(fs.existsSync(path.join(messy, 'manuscript')))
  await win.screenshot({ path: path.join(shots, 'arrange-4-repaired.png') })
  await win.click('.arrange button:has-text("Put it back")')
  await win.waitForSelector('.arrange-done:has-text("Put back")')
  assert.ok(!fs.existsSync(path.join(messy, 'manuscript')))
  assert.ok(fs.existsSync(path.join(messy, 'DarkAcademia/manuscript')))
  await win.click('.arrange button:has-text("Close")')
  await win.waitForSelector('.welcome')

  assert.deepEqual(errors, [])
  await el.close()
  console.log(`arrange e2e ok · screenshots in ${shots}`)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
