// The planner: one long-lived session per book that does everything that is
// thinking. It keeps the whole book in cached context and receives the
// author's chat, comments and edits as events appended to the same session.
// It acts through tools; any tool that touches the author's words produces a
// suggestion, never a direct write, and it never writes prose for the book
// itself: it briefs the writer.

import type { BetaContentBlockParam, BetaMessageParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { z } from 'zod'
import { makeAnchor, paragraphs, resolveAnchor } from '@shared/anchors'
import { CYBERKITTY_BRIEFING } from '@shared/briefing'
import { linkFor } from '@shared/links'
import { isSampleId } from '@shared/types'
import type { BibleType, ChatEntry, DocRef, MarkRecord, PageName, PassageRef, Place, SceneFile, WebSource } from '@shared/types'
import { agentTurn, describeError, isAbort, isBadRequest, isWebDisabled, webTools, type SystemBlocks, type WebUse } from './gateway'
import { foldChat, pendingChat, searchChat } from './chatmemory'
import { editNotebook, NOTEBOOK_REF } from './notebook'
import { reviewStateText } from './context'
import { closeBatch, eventsSince, lastSeq, logEvent, renderBatches } from './eventlog'
import { bookContextFor, COLD_MS } from './snapshot'
import { loadSettings } from './settings'
import { addMarks, flushUi, newId, requireBook, send } from './state'
import { checkPlanning, findSuggestion, reviseSuggestion, withdrawSuggestion, writeInDoc } from './pagewrite'
import { isNoteId } from './project'
import { chatStore } from './stores'
import { locate, suggest } from './suggest'
import { rewrite, runDraft } from './writer'
import { addIdea } from './bible'
import { addTodo, fileAlert } from './alerts'
import { proposeChange } from './changes'
import { drawDiagram } from './diagrams'

const PAGES: PageName[] = ['book.md', 'summary.md', 'theme.md', 'tropes.md', 'characters.md', 'outline.md', 'style.md', 'bible.md', 'notebook.md']

export const PLANNER_INSTRUCTIONS = `You are the planner, in the chat.

What you have:
- Below is a snapshot of the whole book: the style page, direction pages, the bible, the outline, chapter intents, scene summaries, notes and prose with their ids, each document's review state, open alerts, the conversation so far and the latest actions. It was frozen a while ago so it can stay cached. After it comes the history since: everything that happened, oldest first, including the author's edits, each giving the changed paragraphs as they now read and what they replaced. The author keeps working while you talk, so each of their messages starts with what happened since your last reply (your own replies, tool actions and suggestions are left out; you know those, and you hear what the author did with your suggestions). The newest version of a paragraph is the one that counts, and read_doc gives you any document's current text.
- Each message carries the author's place (page, paragraph under the cursor, selection) and any passages they attached.
- Your tools act on the page as described in the guide above. Quote text exactly as it appears when a tool needs a quote; tool results hand back ck: links to what you made, which you can put in your reply.

How the division of work is set up:
- Planning text (direction pages, the outline, chapter intents, scene notes, the style page, bible.md, the author's notes) can take your own words directly. There are two ways in. write_in_doc puts them in the file at once, shaded unreviewed, the way a draft arrives; suggest_edit and suggest_insert hold them beside the text, dashed, and the file changes only when the author accepts. Either way, a change to the author's own words reaches them as a suggestion: write_in_doc turns one into a suggestion by itself. start_note starts a new note in the Notes section, for something the author asks to keep. create_chapter and create_scene make new chapters and scenes, with planning text of yours in them if you give it.
- A suggestion of yours that is still waiting is not in the file, so a quote of its words finds nothing there; revise_suggestion and withdraw_suggestion reach it instead, and the author sees it change or go where it sits.
- Everything you put on a page reaches the author as a proposal, because of how it is shown: dashed or shaded, with Accept beside it (and Reject, on a suggestion). The mark carries the tentativeness, so the words can be the line you think the page should have, stated as plainly as the author's own lines around it. If you are unsure, or it was your idea and not theirs, that belongs in the suggestion's note or in your reply; inside the text it would stay in their file after they accept.
- Prose for the book goes through the writer, which carries the author's style page and their past corrections. You give it a brief with rewrite_prose or draft_prose: what the passage must do, the beats, the facts that matter, pinned lines, what to avoid. The one other way prose reaches the page is the author's own: prose they pasted into the chat can go into a new scene word for word with create_scene's prose_from_chat.
- Your notebook (notebook.md) is yours: write_notebook writes there directly, and every Claude working on this book reads it. The guide says how it works.
- Web search and web fetch, when you have them, run inside your reply; the author sees each search as a line in the chat and the pages you used listed under your reply.
- Authors differ in how much they want Claude to lead. Some want proposals on every page; some want a quiet second reader. Read what this author asks for and how they respond to what you offer, and follow their lead.

When you write in the chat, ck: links let the author click straight to what you mean, and the app's mark names (unreviewed, updated, suggested, conflict) mean the same thing to them as in the key.`

const HELP_LEVEL: Record<string, string> = {
  quiet: 'The author set Settings to say they want Claude to volunteer little: answer what they ask, and raise only clear problems unprompted.',
  some: 'The author left Settings at the middle setting for how much Claude volunteers.',
  lots: 'The author set Settings to say they want Claude to volunteer a lot: what could happen next, texture and staging, connections to arcs and later chapters, craft opportunities, first passes on thin pages.'
}

// ---- Tools -----------------------------------------------------------------

const docSchema = {
  type: 'object',
  description: 'Which document: a scene file (scene_id and file), a chapter intent (chapter_id), a book page (page), or a note or style sample (note_id, its path as in the snapshot).',
  properties: {
    scene_id: { type: 'string' },
    file: { type: 'string', enum: ['notes', 'prose'] },
    chapter_id: { type: 'string' },
    page: { type: 'string', enum: PAGES },
    note_id: { type: 'string' }
  }
}

const zDoc = z.object({
  scene_id: z.string().optional(),
  file: z.enum(['notes', 'prose']).optional(),
  chapter_id: z.string().optional(),
  page: z.enum(PAGES as [PageName, ...PageName[]]).optional(),
  note_id: z.string().optional()
})

function toRef(d: z.infer<typeof zDoc>): DocRef {
  if (d.note_id) {
    if (!isNoteId(d.note_id) && !isSampleId(d.note_id)) throw new Error(`${d.note_id} is not a note. Notes are under notes/, or end in .note.md in the manuscript; style samples are style/….md.`)
    return { kind: 'note', id: d.note_id }
  }
  if (d.scene_id) return { kind: 'scene', sceneId: d.scene_id, file: (d.file ?? 'notes') as SceneFile }
  if (d.chapter_id) return { kind: 'chapter', chapterId: d.chapter_id }
  if (d.page) return { kind: 'page', name: d.page }
  throw new Error('Name a document: scene_id with file, chapter_id, page, or note_id.')
}

export const TOOLS: BetaToolUnion[] = [
  {
    name: 'read_doc',
    description: 'Read the current text of a document, followed by its review state when it has any (Claude’s words not reviewed yet, suggestions waiting for the author). Use it before quoting anything that may have changed since the snapshot.',
    input_schema: { type: 'object', properties: { doc: docSchema }, required: ['doc'] }
  },
  {
    name: 'suggest_edit',
    description: 'Suggest replacing an exact quote in scene notes, a chapter intent, a book page or a note with new text. Not for prose: use rewrite_prose.',
    input_schema: {
      type: 'object',
      properties: { doc: docSchema, quote: { type: 'string' }, replacement: { type: 'string' }, note: { type: 'string', description: 'Why, in a few words. Shown on hover.' } },
      required: ['doc', 'quote', 'replacement', 'note']
    }
  },
  {
    name: 'suggest_insert',
    description: 'Suggest new lines after an exact quote (or at the end when after_quote is empty) in scene notes, a chapter intent, a book page or a note. Use for proposed beats, outline entries, page sections. Not for prose: use draft_prose.',
    input_schema: {
      type: 'object',
      properties: { doc: docSchema, after_quote: { type: 'string' }, text: { type: 'string' }, note: { type: 'string' } },
      required: ['doc', 'after_quote', 'text', 'note']
    }
  },
  {
    name: 'write_in_doc',
    description:
      'Write your own words straight into planning text: scene notes, a chapter intent, a book page or a note. The edits go in order, as one write. add puts new lines after the paragraph that holds after_quote (right after that line, when both it and the new line are list items), or at the end when after_quote is empty. rewrite replaces an exact quote with text; remove takes an exact quote out. What you add is in the file at once, shaded unreviewed, the way a draft arrives: the author keeps it with Accept, or edits or deletes it like any text. Rewriting or removing words that are all your own unreviewed ones also happens at once, and their shade follows them. A rewrite or removal that touches any of the author’s words (anything not shaded as yours) goes in as a suggestion over those words instead, and the result says so. Not for prose (rewrite_prose, draft_prose) or your notebook (write_notebook).',
    input_schema: {
      type: 'object',
      properties: {
        doc: docSchema,
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['add', 'rewrite', 'remove'] },
              after_quote: { type: 'string', description: 'For add: words of the paragraph or line to add after, quoted exactly. Empty for the end.' },
              quote: { type: 'string', description: 'For rewrite and remove: the words to change, quoted exactly as they read now.' },
              text: { type: 'string', description: 'For add and rewrite: the new words, as Markdown.' }
            },
            required: ['op']
          }
        }
      },
      required: ['doc', 'edits']
    }
  },
  {
    name: 'revise_suggestion',
    description:
      'Change a suggestion of yours that is still waiting for the author (a review state line “Suggested …, waiting for the author”). Its words are not in the file, so the other tools cannot find them; name it here by quoting some of its proposed words (or, failing that, the words it would replace). It keeps its place, and the author sees the new words where the old ones were. In planning text give the new words as replacement. In prose give a brief instead, and the writer rewrites the suggestion’s words in the author’s style.',
    input_schema: {
      type: 'object',
      properties: {
        doc: docSchema,
        suggestion: { type: 'string', description: 'Some of the suggestion’s proposed words, as they read in the review state.' },
        replacement: { type: 'string', description: 'Planning text: the suggestion’s new words.' },
        brief: { type: 'string', description: 'Prose: what the writer should change in the suggestion, as notes.' },
        note: { type: 'string', description: 'Why, in a few words. Shown on hover in place of the old note.' }
      },
      required: ['doc', 'suggestion']
    }
  },
  {
    name: 'withdraw_suggestion',
    description:
      'Take back a suggestion of yours that is still waiting for the author: it disappears from the page and the file stays as it is. Name it by quoting some of its proposed words (or, failing that, the words it would replace). The history records that you withdrew it, not that the author turned it down.',
    input_schema: {
      type: 'object',
      properties: { doc: docSchema, suggestion: { type: 'string' }, why: { type: 'string', description: 'A few words for the history.' } },
      required: ['doc', 'suggestion']
    }
  },
  {
    name: 'rewrite_prose',
    description: 'Have the writer rewrite an exact span of a scene’s prose in the author’s style, following your brief. The result is a suggestion.',
    input_schema: {
      type: 'object',
      properties: { scene_id: { type: 'string' }, quote: { type: 'string' }, brief: { type: 'string', description: 'What should change and why, as notes. No sentences.' } },
      required: ['scene_id', 'quote', 'brief']
    }
  },
  {
    name: 'draft_prose',
    description: 'Have the writer draft new prose for a scene from beats and a brief, placed after an exact quote of the prose (or at the end when after_quote is empty). The result is a suggestion.',
    input_schema: {
      type: 'object',
      properties: { scene_id: { type: 'string' }, after_quote: { type: 'string' }, beats: { type: 'string' }, brief: { type: 'string' } },
      required: ['scene_id', 'after_quote', 'beats', 'brief']
    }
  },
  {
    name: 'start_note',
    description:
      'Start a new note in the Notes section, holding your text. It shows in the rail under Notes, and the text is shaded unreviewed, like any of Claude’s words, until the author reviews it. Returns a link to it.',
    input_schema: {
      type: 'object',
      properties: { title: { type: 'string' }, text: { type: 'string', description: 'The note’s Markdown, without a title heading.' } },
      required: ['title', 'text']
    }
  },
  {
    name: 'create_chapter',
    description:
      'Make a new chapter: a folder in the manuscript with its chapter page (chapter.md) holding the intent you give, shaded unreviewed. It goes at the end of the manuscript, or of a part, or after the chapter, part or note you name. Returns its id and a link.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        intent: { type: 'string', description: 'What the chapter is for, as Markdown, without a title heading. May be empty.' },
        part_id: { type: 'string', description: 'The part to put it in, by id. Leave out for the top of the manuscript.' },
        after_id: { type: 'string', description: 'Put it right after this chapter, part or note, in the same folder. Leave out to put it last.' }
      },
      required: ['title']
    }
  },
  {
    name: 'create_scene',
    description:
      'Make a new scene in a chapter, at the end or after the scene or note you name. Its notes (beats, planning) take your words, shaded unreviewed. Its prose starts empty, unless the author pasted prose of their own into the chat and asked you to bring it in: then give prose_from_chat, and the scene gets exactly the author’s words from their message, unshaded, because they are the author’s. To write new prose, make the scene, then use draft_prose.',
    input_schema: {
      type: 'object',
      properties: {
        chapter_id: { type: 'string' },
        title: { type: 'string' },
        after_id: { type: 'string', description: 'Put it right after this scene or note in the chapter. Leave out to put it last.' },
        notes: { type: 'string', description: 'The scene’s notes as Markdown, without a title heading. May be empty.' },
        prose_from_chat: {
          type: 'object',
          description: 'A span of one of the author’s own chat messages to use as the scene’s prose, word for word: from the passage that starts with these words to the one that ends with those.',
          properties: { starts_with: { type: 'string' }, ends_with: { type: 'string' } },
          required: ['starts_with', 'ends_with']
        }
      },
      required: ['chapter_id', 'title']
    }
  },
  {
    name: 'search_chat',
    description:
      'Search everything the author and you have said in the chat, in every session since the book began, and the book’s history of actions and edits, for words. The snapshot carries only a summary of older conversation; this finds the turns themselves.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Words to look for.' } }, required: ['query'] }
  },
  {
    name: 'write_notebook',
    description:
      'Write in your notebook (notebook.md, “Claude’s notebook” in the rail): add an entry under a heading, rewrite one of your lines, or remove one. Your own lines change at once, shaded for the author until they have looked; a line the author wrote or changed takes your change as a suggestion instead. Several edits go in as one write.',
    input_schema: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['add', 'rewrite', 'remove'] },
              heading: { type: 'string', description: 'For add: the heading to put the entry under, as it reads on the page. A heading that is not there yet is added at the end.' },
              line: { type: 'string', description: 'For rewrite and remove: the line as it reads in the notebook now.' },
              text: { type: 'string', description: 'For add and rewrite: the entry, one line. It becomes a bullet unless it is one already.' }
            },
            required: ['op']
          }
        }
      },
      required: ['edits']
    }
  },
  {
    name: 'add_bible_idea',
    description: 'Propose a fact the story could have that the text does not say yet. It appears in the bible as unreviewed until the author keeps or dismisses it.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['character', 'event', 'movement', 'place', 'world'] },
        subject: { type: 'string' },
        text: { type: 'string' },
        why: { type: 'string' }
      },
      required: ['type', 'subject', 'text', 'why']
    }
  },
  {
    name: 'file_alert',
    description: 'File a problem for the alerts page: a contradiction, a timeline impossibility, a scene that no longer fits the direction, or a loose thread. Quote both sides exactly.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['continuity', 'timeline', 'direction', 'thread'] },
        title: { type: 'string' },
        explanation: { type: 'string' },
        fix: { type: 'string' },
        sides: { type: 'array', items: { type: 'object', properties: { doc: docSchema, quote: { type: 'string' } }, required: ['doc', 'quote'] } }
      },
      required: ['kind', 'title', 'explanation', 'sides']
    }
  },
  {
    name: 'add_todo',
    description: 'Add a plain todo to the alerts page, e.g. "plant the knife in chapter 3".',
    input_schema: { type: 'object', properties: { text: { type: 'string' }, scene_id: { type: 'string' } }, required: ['text'] }
  },
  {
    name: 'propose_change_spec',
    description: 'Start a chapter-scale change: writes a change spec (goal, what changes scene by scene, what must not change, effects elsewhere) that the author edits and approves before anything is rewritten.',
    input_schema: { type: 'object', properties: { chapter_id: { type: 'string' }, request: { type: 'string', description: 'The change the author wants, with what you learned in conversation.' } }, required: ['chapter_id', 'request'] }
  },
  {
    name: 'draw_diagram',
    description: 'Draw a diagram from the bible: a map, floor plan, family tree or relationship web.',
    input_schema: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] }
  }
]

