import { useEffect, useRef, useState } from 'react'
import { DIRECTION_PAGES, NOTEBOOK_PAGE, NOTEBOOK_TITLE, NOTES_DIR, STYLE_DIR, type BookTree, type ChapterRef, type JobStatus, type NotePlace, type NoteRef, type PartRef, type SpendSummary } from '@shared/types'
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
  onNewSample: (title: string) => void
  onToggleChat: () => void
  onNewBook: () => void
  onOpenBook: () => void
  onCloseBook: () => void
  /** Drag to move: an item dropped on a spot in the rail. Resolves to an error to show, or null. */
  onMove: (item: DragItem, to: MoveTarget) => Promise<string | null>
}

/** What can be dragged in the rail. */
export interface DragItem {
  kind: 'scene' | 'chapter' | 'part' | 'note' | 'noteFolder'
  id: string
}

/** Where a dragged item lands: among the manuscript's parts and chapters, among a chapter's scenes, or in a notes folder. */
export type MoveTarget =
  | { to: 'manuscript'; parent: string; after: string | null }
  | { to: 'chapter'; chapterId: string; after: string | null }
  | { to: 'notes'; folder: string }

type Zone = 'before' | 'after' | 'into'
const MANUSCRIPT = 'manuscript'

/** The item to put a dragged one after, to land it just before `id` (skipping the dragged one itself). */
function before(order: string[], id: string, self: string): string | null {
  const rest = order.filter((x) => x !== self)
  const i = rest.indexOf(id)
  return i > 0 ? rest[i - 1] : null
}

