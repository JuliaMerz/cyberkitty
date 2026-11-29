import { useState } from 'react'
import { DIRECTION_PAGES, NOTEBOOK_PAGE, NOTEBOOK_TITLE, NOTES_DIR, type BookTree, type ChapterRef, type JobStatus, type NotePlace, type NoteRef, type PartRef, type SpendSummary } from '@shared/types'
import type { Route } from '../App'

interface Props {
  tree: BookTree
  route: Route | null
  spend: SpendSummary
  job: JobStatus | null
  chatOpen: boolean
  onOpen: (r: Route) => void
  /** A new chapter at the end of the manuscript, or of a part. */
  onNewChapter: (title: string, partId?: string) => void
  onNewPart: (title: string) => void
  onNewScene: (chapterId: string, title: string) => void
  onNewNote: (title: string, place: NotePlace) => void
  onNewNoteFolder: (name: string, parent?: string) => void
  onToggleChat: () => void
  onNewBook: () => void
  onOpenBook: () => void
  onCloseBook: () => void
}

function Chevron({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" className="icon">
      <path d={open ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />
    </svg>
  )
}

/** The glyph that marks a note: a page with a folded corner. */
export function NoteGlyph(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" className="icon note-glyph">
      <path d="M4 2.5h5.5L12.5 5.5v8H4z M9.5 2.5v3h3 M6 8.5h4.5 M6 11h3" />
    </svg>
  )
}

/** The glyph of Claude's notebook: a bound notebook with a ribbon. */
export function NotebookGlyph(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" className="icon notebook-glyph">
      <path d="M4 2.5h8v11H4z M6 2.5v11 M10 2.5v4l-1-1-1 1v-4" />
    </svg>
  )
}

/** The glyph that marks a folder: a notes folder, or a part of the manuscript. */
export function FolderGlyph(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" className="icon folder-glyph">
      <path d="M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z" />
    </svg>
  )
}

function Plus(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" className="icon">
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  )
}

/** Left padding for a row this many levels in. */
const pad = (depth: number): React.CSSProperties => ({ paddingLeft: 8 + depth * 16 })

/** A one-line title field that replaces a "New …" row while typing. */
function NewItem({ label, depth = 0, placeholder = 'Title', onCreate }: { label: string; depth?: number; placeholder?: string; onCreate: (title: string) => void }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  if (!editing) {
    return (
      <button className="rail-row rail-new" style={pad(depth)} onClick={() => setEditing(true)}>
        <Plus />
        <span>{label}</span>
      </button>
    )
  }
  const done = (): void => {
    if (value.trim()) onCreate(value.trim())
    setValue('')
    setEditing(false)
  }
  return (
    <input
      autoFocus
      className="rail-input"
      style={{ marginLeft: depth * 16, width: `calc(100% - ${depth * 16}px)` }}
      placeholder={placeholder}
      aria-label={label}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key === 'Enter') done()
        if (e.key === 'Escape') {
          setValue('')
          setEditing(false)
        }
      }}
    />
  )
}

const parentOf = (id: string): string => id.split('/').slice(0, -1).join('/')