/** A tool's result; `logged` when the tool wrote its own event (the notebook does, in full). */
type ToolOut = { text: string; activity?: string; logged?: boolean }

/** One planner tool call. Exported for tests. */
export async function runTool(name: string, raw: unknown, chatId: string, signal: AbortSignal): Promise<ToolOut> {
  const input = (raw ?? {}) as Record<string, unknown>
  switch (name) {
    case 'read_doc': {
      const ref = toRef(zDoc.parse(input.doc))
      const doc = await requireBook().readDoc(ref)
      if (doc.text === null) return { text: '(this document does not exist yet)' }
      const review = reviewStateText(doc.marks)
      return { text: review ? `${doc.text}\n\n${review}` : doc.text }
    }
    case 'suggest_edit':
    case 'suggest_insert': {
      const p = z
        .object({ doc: zDoc, quote: z.string().optional(), after_quote: z.string().optional(), replacement: z.string().optional(), text: z.string().optional(), note: z.string().default('') })
        .parse(input)
      const ref = toRef(p.doc)
      checkPlanning(ref)
      const insert = name === 'suggest_insert'
      const quote = insert ? (p.after_quote ?? '') : (p.quote ?? '')
      const replacement = insert ? (p.text ?? '') : (p.replacement ?? '')
      const rec = await suggest({ ref, quote, replacement, insert: insert ? 'after' : undefined, note: p.note, source: 'chat', chatId })
      return { text: `Suggested. Link: ${linkFor(ref, rec.anchor.quote.slice(0, 60))}`, activity: `suggested ${insert ? 'an addition' : 'an edit'} in ${await label(ref)}` }
    }
    case 'write_in_doc': {
      const edit = z.discriminatedUnion('op', [
        z.object({ op: z.literal('add'), after_quote: z.string().default(''), text: z.string() }),
        z.object({ op: z.literal('rewrite'), quote: z.string(), text: z.string() }),
        z.object({ op: z.literal('remove'), quote: z.string() })
      ])
      const p = z.object({ doc: zDoc, edits: z.array(edit).min(1) }).parse(input)
      const ref = toRef(p.doc)
      checkPlanning(ref)
      const where = await label(ref)
      const out = await writeInDoc(ref, p.edits, { chatId, label: where })
      const activity = [out.written ? `wrote in ${where}` : '', out.suggested ? `suggested ${out.suggested === 1 ? 'a change' : `${out.suggested} changes`} to your words in ${where}` : ''].filter(Boolean).join('; ')
      return { text: `${out.report.join('\n')}\nLink: ${linkFor(ref)}`, activity: activity || undefined, logged: true }
    }
    case 'revise_suggestion': {
      const p = z.object({ doc: zDoc, suggestion: z.string(), replacement: z.string().optional(), brief: z.string().optional(), note: z.string().optional() }).parse(input)
      const ref = toRef(p.doc)
      await flushUi()
      const doc = await requireBook().readDoc(ref)
      const rec = findSuggestion(doc.marks, p.suggestion)
      let replacement: string
      if (ref.kind === 'scene' && ref.file === 'prose') {
        if (!p.brief?.trim()) throw new Error('A suggestion in prose is revised by the writer: give a brief saying what should change.')
        const text = doc.text ?? ''
        const at = resolveAnchor(text, rec.anchor) ?? { from: rec.anchor.offset, to: rec.anchor.offset }
        // The passage as it would read with the suggestion taken, so the writer rewrites it in place.
        const context =
          rec.insert === 'after'
            ? `${text.slice(Math.max(0, at.to - 1500), at.to)}\n\n${rec.replacement}${text.slice(at.to, at.to + 1500)}`
            : `${text.slice(Math.max(0, at.from - 1500), at.from)}${rec.replacement}${text.slice(at.to, at.to + 1500)}`
        replacement = await rewrite({ ref, quote: rec.replacement ?? '', context, instruction: 'Follow the brief.', brief: p.brief }, 'writer')
      } else {
        if (p.replacement === undefined) throw new Error('Give the suggestion’s new words as replacement.')
        replacement = p.replacement
      }
      const where = await label(ref)
      const next = await reviseSuggestion(ref, rec, replacement, where, p.note, chatId)
      return { text: `Revised. It waits for the author where it was. Link: ${linkFor(ref, next.anchor.quote.slice(0, 60))}`, activity: `revised its suggestion in ${where}`, logged: true }
    }
    case 'withdraw_suggestion': {
      const p = z.object({ doc: zDoc, suggestion: z.string(), why: z.string().optional() }).parse(input)
      const ref = toRef(p.doc)
      const where = await label(ref)
      const rec = await withdrawSuggestion(ref, p.suggestion, where, p.why)
      return { text: `Withdrawn: “${(rec.replacement ?? '').slice(0, 80)}” is no longer on the page, and the file is as it was.`, activity: `withdrew its suggestion in ${where}`, logged: true }
    }
    case 'rewrite_prose': {
      const p = z.object({ scene_id: z.string(), quote: z.string(), brief: z.string() }).parse(input)
      const ref: DocRef = { kind: 'scene', sceneId: p.scene_id, file: 'prose' }
      const text = (await requireBook().readDoc(ref)).text ?? ''
      const at = locate(text, p.quote)
      if (!at) throw new Error(`Could not find that quote in ${p.scene_id}. Read it again and quote it exactly.`)
      const context = text.slice(Math.max(0, at.from - 1500), Math.min(text.length, at.to + 1500))
      const replacement = await rewrite({ ref, quote: text.slice(at.from, at.to), context, instruction: 'Follow the brief.', brief: p.brief }, 'writer')
      const rec = await suggest({ ref, quote: text.slice(at.from, at.to), replacement, note: 'rewrite from chat', source: 'rewrite', chatId })
      return { text: `The writer's rewrite is on the page as a suggestion. Link: ${linkFor(ref, rec.anchor.quote.slice(0, 60))}`, activity: `the writer rewrote a passage in ${await label(ref)}` }
    }
    case 'draft_prose': {
      const p = z.object({ scene_id: z.string(), after_quote: z.string(), beats: z.string(), brief: z.string() }).parse(input)
      const ref: DocRef = { kind: 'scene', sceneId: p.scene_id, file: 'prose' }
      const text = (await requireBook().readDoc(ref)).text ?? ''
      const at = p.after_quote ? locate(text, p.after_quote) : null
      const cut = at ? text.indexOf('\n\n', at.to) : -1
      const split = at ? (cut === -1 ? text.length : cut) : text.length
      const lane = (await loadSettings()).lanes.writer
      const res = await runDraft({ sceneId: p.scene_id, beats: p.beats, proseBefore: text.slice(0, split), proseAfter: text.slice(split) }, lane, signal, () => undefined, p.brief)
      if (!res.ok || !res.text) throw new Error(res.error ?? 'The writer returned nothing.')
      const anchorQuote = at ? text.slice(at.from, at.to) : ''
      const rec = await suggest({ ref, quote: anchorQuote, replacement: res.text, insert: 'after', note: 'drafted from chat', source: 'rewrite', chatId })
      return { text: `The writer's draft is on the page as a suggestion. Link: ${linkFor(ref, rec.anchor.quote.slice(0, 60))}`, activity: `the writer drafted a passage in ${await label(ref)}` }
    }
    case 'start_note': {
      const p = z.object({ title: z.string().min(1), text: z.string() }).parse(input)
      const b = requireBook()
      const body = `${p.text.trim()}\n`
      const id = await b.createNote(p.title.trim(), { where: 'notes' }, body)
      const ref: DocRef = { kind: 'note', id }
      const text = (await b.readDoc(ref)).text ?? ''
      const at = new Date().toISOString()
      const start = text.length - body.length
      const marks: MarkRecord[] = paragraphs(text)
        .filter((x) => x.from >= start && x.text.trim())
        .map((x) => ({ id: newId('m'), kind: 'unreviewed', file: 'prose', anchor: makeAnchor(text, x.from, x.to), origin: { source: 'chat', note: 'written in the chat', at, chatId } }))
      await addMarks(ref, marks)
      return { text: `Started the note “${p.title.trim()}” (${id}). Link: ${linkFor(ref)}`, activity: `started a note: ${p.title.trim()}` }
    }
    case 'create_chapter': {
      const p = z.object({ title: z.string().min(1), intent: z.string().optional(), part_id: z.string().optional(), after_id: z.string().optional() }).parse(input)
      const b = requireBook()
      const parent = p.part_id || 'manuscript'
      const id = await b.createChapter(p.title.trim(), { parent, ...(p.after_id ? { after: p.after_id } : {}) })
      const ref: DocRef = { kind: 'chapter', chapterId: id }
      if (p.intent?.trim()) await writeAsClaudes(ref, `# ${p.title.trim()}\n\n`, p.intent, chatId)
      return { text: `Made the chapter “${p.title.trim()}” (${id}). Link: ${linkFor(ref)}`, activity: `made a chapter: ${p.title.trim()}` }
    }
    case 'create_scene': {
      const p = z
        .object({
          chapter_id: z.string(),
          title: z.string().min(1),
          after_id: z.string().optional(),
          notes: z.string().optional(),
          prose_from_chat: z.object({ starts_with: z.string().min(1), ends_with: z.string().min(1) }).optional()
        })
        .parse(input)
      const b = requireBook()
      const title = p.title.trim()
      const prose = p.prose_from_chat ? await authorsProse(p.prose_from_chat.starts_with, p.prose_from_chat.ends_with) : undefined
      const sceneId = await b.createScene(p.chapter_id, title, `# ${title}\n\n`, prose === undefined ? undefined : `# ${title}\n\n${prose}\n`, p.after_id ?? undefined)
      const notesRef: DocRef = { kind: 'scene', sceneId, file: 'notes' }
      if (p.notes?.trim()) await writeAsClaudes(notesRef, `# ${title}\n\n`, p.notes, chatId)
      const words = prose ? prose.split(/\s+/).filter(Boolean).length : 0
      return {
        text: `Made the scene “${title}” (${sceneId})${prose ? `, with ${words} words of the author’s prose from their message` : ''}. Link: ${linkFor({ kind: 'scene', sceneId, file: prose ? 'prose' : 'notes' })}`,
        activity: prose ? `brought in your prose as a new scene: ${title}` : `made a scene: ${title}`
      }
    }
    case 'search_chat': {
      const p = z.object({ query: z.string() }).parse(input)
      return { text: await searchChat(p.query) }
    }
    case 'write_notebook': {
      const edit = z.discriminatedUnion('op', [
        z.object({ op: z.literal('add'), heading: z.string().default('What I am holding'), text: z.string() }),
        z.object({ op: z.literal('rewrite'), line: z.string(), text: z.string() }),
        z.object({ op: z.literal('remove'), line: z.string() })
      ])
      const p = z.object({ edits: z.array(edit).min(1) }).parse(input)
      const out = await editNotebook(p.edits, { source: 'chat', chatId })
      return { text: `${out.report.join('\n')}\nLink: ${linkFor(NOTEBOOK_REF)}`, activity: out.activity || undefined, logged: true }
    }
    case 'add_bible_idea': {
      const p = z.object({ type: z.enum(['character', 'event', 'movement', 'place', 'world']), subject: z.string(), text: z.string(), why: z.string() }).parse(input)
      const e = await addIdea(p.type as BibleType, p.subject, p.text, p.why, chatId)
      return { text: `Added as an unreviewed idea. Link: ${linkFor({ kind: 'bible', id: e.id })}`, activity: `added a bible idea about ${p.subject}` }
    }
    case 'file_alert': {
      const p = z
        .object({ kind: z.enum(['continuity', 'timeline', 'direction', 'thread']), title: z.string(), explanation: z.string(), fix: z.string().optional(), sides: z.array(z.object({ doc: zDoc, quote: z.string() })) })
        .parse(input)
      const sides = p.sides.map((s) => ({ ref: toRef(s.doc), quote: s.quote }))
      if (sides.some((s) => s.ref.kind === 'page' && s.ref.name === 'notebook.md')) throw new Error('Alerts are for the book itself. Your notebook is working notes, not part of the book, so it cannot be one side of an alert.')
      if (sides.some((s) => s.ref.kind === 'note')) throw new Error('Alerts are for the book itself. A note is the author’s scratch work and is allowed to be wrong or to disagree with the book, so it cannot be one side of an alert; mention it in the chat instead.')
      const a = await fileAlert({ kind: p.kind, title: p.title, explanation: p.explanation, fix: p.fix, sides })
      return a ? { text: `Filed. Link: ${linkFor({ kind: 'alert', id: a.id })}`, activity: `filed an alert: ${p.title}` } : { text: 'Not filed: the quotes were not found in the text, or the author dismissed this exact pair before.' }
    }
    case 'add_todo': {
      const p = z.object({ text: z.string(), scene_id: z.string().optional() }).parse(input)
      const a = await addTodo(p.text, p.scene_id)
      return { text: `Added. Link: ${linkFor({ kind: 'alert', id: a.id })}`, activity: `added a todo` }
    }
    case 'propose_change_spec': {
      const p = z.object({ chapter_id: z.string(), request: z.string() }).parse(input)
      const c = await proposeChange(p.chapter_id, p.request)
      return { text: `Change spec drafted for the author to edit and approve. Link: ${linkFor({ kind: 'change', id: c.id })}`, activity: `drafted a change spec: ${c.title}` }
    }
    case 'draw_diagram': {
      const p = z.object({ request: z.string() }).parse(input)
      const d = await drawDiagram(p.request)
      return { text: `Drawn: ${d.title}. It is on the Diagrams page.`, activity: `drew a diagram: ${d.title}` }
    }
    default:
      throw new Error(`Unknown tool ${name}`)
  }
}