/** What stays folded in the rail, per book, across restarts. */
function loadCollapsed(root: string): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(`ck-rail:${root}`) ?? '{}') as Record<string, boolean>
  } catch {
    return {}
  }
}
function saveCollapsed(root: string, value: Record<string, boolean>): void {
  try {
    localStorage.setItem(`ck-rail:${root}`, JSON.stringify(value))
  } catch {
    // a convenience only
  }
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

export function Rail({ tree, route, spend, job, chatOpen, onOpen, onNewChapter, onNewPart, onNewScene, onNewNote, onNewNoteFolder, onNewSample, onToggleChat, onNewBook, onOpenBook, onCloseBook, onMove }: Props): React.JSX.Element {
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
  const [collapsed, setCollapsedState] = useState<Record<string, boolean>>(() => loadCollapsed(tree.root))
  const setCollapsed = (fn: (s: Record<string, boolean>) => Record<string, boolean>): void =>
    setCollapsedState((s) => {
      const next = fn(s)
      saveCollapsed(tree.root, next)
      return next
    })
  // Another book keeps its own folds.
  const rootRef = useRef(tree.root)
  useEffect(() => {
    if (rootRef.current === tree.root) return
    rootRef.current = tree.root
    setCollapsedState(loadCollapsed(tree.root))
  }, [tree.root])
  // Going somewhere opens the folders, parts, chapter and section around it, once; they fold again freely.
  const currentGroup =
    route?.kind === 'note' && route.id.startsWith(`${STYLE_DIR}/`)
      ? 'group:direction'
      : route?.kind === 'scene' || route?.kind === 'chapter' || route?.kind === 'part' || (route?.kind === 'note' && !route.id.startsWith(`${NOTES_DIR}/`))
      ? 'group:manuscript'
      : route?.kind === 'note' || route?.kind === 'folder' || (route?.kind === 'page' && route.name === NOTEBOOK_PAGE)
        ? 'group:notes'
        : route?.kind === 'page' && route.name !== 'bible.md'
          ? 'group:direction'
          : route && ['bible', 'timeline', 'alerts', 'diagrams', 'history'].includes(route.kind)
            ? 'group:book'
            : ''
  useEffect(() => {
    const open = [currentGroup, ...(currentChapter ? [currentChapter] : [])]
    const parts = here.split('/')
    for (let i = 1; i < parts.length; i++) open.push(parts.slice(0, i).join('/'))
    setCollapsed((s) => (open.some((k) => s[k]) ? Object.fromEntries(Object.entries(s).filter(([k]) => !open.includes(k))) : s))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here, currentGroup, currentChapter])
  const isOpen = (id: string): boolean => !collapsed[id]
  const toggle = (id: string): void => setCollapsed((s) => ({ ...s, [id]: isOpen(id) }))

  // ---- Drag to move ----
  const [drag, setDrag] = useState<DragItem | null>(null)
  const [drop, setDrop] = useState<{ key: string; zone: Zone } | null>(null)
  const [moveError, setMoveError] = useState<string | null>(null)
  const dragProps = (item: DragItem): React.HTMLAttributes<HTMLElement> & { draggable: boolean } => ({
    draggable: true,
    onDragStart: (e) => {
      e.stopPropagation()
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', item.id)
      setDrag(item)
    },
    onDragEnd: () => {
      setDrag(null)
      setDrop(null)
    }
  })
  /** A spot that takes drops: `resolve` says where a dragged item lands for each zone of the row, or null where it cannot. */
  const dropProps = (key: string, resolve: (item: DragItem, zone: Zone) => MoveTarget | null): React.HTMLAttributes<HTMLElement> => {
    const zoneAt = (e: React.DragEvent<HTMLElement>, item: DragItem): Zone | null => {
      const r = e.currentTarget.getBoundingClientRect()
      const f = (e.clientY - r.top) / Math.max(1, r.height)
      const into = resolve(item, 'into') !== null
      const order: Zone[] = into ? (f < 0.25 ? ['before', 'into'] : f > 0.75 ? ['after', 'into'] : ['into']) : f < 0.5 ? ['before', 'after'] : ['after', 'before']
      return order.find((z) => resolve(item, z) !== null) ?? null
    }
    return {
      onDragOver: (e) => {
        if (!drag) return
        const zone = zoneAt(e, drag)
        if (!zone) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'move'
        if (drop?.key !== key || drop.zone !== zone) setDrop({ key, zone })
      },
      onDragLeave: (e) => {
        if (drop?.key === key && !e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null)
      },
      onDrop: (e) => {
        if (!drag) return
        const zone = zoneAt(e, drag)
        const to = zone ? resolve(drag, zone) : null
        e.preventDefault()
        e.stopPropagation()
        setDrag(null)
        setDrop(null)
        if (to) {
          setMoveError(null)
          void onMove(drag, to).then(setMoveError)
        }
      }
    }
  }
  const dropClass = (key: string): string => (drop?.key === key ? ` rail-drop-${drop.zone}` : '')
  const insidePart = (item: DragItem, container: string): boolean => item.kind === 'part' && (container === item.id || container.startsWith(`${item.id}/`))
  /** Drops beside an item in the manuscript (or in a part): parts, chapters and notes go among its siblings. */
  const amongManuscript =
    (id: string, container: string, order: string[], into?: (item: DragItem) => MoveTarget | null) =>
    (item: DragItem, zone: Zone): MoveTarget | null => {
      if (zone === 'into') return into ? into(item) : null
      if (item.id === id || item.kind === 'scene' || item.kind === 'noteFolder' || insidePart(item, container)) return null
      return { to: 'manuscript', parent: container, after: zone === 'after' ? id : before(order, id, item.id) }
    }
  /** Drops beside a scene or a note in a chapter: scenes and notes go among them. */
  const amongChapter =
    (id: string, c: ChapterRef) =>
    (item: DragItem, zone: Zone): MoveTarget | null => {
      if (zone === 'into' || item.id === id || (item.kind !== 'scene' && item.kind !== 'note')) return null
      return { to: 'chapter', chapterId: c.id, after: zone === 'after' ? id : before(c.order, id, item.id) }
    }
  /** Drops into a notes folder (or the Notes section's top): notes and notes folders. */
  const intoNotes =
    (folder: string) =>
    (item: DragItem, zone: Zone): MoveTarget | null => {
      if (zone !== 'into' || (item.kind !== 'note' && item.kind !== 'noteFolder')) return null
      if (item.kind === 'noteFolder' && (folder === item.id || folder.startsWith(`${item.id}/`) || parentOf(item.id) === folder)) return null
      if (item.kind === 'note' && parentOf(item.id) === folder) return null
      return { to: 'notes', folder }
    }
  const pct = spend.capUsd > 0 ? Math.min(100, (spend.todayUsd / spend.capUsd) * 100) : 0
  const is = (kind: Route['kind'], extra?: (r: Route) => boolean): boolean => route?.kind === kind && (!extra || extra(route))
  const notebookHere = route?.kind === 'page' && route.name === NOTEBOOK_PAGE

  // A note: a quieter row with a note glyph and no status.
  // Rows inside a chapter (its scenes and notes) carry `indent`.
  const noteRow = (n: NoteRef, depth: number, cls = '', drops?: (item: DragItem, zone: Zone) => MoveTarget | null): React.JSX.Element => {
    const current = route?.kind === 'note' && route.id === n.id
    const key = `note:${n.id}`
    return (
      <button
        key={n.id}
        {...dragProps({ kind: 'note', id: n.id })}
        {...dropProps(key, drops ?? intoNotes(n.folder))}
        className={`rail-row rail-note${cls}${current ? ' current' : ''}${dropClass(key)}`}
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
  const folderRow = (id: string, label: string, r: Route, depth: number, cls: string, item: DragItem, drops: (item: DragItem, zone: Zone) => MoveTarget | null): React.JSX.Element => {
    const current = route?.kind === r.kind && 'id' in route && 'id' in r && route.id === r.id
    const key = `folder:${id}`
    return (
      <div
        {...dragProps(item)}
        {...dropProps(key, drops)}
        className={`rail-row rail-folder-row${cls}${current ? ' current' : ''}${dropClass(key)}`}
        style={{ paddingLeft: 4 + depth * 16 }}
      >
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
          {folderRow(f, f.split('/').pop() ?? f, { kind: 'folder', id: f }, depth, '', { kind: 'noteFolder', id: f }, intoNotes(f))}
          {isOpen(f) && notesFolder(f, depth + 1)}
        </div>
      )),
    ...tree.notes.filter((n) => n.folder === folder).map((n) => noteRow(n, depth))
  ]

  const chapterBlock = (c: ChapterRef, depth: number, container: string, order: string[]): React.JSX.Element => {
    const open = isOpen(c.id)
    const chapterCurrent = route?.kind === 'chapter' && route.chapterId === c.id
    const key = `chapter:${c.id}`
    // Onto a chapter: a scene or a note goes to its end.
    const intoChapter = (item: DragItem): MoveTarget | null => (item.kind === 'scene' || item.kind === 'note' ? { to: 'chapter', chapterId: c.id, after: c.order.filter((x) => x !== item.id).at(-1) ?? null } : null)
    return (
      <div key={c.id}>
        <div
          {...dragProps({ kind: 'chapter', id: c.id })}
          {...dropProps(key, amongManuscript(c.id, container, order, intoChapter))}
          className={`rail-row rail-chapter${chapterCurrent ? ' current' : ''}${dropClass(key)}`}
          style={{ paddingLeft: 4 + depth * 16 }}
        >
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
                return n ? noteRow(n, depth + 1.25, ' indent', amongChapter(n.id, c)) : null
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
              const key = `scene:${s.id}`
              return (
                <button
                  key={s.id}
                  {...dragProps({ kind: 'scene', id: s.id })}
                  {...dropProps(key, amongChapter(s.id, c))}
                  className={`rail-row indent${current ? ' current' : ''}${dropClass(key)}`}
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
  const manuscript = (order: string[], notes: NoteRef[], depth: number, container: string): React.ReactNode[] =>
    order.map((id) => {
      const part: PartRef | undefined = tree.parts.find((x) => x.id === id)
      if (part) {
        // Onto a part: a chapter, part or note goes to its end.
        const intoPart = (item: DragItem): MoveTarget | null =>
          item.kind === 'scene' || item.kind === 'noteFolder' || insidePart(item, id) || item.id === id ? null : { to: 'manuscript', parent: id, after: part.order.filter((x) => x !== item.id).at(-1) ?? null }
        return (
          <div key={id} className="rail-part">
            {folderRow(id, part.title, { kind: 'part', id }, depth, ' rail-part-row', { kind: 'part', id }, amongManuscript(id, container, order, intoPart))}
            {isOpen(id) && (
              <>
                {manuscript(part.order, part.notes, depth + 1, id)}
                <NewItem label="New chapter" depth={depth + 1.25} onCreate={(t) => onNewChapter(t, id)} />
              </>
            )}
          </div>
        )
      }
      const c = tree.chapters.find((x) => x.id === id)
      if (c) return chapterBlock(c, depth, container, order)
      const n = notes.find((x) => x.id === id)
      return n ? noteRow(n, depth, '', amongManuscript(n.id, container, order)) : null
    })

  // A section of the rail: its heading folds it.
  const group = (key: string, label: string, cls: string, body: React.ReactNode, drops?: (item: DragItem, zone: Zone) => MoveTarget | null): React.JSX.Element => {
    const open = isOpen(key)
    return (
      <div className={`rail-group${cls}`}>
        <button
          className={`rail-heading rail-heading-toggle${dropClass(key)}`}
          aria-expanded={open}
          onClick={() => toggle(key)}
          title={open ? `Fold ${label}` : `Unfold ${label}`}
          {...(drops ? dropProps(key, drops) : {})}
        >
          <Chevron open={open} />
          {label}
        </button>
        {open && body}
      </div>
    )
  }

  // Style, with its samples under it: the page folds open to the pages of the author's prose.
  const styleRows = (): React.JSX.Element => {
    const current = is('page', (r) => r.kind === 'page' && r.name === 'style.md')
    return (
      <div key="style.md" className="rail-folder rail-style">
        <div className={`rail-row rail-folder-row${current ? ' current' : ''}`} style={{ paddingLeft: 4 }}>
          <button className="rail-chev" aria-label={isOpen(STYLE_DIR) ? 'Collapse the samples' : 'Expand the samples'} aria-expanded={isOpen(STYLE_DIR)} onClick={() => toggle(STYLE_DIR)}>
            <Chevron open={isOpen(STYLE_DIR)} />
          </button>
          <button className="rail-style-title rail-folder-title" onClick={() => onOpen({ kind: 'page', name: 'style.md' })} aria-current={current ? 'page' : undefined}>
            <span className="rail-scene-title">Style</span>
          </button>
        </div>
        {isOpen(STYLE_DIR) && (
          <>
            {tree.samples.map((n) => {
              const here = route?.kind === 'note' && route.id === n.id
              return (
                <button
                  key={n.id}
                  className={`rail-row rail-note rail-sample indent${here ? ' current' : ''}`}
                  style={pad(1)}
                  onClick={() => onOpen({ kind: 'note', id: n.id })}
                  aria-current={here ? 'page' : undefined}
                  title={n.id}
                >
                  <NoteGlyph />
                  <span className="rail-scene-title">{n.title}</span>
                  <span className="mono rail-status">{n.words.toLocaleString()}</span>
                </button>
              )
            })}
            <NewItem label="New sample" depth={1} onCreate={onNewSample} />
          </>
        )}
      </div>
    )
  }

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

      {moveError && (
        <div className="rail-error" role="alert">
          <span>{moveError}</span>
          <button className="linkish small" onClick={() => setMoveError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {group(
        'group:direction',
        'Direction',
        '',
        DIRECTION_PAGES.map((p) =>
          p.name === 'style.md' ? (
            styleRows()
          ) : (
            row(
              p.title,
              { kind: 'page', name: p.name },
              is('page', (r) => r.kind === 'page' && r.name === p.name),
              p.name === 'outline.md' && tree.divergedOutline ? <span className="mono rail-status orange">{tree.divergedOutline} diverged</span> : undefined
            )
          )
        )
      )}

      {group(
        'group:manuscript',
        'Manuscript',
        ' rail-manuscript',
        <>
          {manuscript(tree.order, tree.manuscriptNotes, 0, MANUSCRIPT)}
          <NewItem label="New chapter" onCreate={(t) => onNewChapter(t)} />
          <NewItem label="New part" onCreate={onNewPart} />
        </>,
        // Onto the heading: to the top of the manuscript.
        (item, zone) => (zone === 'into' && (item.kind === 'chapter' || item.kind === 'part' || item.kind === 'note') ? { to: 'manuscript', parent: MANUSCRIPT, after: null } : null)
      )}

      {group(
        'group:notes',
        'Notes',
        ' rail-notes',
        <>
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
        </>,
        intoNotes(NOTES_DIR)
      )}

      {group(
        'group:book',
        'Book',
        '',
        <>
          {row('Story bible', { kind: 'bible' }, is('bible'))}
          {row('Timeline', { kind: 'timeline' }, is('timeline'))}
          {row('Alerts', { kind: 'alerts' }, is('alerts'), tree.openAlerts ? <span className="mono rail-status orange">{tree.openAlerts}</span> : undefined)}
          {row('Maps and diagrams', { kind: 'diagrams' }, is('diagrams'))}
          {row('History', { kind: 'history' }, is('history'))}
        </>
      )}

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