export function Rail({ tree, route, spend, job, chatOpen, onOpen, onNewChapter, onNewPart, onNewScene, onNewNote, onNewNoteFolder, onToggleChat, onNewBook, onOpenBook, onCloseBook }: Props): React.JSX.Element {
  const currentChapter =
    route?.kind === 'scene'
      ? tree.chapters.find((c) => c.scenes.some((s) => s.id === route.sceneId))?.id
      : route?.kind === 'chapter'
        ? route.chapterId
        : route?.kind === 'note'
          ? tree.chapters.find((c) => c.notes.some((n) => n.id === route.id))?.id
          : undefined
  // Where the author is, so the folders and parts around it stay open.
  const here = route?.kind === 'scene' ? route.sceneId : route?.kind === 'chapter' ? route.chapterId : route?.kind === 'note' || route?.kind === 'part' || route?.kind === 'folder' ? route.id : ''
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const isOpen = (id: string): boolean => !collapsed[id] || here.startsWith(`${id}/`)
  const toggle = (id: string): void => setCollapsed((s) => ({ ...s, [id]: isOpen(id) }))
  const pct = spend.capUsd > 0 ? Math.min(100, (spend.todayUsd / spend.capUsd) * 100) : 0
  const is = (kind: Route['kind'], extra?: (r: Route) => boolean): boolean => route?.kind === kind && (!extra || extra(route))
  const notebookHere = route?.kind === 'page' && route.name === NOTEBOOK_PAGE

  // A note: a quieter row with a note glyph and no status.
  // Rows inside a chapter (its scenes and notes) carry `indent`.
  const noteRow = (n: NoteRef, depth: number, cls = ''): React.JSX.Element => {
    const current = route?.kind === 'note' && route.id === n.id
    return (
      <button
        key={n.id}
        className={`rail-row rail-note${cls}${current ? ' current' : ''}`}
        style={pad(depth)}
        onClick={() => onOpen({ kind: 'note', id: n.id })}
        aria-current={current ? 'page' : undefined}
        title={n.id}
      >
        <NoteGlyph />
        <span className="rail-scene-title">{n.title}</span>
      </button>
    )
  }

  // A folder row (a notes folder or a part): a chevron to fold it, and its name to open its page.
  const folderRow = (id: string, label: string, r: Route, depth: number, cls = ''): React.JSX.Element => {
    const current = route?.kind === r.kind && 'id' in route && 'id' in r && route.id === r.id
    return (
      <div className={`rail-row rail-folder-row${cls}${current ? ' current' : ''}`} style={{ paddingLeft: 4 + depth * 16 }}>
        <button className="rail-chev" aria-label={isOpen(id) ? `Collapse ${label}` : `Expand ${label}`} aria-expanded={isOpen(id)} onClick={() => toggle(id)}>
          <Chevron open={isOpen(id)} />
        </button>
        <button className="rail-chapter-title rail-folder-title" onClick={() => onOpen(r)} aria-current={current ? 'page' : undefined} title={id}>
          <FolderGlyph /> <span className="rail-scene-title">{label}</span>
        </button>
      </div>
    )
  }

  // The Notes section: folders first, then notes, at any depth, the way a file browser shows them.
  const notesFolder = (folder: string, depth: number): React.JSX.Element[] => [
    ...tree.noteFolders
      .filter((f) => parentOf(f) === folder)
      .map((f) => (
        <div key={f} className="rail-folder">
          {folderRow(f, f.split('/').pop() ?? f, { kind: 'folder', id: f }, depth)}
          {isOpen(f) && notesFolder(f, depth + 1)}
        </div>
      )),
    ...tree.notes.filter((n) => n.folder === folder).map((n) => noteRow(n, depth))
  ]

  const chapterBlock = (c: ChapterRef, depth: number): React.JSX.Element => {
    const open = !collapsed[c.id] || currentChapter === c.id
    const chapterCurrent = route?.kind === 'chapter' && route.chapterId === c.id
    return (
      <div key={c.id}>
        <div className={`rail-row rail-chapter${chapterCurrent ? ' current' : ''}`} style={{ paddingLeft: 4 + depth * 16 }}>
          <button className="rail-chev" aria-label={open ? 'Collapse' : 'Expand'} aria-expanded={open} onClick={() => setCollapsed((s) => ({ ...s, [c.id]: open }))}>
            <Chevron open={open} />
          </button>
          <button className="rail-chapter-title" onClick={() => onOpen({ kind: 'chapter', chapterId: c.id })}>
            {c.number} · {c.title}
          </button>
        </div>
        {open && (
          <>
            {c.order.map((item) => {
              const s = c.scenes.find((x) => x.id === item)
              if (!s) {
                const n = c.notes.find((x) => x.id === item)
                return n ? noteRow(n, depth + 1.25, ' indent') : null
              }
              const current = route?.kind === 'scene' && route.sceneId === s.id
              const status = s.conflicts
                ? { text: `${s.conflicts} conflict${s.conflicts === 1 ? '' : 's'}`, cls: 'orange' }
                : s.toReview
                  ? { text: `${s.toReview} to review`, cls: 'blue' }
                  : s.hasProse
                    ? { text: 'drafted', cls: '' }
                    : s.hasNotes
                      ? { text: 'notes only', cls: '' }
                      : { text: 'empty', cls: '' }
              return (
                <button
                  key={s.id}
                  className={`rail-row indent${current ? ' current' : ''}`}
                  style={pad(depth + 1.25)}
                  onClick={() => onOpen({ kind: 'scene', sceneId: s.id })}
                  aria-current={current ? 'page' : undefined}
                >
                  <span className="rail-scene-title">{s.title}</span>
                  <span className={`mono rail-status ${status.cls}`}>{status.text}</span>
                </button>
              )
            })}
            <NewItem label="New scene" depth={depth + 1.25} onCreate={(t) => onNewScene(c.id, t)} />
          </>
        )}
      </div>
    )
  }

  // The manuscript, in reading order: parts (folders of chapters, at any depth), chapters, and notes between them.
  const manuscript = (order: string[], notes: NoteRef[], depth: number): React.ReactNode[] =>
    order.map((id) => {
      const part: PartRef | undefined = tree.parts.find((x) => x.id === id)
      if (part)
        return (
          <div key={id} className="rail-part">
            {folderRow(id, part.title, { kind: 'part', id }, depth, ' rail-part-row')}
            {isOpen(id) && (
              <>
                {manuscript(part.order, part.notes, depth + 1)}
                <NewItem label="New chapter" depth={depth + 1.25} onCreate={(t) => onNewChapter(t, id)} />
              </>
            )}
          </div>
        )
      const c = tree.chapters.find((x) => x.id === id)
      if (c) return chapterBlock(c, depth)
      const n = notes.find((x) => x.id === id)
      return n ? noteRow(n, depth) : null
    })

  const row = (label: string, r: Route, current: boolean, badge?: React.ReactNode): React.JSX.Element => (
    <button key={label} className={`rail-row${current ? ' current' : ''}`} onClick={() => onOpen(r)} aria-current={current ? 'page' : undefined}>
      <span className="rail-scene-title">{label}</span>
      {badge}
    </button>
  )

  return (
    <nav className="rail" aria-label="Book">
      <div className="rail-book">
        <div className="rail-title">{tree.title}</div>
        <div className="rail-book-actions">
          <button className="linkish small" onClick={onNewBook} title="Create a new book (File menu, Ctrl+Shift+N)">
            New book
          </button>
          <button className="linkish small" onClick={onOpenBook} title="Open another book folder (Ctrl+O)">
            Open…
          </button>
          <button className="linkish small" onClick={onCloseBook} title="Close this book and go back to the start screen">
            Close
          </button>
        </div>
      </div>

      <div className="rail-group">
        <div className="rail-heading">Direction</div>
        {DIRECTION_PAGES.map((p) =>
          row(
            p.title,
            { kind: 'page', name: p.name },
            is('page', (r) => r.kind === 'page' && r.name === p.name),
            p.name === 'outline.md' && tree.divergedOutline ? <span className="mono rail-status orange">{tree.divergedOutline} diverged</span> : undefined
          )
        )}
      </div>

      <div className="rail-group rail-notes">
        <div className="rail-heading">Notes</div>
        <button
          className={`rail-row rail-note rail-notebook${notebookHere ? ' current' : ''}`}
          onClick={() => onOpen({ kind: 'page', name: NOTEBOOK_PAGE })}
          aria-current={notebookHere ? 'page' : undefined}
          title={`${NOTEBOOK_PAGE}: Claude’s own working notes`}
        >
          <NotebookGlyph />
          <span className="rail-scene-title">{NOTEBOOK_TITLE}</span>
          {tree.notebookFresh > 0 && <span className="rail-dot" role="status" aria-label={`${tree.notebookFresh} new line${tree.notebookFresh === 1 ? '' : 's'}`} title={`${tree.notebookFresh} new since you last looked`} />}
        </button>
        {notesFolder(NOTES_DIR, 0)}
        <NewItem label="New note" onCreate={(t) => onNewNote(t, { where: 'notes' })} />
        <NewItem label="New folder" placeholder="Folder name" onCreate={(name) => onNewNoteFolder(name)} />
      </div>

      <div className="rail-group">
        <div className="rail-heading">Book</div>
        {row('Story bible', { kind: 'bible' }, is('bible'))}
        {row('Timeline', { kind: 'timeline' }, is('timeline'))}
        {row('Alerts', { kind: 'alerts' }, is('alerts'), tree.openAlerts ? <span className="mono rail-status orange">{tree.openAlerts}</span> : undefined)}
        {row('Maps and diagrams', { kind: 'diagrams' }, is('diagrams'))}
        {row('History', { kind: 'history' }, is('history'))}
      </div>

      <div className="rail-group rail-manuscript">
        <div className="rail-heading">Manuscript</div>
        {manuscript(tree.order, tree.manuscriptNotes, 0)}
        <NewItem label="New chapter" onCreate={(t) => onNewChapter(t)} />
        <NewItem label="New part" onCreate={onNewPart} />
      </div>

      <div className="rail-foot">
        {job && job.state === 'running' && (
          <div className="rail-job mono" title={job.detail}>
            <span className="pulse" aria-hidden="true" /> {job.label}
          </div>
        )}
        {job && job.state === 'error' && (
          <div className="rail-job mono error-text" title={job.detail}>
            {job.label}
          </div>
        )}
        <div className="spend mono">
          <span>Spent today</span>
          <span className="ink">
            ${spend.todayUsd.toFixed(2)} of ${spend.capUsd.toFixed(2)}
          </span>
        </div>
        <div className="meter" aria-hidden="true">
          <div style={{ width: `${pct}%` }} />
        </div>
        <div className="rail-foot-row">
          <button className={`rail-row${route?.kind === 'settings' ? ' current' : ''}`} onClick={() => onOpen({ kind: 'settings' })}>
            Settings
          </button>
          <button className={`rail-row${chatOpen ? ' current' : ''}`} onClick={onToggleChat}>
            Chat
          </button>
        </div>
      </div>
    </nav>
  )
}