async function label(ref: DocRef): Promise<string> {
  if (ref.kind === 'page') return ref.name.replace(/\.md$/, '')
  if (ref.kind === 'chapter') return (await requireBook().tree()).chapters.find((c) => c.id === ref.chapterId)?.title ?? 'the chapter'
  if (ref.kind === 'note') return `the ${isSampleId(ref.id) ? 'style sample' : 'note'} “${(await requireBook().readNote(ref.id))?.title ?? ref.id}”`
  const s = (await requireBook().scenes()).find((x) => x.id === ref.sceneId)
  return `${s?.title ?? 'the scene'} ${ref.file}`
}

/** Write a new document's body as Claude's words: every paragraph after the heading is shaded unreviewed. */
async function writeAsClaudes(ref: DocRef, heading: string, body: string, chatId: string): Promise<void> {
  const b = requireBook()
  const text = `${heading}${body.trim()}\n`
  await b.writeDoc(ref, text)
  const at = new Date().toISOString()
  const file = ref.kind === 'scene' ? ref.file : 'prose'
  const marks: MarkRecord[] = paragraphs(text)
    .filter((x) => x.from >= heading.length && x.text.trim())
    .map((x) => ({ id: newId('m'), kind: 'unreviewed', file, anchor: makeAnchor(text, x.from, x.to), origin: { source: 'chat', note: 'written in the chat', at, chatId } }))
  await addMarks(ref, marks)
}

