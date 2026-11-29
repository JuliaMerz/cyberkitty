# CyberKitty

Write a novel with Claude, in your own voice.

CyberKitty is a desktop app for writing fiction with Claude one scene at a time. Your book is a folder of plain Markdown files on your computer, you bring your own Anthropic API key, and nothing leaves your machine except the text sent to Anthropic.

> This is v2, a rebuild. The 2023 prototype is kept in [`legacy-v1/`](legacy-v1/) for reference.

## What v1 does

**Writing a scene**
- Notes for scratch work: a Notes section in the rail, with folders inside folders, and notes you can place anywhere among the chapters and scenes. They are never part of the book (no word counts, no bible facts, no alerts, not in the manuscript export); Claude reads them as your scratch work and can start one when you ask it to keep something. A note in a chapter can become a scene.
- Chapters and scenes in the left rail. Group chapters in parts (folders of chapters, which can nest); move a chapter in or out from its chapter page and its scenes, review state and links go with it. A scene is two Markdown files side by side: its notes (the scratchpad) and its prose. An Obsidian-style live-preview editor; Markdown syntax fades until the cursor is on it.
- **Draft it**: the writer drafts from your notes and your style page, streamed into the prose file. Select notes to draft only those beats, or put the cursor on a `[bracketed gap]`. Quoted lines in the notes are pinned and used word for word.
- Everything Claude wrote is shaded **unreviewed**, per paragraph. Hover a shade for small buttons: Accept, other ways to say the sentence, talk about it in chat. Typing in a paragraph also makes it yours.
- Select any text for the toolbar: Comment (attach it to chat), Plainer, Shorter, Rougher, More concrete, Like my samples, Alternatives. Rewrites arrive as **suggestions**: the old words struck, the new ones dashed and paler, Accept or Reject on hover.
- Phrases on the style page's ban list, and common AI tells, are underlined as **tells**. Your rewrites of Claude's paragraphs are logged and fed back to the writer as examples.
- Optional ghost text suggests the next sentence as you write (Settings; Tab takes it).

**Talking it through**
- One chat for the whole book, beside every page. It knows the page, paragraph and selection you are on. Claude acts on the page only through suggestions, and never writes prose itself: it briefs the writer. Links in its replies go to the passage, wearing that passage's mark.
- Claude can make chapters and scenes when you ask, and bring prose you pasted into the chat into a new scene word for word. It can search the web and read pages (Settings can turn this off); what it looked up shows in the chat, with its sources under the reply.
- Claude keeps a notebook, `notebook.md`, first in the Notes group: how you like to work, what you decided and why, open questions, and what it is holding. It writes there directly and every Claude reads it; new lines are shaded until you have looked, and your edits stick.
- The conversation is saved in the book folder and carries on after a restart: the newer turns word for word, older ones as a running summary, and Claude can search every turn and everything that happened.

**The book around the scene**
- Direction pages: summary, theme, tropes, characters and arcs, outline, style. Plain Markdown files at the top of the book folder.
- Chapter pages: what the chapter is for, its scenes with summaries Claude keeps up to date, and chapter-scale changes: Claude writes a change spec you edit and approve, the writer rewrites, and you review paragraph diffs before anything merges. The whole change is one undo.
- Story bible and timeline, filled in from the text as your work settles, with a link to the words behind every fact. Correct anything and it sticks. The bible is plain Markdown in `bible/`, so you can also edit it in any editor. Plan entries by hand in `bible.md`. Claude's own ideas wait as unreviewed until you keep or dismiss them.
- Alerts: when you leave a chapter or pause, Claude reads the whole book and files what no longer fits, quoting both sides. Fix either side and the alert closes itself. Also: outline entries the writing has left behind, scenes written before a direction page changed, todos, and passages of yours proposed as style samples.
- Maps and diagrams drawn from the bible. Import Markdown files as scenes. Export the manuscript, the notes and planning, or the bible as one Markdown file each (File > Export as Markdown). History with restore points.
- A File menu for new books, chapters and scenes (Ctrl+Shift+N, Ctrl+Alt+N, Ctrl+N), opening and closing books, import and settings.

**Underneath**
- Review state lives in self-healing sidecars under `.cyberkitty/`. Edit the Markdown anywhere and the marks find their way back.
- Hidden history in `.cyberkitty/history.git`; your own git is untouched.
- Settings: API key (OS keychain; Settings says whether it is saved and stays after a restart), web search on or off, model and effort per kind of work, daily spending cap for background work, how much Claude volunteers, pause lengths.

Not built yet: voice. See [docs/PLAN.md](docs/PLAN.md).

The plan for the next slices is in [docs/PLAN.md](docs/PLAN.md), and the reasoning behind technical choices is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## A book on disk

```
book.md                                        # Title
summary.md theme.md tropes.md characters.md outline.md   direction pages
style.md                                       the style page, read by every writing prompt
bible.md                                       planned bible entries, by hand
notebook.md                                    Claude's notebook: its working notes, open to you
bible/characters.md events.md movements.md places.md world.md   the story bible, kept from the text; edit freely
manuscript/01-the-harbor/chapter.md            # The Harbor
manuscript/01-the-harbor/01-arrival.md         prose only
manuscript/01-the-harbor/01-arrival.notes.md   the scratchpad
manuscript/01-the-harbor/01n-smells.note.md    a note of yours between two scenes; never part of the book
manuscript/02-part-two/part.md                 # Part Two   (a part: a folder of chapter folders)
manuscript/02-part-two/01-the-island/          a chapter in that part
notes/ferry-timetable.md                       the Notes section: any Markdown files
notes/Research/Places/the-harbour.md           and folders, at any depth
.cyberkitty/                                   sidecars, chat, alerts and history; safe to delete (you lose review state and the bible's links to its sources, never words)
```

## Development

Requires Node 22.

`npm install` fetches the Electron binary itself, even where npm skips Electron's own install step (npm 11 can on a fresh install). If the download fails behind a proxy or antivirus, run `node node_modules/electron/install.js`, and if that fails too, set `ELECTRON_MIRROR=https://github.com/electron/electron/releases/download/` and retry.

```
npm install
npm run dev          # run the app with hot reload
npm test             # unit tests
npm run typecheck
npm run build && npm run e2e   # end-to-end smoke test (needs the playwright package; on Linux use xvfb-run)
```

`CYBERKITTY_FAKE_WRITER=1` swaps in a stand-in for every Claude call, so the whole app runs without a key. `CYBERKITTY_BOOK=/path/to/book` opens a book at launch.

## Releases

Push a tag such as `v0.1.0`. GitHub Actions builds macOS, Windows and Linux installers and attaches them to a draft GitHub Release. Builds are unsigned for now: on macOS, right-click the app and choose Open the first time.