/**
 * Prose the author pasted into the chat, found in their own messages (newest
 * first) from the passage that starts with `start` to the one that ends with
 * `end`, word for word as they wrote it.
 */
export async function authorsProse(start: string, end: string): Promise<string> {
  // Exact, apart from quote styles (same length either way, so offsets hold).
  const norm = (t: string): string => t.replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
  const s = norm(start.trim())
  const e = norm(end.trim())
  const mine = (await chatStore.read()).filter((x) => x.role === 'author').reverse()
  const count = (t: string, q: string, from = 0): number => {
    let n = 0
    for (let i = t.indexOf(q, from); i !== -1; i = t.indexOf(q, i + 1)) n++
    return n
  }
  for (const m of mine) {
    const text = norm(m.text)
    const from = text.indexOf(s)
    if (from === -1) continue
    // Both ends must be unambiguous, so a passage is never cut short or run into the next one.
    if (count(text, s) > 1) throw new Error(`“${start.trim()}” occurs more than once in that message. Give more of the opening words, enough to occur once.`)
    const at = text.indexOf(e, from + s.length - Math.min(s.length, e.length))
    if (at === -1) continue
    if (count(text, e, from) > 1) throw new Error(`“${end.trim()}” occurs more than once after the start. Give more of the closing words, enough to occur once after the start.`)
    return m.text.slice(from, at + e.length).trim()
  }
  throw new Error('That passage is not in the author’s messages word for word. Prose from the chat must be the author’s own pasted text; quote its first and last words exactly, or make the scene without prose and use draft_prose.')
}

// ---- Session --------------------------------------------------------------

interface Session {
  system: SystemBlocks
  messages: BetaMessageParam[]
  /** The last event in the log the planner has been told about. */
  seenSeq: number
  /** When the session last called Claude; past COLD_MS its cache has expired anyway. */
  lastAt: number
  /** Prompt size of the first request, and of the latest one. */
  baseTokens: number
  lastTokens: number
  /** What the author saw of a reply they stopped, to tell the planner next time. */
  stopped?: string
  /** The tools for this session: fixed for its life, since they head the cached prompt. */
  tools: BetaToolUnion[]
  /** Whether the session has web search and fetch. */
  web: boolean
}

let session: Session | null = null
let running: AbortController | null = null
let queue: Promise<void> = Promise.resolve()

/** Conversation past this many tokens beyond the book starts a new session (the frozen book is reused while warm). */
const MAX_CONVERSATION_TOKENS = 100_000
/** What happened since the last message is sent in full up to this size, and as headlines past it. */
const INLINE_HISTORY_CHARS = 40_000

export function resetPlanner(): void {
  running?.abort()
  session = null
}

async function startSession(): Promise<Session> {
  const settings = await loadSettings()
  const book = await bookContextFor('planner', { style: true, notes: true, history: true })
  const history = book.history.length ? book.history.join('\n') : '<events>\n(nothing has happened since the snapshot)\n</events>'
  // Four breakpoints, from never-changing to per-session: instructions, the
  // frozen book (with the conversation so far), the log since it, and the
  // growing conversation (automatic). All one hour: the author replies at a
  // human pace. The guide carries no breakpoint of its own here but matches
  // the one other calls write, so it can still be read from cache.
  const system: SystemBlocks = [
    { type: 'text', text: CYBERKITTY_BRIEFING },
    { type: 'text', text: `${PLANNER_INSTRUCTIONS}\n\n${HELP_LEVEL[settings.blockingHelp] ?? HELP_LEVEL.some}`, cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: book.snapshot, cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: `<history_since_snapshot>\n${history}\n</history_since_snapshot>`, cache_control: { type: 'ephemeral', ttl: '1h' } }
  ]
  const web = settings.webSearch !== false && !webOff
  return { system, messages: [], seenSeq: lastSeq(), lastAt: Date.now(), baseTokens: 0, lastTokens: 0, web, tools: web ? [...TOOLS, ...webTools(settings.lanes.planner.model)] : TOOLS }
}

/** Set once Anthropic says web search is switched off for the author's organization, until the app restarts. */
let webOff = false

function webWords(w: WebUse): string {
  return w.kind === 'search' ? `searched the web for “${w.query}”` : `read ${w.url}`
}

function needsNewSession(s: Session | null, now: number): boolean {
  if (!s) return true
  // A cold cache costs the same either way, so start fresh with a current book.
  if (now - s.lastAt > COLD_MS) return true
  if (s.baseTokens && s.lastTokens - s.baseTokens > MAX_CONVERSATION_TOKENS) return true
  return s.messages.length > 400 || waitingOnServer(s)
}

/**
 * Whether the last reply left a web search or fetch unfinished beside the
 * app's own tool calls. The API then takes tool results and nothing else, so
 * an author's message cannot follow.
 */
export function waitingOnServer(s: Pick<Session, 'messages'>): boolean {
  const last = s.messages.findLast((m) => m.role === 'assistant')
  if (!last || !Array.isArray(last.content)) return false
  const done = new Set(last.content.flatMap((b) => ('tool_use_id' in b ? [b.tool_use_id] : [])))
  return last.content.some((b) => b.type === 'server_tool_use' && !done.has(b.id))
}

/** Thinking is valid only with the tools it was written under, so a change of tools in mid-conversation drops it all. */
export function dropThinking(s: Pick<Session, 'messages'>): void {
  for (const m of s.messages)
    if (m.role === 'assistant' && Array.isArray(m.content)) m.content = m.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')
}

/**
 * Leave the conversation valid after a stop or an error: every tool call
 * needs a result before the next message, so calls that never ran get one.
 */
function repair(s: Session): void {
  const last = s.messages.at(-1)
  if (last?.role !== 'assistant' || !Array.isArray(last.content)) return
  const ids = last.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []))
  if (!ids.length) return
  s.messages.push({ role: 'user', content: ids.map((id) => ({ type: 'tool_result' as const, tool_use_id: id, content: 'This did not run: the author stopped the reply.', is_error: true })) })
}

function placeXml(place: Place): string {
  const attrs = [`label="${place.label.replace(/"/g, "'")}"`, `page="${place.page}"`]
  if (place.sceneId) attrs.push(`scene_id="${place.sceneId}"`)
  if (place.file) attrs.push(`file="${place.file}"`)
  if (place.chapterId) attrs.push(`chapter_id="${place.chapterId}"`)
  if (place.pageName) attrs.push(`page_name="${place.pageName}"`)
  if (place.noteId) attrs.push(`note_id="${place.noteId}"`)
  const inner = [place.paragraph ? `<paragraph>${place.paragraph}</paragraph>` : '', place.selection ? `<selection>${place.selection}</selection>` : '']
    .filter(Boolean)
    .join('\n')
  return `<place ${attrs.join(' ')}>${inner ? `\n${inner}\n` : ''}</place>`
}

/** What happened since the planner last heard (its own doings left out), in full when it fits. */
async function historySince(s: Session): Promise<string> {
  await closeBatch()
  const list = eventsSince(s.seenSeq, 'planner')
  s.seenSeq = lastSeq()
  if (!list.length) return ''
  const full = renderBatches(list).join('\n')
  if (full.length <= INLINE_HISTORY_CHARS) return `<since_your_last_reply>\n${full}\n</since_your_last_reply>`
  // Too much to include: the first line of each event; read_doc gives the current text.
  return `<since_your_last_reply>\nToo much happened to include in full. In order (read_doc gives any document's current text):\n${list.map((e) => e.text.split('\n')[0]).join('\n')}\n</since_your_last_reply>`
}

async function pushEntries(update: (entries: ChatEntry[]) => ChatEntry[]): Promise<ChatEntry[]> {
  const next = await chatStore.update(update)
  send('chat', next)
  return next
}

/** The author sends a chat message (or a comment on a passage). */
export function sendChat(text: string, place: Place, passages: PassageRef[]): Promise<void> {
  const run = queue.then(() => turn(text, place, passages))
  queue = run.catch(() => undefined)
  return run
}

export function stopChat(): void {
  running?.abort()
}

async function turn(text: string, place: Place, passages: PassageRef[]): Promise<void> {
  const authorEntry: ChatEntry = { id: newId('c'), role: 'author', text, at: new Date().toISOString(), place, passages }
  const replyId = newId('c')
  // The message reaches Claude as the event in hand, so book snapshots taken
  // meanwhile leave it out of the conversation so far.
  pendingChat.add(authorEntry.id)
  await pushEntries((e) => [...e, authorEntry, { id: replyId, role: 'claude', text: '', at: new Date().toISOString(), streaming: true }])

  const ctrl = new AbortController()
  running = ctrl
  let reply = ''
  const sources: WebSource[] = []
  const flush = (streaming: boolean, error = false): Promise<ChatEntry[]> =>
    pushEntries((e) => e.map((x) => (x.id === replyId ? { ...x, text: reply, streaming, error, ...(sources.length ? { sources: [...sources] } : {}) } : x)))
  /** An activity line in the chat, just above the reply being written. */
  const activity = (text: string): Promise<ChatEntry[]> =>
    pushEntries((e) => [...e.filter((x) => x.id !== replyId), { id: newId('a'), role: 'activity', text, at: new Date().toISOString() }, ...e.filter((x) => x.id === replyId)])
  let lastFlush = 0

  try {
    if (needsNewSession(session, Date.now())) session = await startSession()
    const s = session!
    const history = await historySince(s)
    // Into the log, so the writer and later sessions see it; the planner has it as this event.
    const quoted = passages.length ? `\nAttached: ${passages.map((p) => `“${p.quote}”`).join(' ')}` : ''
    logEvent('author', `The author wrote in the chat (on ${place.label}): ${text}${quoted}`, { kind: 'chat' })
    s.seenSeq = lastSeq()
    pendingChat.delete(authorEntry.id)
    const stopped = s.stopped
    s.stopped = undefined
    const passageXml = passages.length
      ? `<attached_passages>\n${passages.map((p) => `<passage doc="${p.ref.kind === 'scene' ? `${p.ref.sceneId} ${p.ref.file}` : p.ref.kind === 'page' ? p.ref.name : p.ref.kind === 'note' ? `${isSampleId(p.ref.id) ? 'style sample' : 'note'} ${p.ref.id}` : p.ref.chapterId}">${p.quote}</passage>`).join('\n')}\n</attached_passages>`
      : ''
    // What happened since the last reply comes first; the author's message last.
    const content: BetaContentBlockParam[] = [
      ...(history ? [{ type: 'text' as const, text: history }] : []),
      {
        type: 'text',
        text: [
          `<event type="${passages.length ? 'comment' : 'chat'}" at="${authorEntry.at}">`,
          placeXml(place),
          stopped !== undefined ? `<your_last_reply_was_stopped>\nThe author stopped your previous reply. What they saw of it:\n${stopped || '(nothing yet)'}\n</your_last_reply_was_stopped>` : '',
          passageXml,
          `<message>\n${text}\n</message>`,
          '</event>'
        ]
          .filter(Boolean)
          .join('\n')
      }
    ]
    s.messages.push({ role: 'user', content })
    const lane = (await loadSettings()).lanes.planner

    for (let i = 0; i < 12; i++) {
      // The cache's lifetime runs from the start of each request.
      s.lastAt = Date.now()
      const ask = (): ReturnType<typeof agentTurn> =>
        agentTurn({
          lane,
          system: s.system,
          tools: s.tools,
          messages: s.messages,
          signal: ctrl.signal,
          onText: (d) => {
            reply += d
            if (Date.now() - lastFlush > 120) {
              lastFlush = Date.now()
              void flush(true)
            }
          },
          onWeb: (w) => {
            logEvent('planner', `The planner ${webWords(w)}.`, { via: 'planner' })
            void activity(webWords(w))
          }
        })
      let res: Awaited<ReturnType<typeof agentTurn>>
      try {
        res = await ask()
      } catch (err) {
        // Web search can be switched off for an organization in the Claude Console; then the request is refused whole.
        if (!s.web || !isWebDisabled(err)) throw err
        webOff = true
        s.web = false
        s.tools = TOOLS
        dropThinking(s)
        await activity('could not search the web: it is switched off for your Anthropic organization (an admin can turn it on in the Claude Console, under Settings, Capabilities). Answering without it.')
        res = await ask()
      }
      for (const src of res.sources ?? []) if (!sources.some((x) => x.url === src.url)) sources.push(src)
      s.messages.push({ role: 'assistant', content: res.content as BetaContentBlockParam[] })
      if (res.promptTokens) {
        if (!s.baseTokens) s.baseTokens = res.promptTokens
        s.lastTokens = res.promptTokens
      }
      if (res.stopReason === 'refusal') {
        reply += reply ? '\n\n' : ''
        reply += 'I can’t help with that one. You can rephrase it, or pick another planner model in Settings.'
        break
      }
      if (res.stopReason === 'pause_turn') continue
      const uses = res.content.filter((b) => b.type === 'tool_use')
      if (res.stopReason !== 'tool_use' || !uses.length) break
      if (reply && !reply.endsWith('\n')) reply += '\n\n'
      const results: BetaContentBlockParam[] = []
      for (const u of uses) {
        if (u.type !== 'tool_use') continue
        try {
          const out = await runTool(u.name, u.input, replyId, ctrl.signal)
          results.push({ type: 'tool_result', tool_use_id: u.id, content: out.text })
          if (out.activity && !out.logged) logEvent('planner', `The planner: ${out.activity}`, { via: 'planner' })
          if (out.activity) await activity(out.activity)
        } catch (err) {
          if (isAbort(err)) throw err
          results.push({ type: 'tool_result', tool_use_id: u.id, content: err instanceof Error ? err.message : String(err), is_error: true })
        }
      }
      s.messages.push({ role: 'user', content: results })
    }
    await flush(false)
    if (reply.trim()) logEvent('planner', `The planner replied: ${reply.trim()}${sources.length ? `\nSources: ${sources.map((x) => x.url).join(' ')}` : ''}`, { kind: 'reply' })
    // Older turns fold into the running summary once the conversation is long; later sessions read it.
    void foldChat().catch(() => undefined)
  } catch (err) {
    // Keep the session (and its cache) through a stop or a passing error: the
    // conversation is repaired so it stays valid, and the planner hears what
    // happened. Only a request the API rejected starts over.
    const s = session
    if (isAbort(err)) {
      if (s) {
        repair(s)
        s.stopped = reply
      }
      logEvent('author', `The author stopped the planner's reply${reply.trim() ? ` after: ${reply.trim()}` : '.'}`)
      reply += reply ? ' …' : '(stopped)'
      await flush(false)
    } else {
      if (s && !isBadRequest(err)) repair(s)
      else session = null
      // Into the log too, so the next turn (and the writer) know the reply never finished.
      logEvent('app', `The planner's reply failed${reply.trim() ? ` after: ${reply.trim()}` : ''}. The author saw: ${describeError(err)}`, { kind: 'error' })
      reply = reply ? `${reply}\n\n${describeError(err)}` : describeError(err)
      await flush(false, true)
    }
  } finally {
    running = null
    pendingChat.delete(authorEntry.id)
  }
}
