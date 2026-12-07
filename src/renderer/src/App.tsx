import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { banList } from '@shared/tells'
import { isSampleId, NOTEBOOK_PAGE, NOTEBOOK_TITLE, type BookTree, type JobStatus, type NavTarget, type NotePlace, type NoteRef, type PassageRef, type Place, type Settings, type SpendSummary } from '@shared/types'
import { AppCtx, type AppApi } from './appContext'
import { Rail, type DragItem, type MoveTarget } from './components/Rail'
import { ScenePage } from './components/ScenePage'
import { SettingsPage } from './components/SettingsPage'
import { DocPage } from './components/DocPage'
import { VoicePage } from './components/VoicePage'
import { ChapterPage } from './components/ChapterPage'
import { NotePage } from './components/NotePage'
import { SamplePage } from './components/SamplePage'
import { FolderPage, PartPage } from './components/FolderPages'
import { BiblePage, TimelinePage } from './components/BiblePage'
import { AlertsPage } from './components/AlertsPage'
import { ChangePage } from './components/ChangePage'
import { DiagramsPage, HistoryPage } from './components/MiscPages'
import { ChatPane } from './components/ChatPane'
import { ArrangePage } from './components/ArrangePage'
import type { ArrangeState } from '@shared/arrange'

const ck = window.ck

export type Route = NavTarget | { kind: 'settings' }

function firstScene(tree: BookTree): Route | null {
  const s = tree.chapters.flatMap((c) => c.scenes)[0]
  return s ? { kind: 'scene', sceneId: s.id } : { kind: 'page', name: 'summary.md' }
}

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : (JSON.parse(v) as T)
  } catch {
    return fallback
  }
}
function store(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // per-viewer convenience only
  }
}

export function allNotes(tree: BookTree): NoteRef[] {
  return [...tree.notes, ...tree.manuscriptNotes, ...tree.parts.flatMap((p) => p.notes), ...tree.chapters.flatMap((c) => c.notes)]
}

/** Where File > New Note puts a note: after the scene or note the author is on, or in the Notes section. */
function newNotePlace(tree: BookTree, route: Route | null): { place: NotePlace; label: string } {
  const chapter = route?.kind === 'scene' ? tree.chapters.find((c) => c.scenes.some((s) => s.id === route.sceneId)) : route?.kind === 'note' ? tree.chapters.find((c) => c.notes.some((n) => n.id === route.id)) : undefined
  if (route?.kind === 'scene' && chapter) return { place: { where: 'manuscript', chapterId: chapter.id, after: route.sceneId }, label: `New note after “${chapter.scenes.find((s) => s.id === route.sceneId)?.title}”` }
  if (route?.kind === 'note' && chapter) return { place: { where: 'manuscript', chapterId: chapter.id, after: route.id }, label: `New note after “${chapter.notes.find((n) => n.id === route.id)?.title}”` }
  if (route?.kind === 'chapter') {
    const c = tree.chapters.find((x) => x.id === route.chapterId)
    if (c) return { place: { where: 'manuscript', chapterId: c.id, after: c.order.at(-1) ?? null }, label: `New note at the end of ${c.title}` }
  }
  return { place: { where: 'notes' }, label: 'New note in Notes' }
}

function currentChapter(tree: BookTree, route: Route | null): string | undefined {
  if (route?.kind === 'chapter') return route.chapterId
  if (route?.kind === 'scene') return tree.chapters.find((c) => c.scenes.some((s) => s.id === route.sceneId))?.id
  if (route?.kind === 'note') {
    const c = tree.chapters.find((x) => x.notes.some((n) => n.id === route.id))
    if (c) return c.id
  }
  return tree.chapters.at(-1)?.id
}

/** A small title prompt for new chapters and scenes from the menu. */
function NamePrompt({ label, onDone, onCancel }: { label: string; onDone: (title: string) => void; onCancel: () => void }): React.JSX.Element {
  const [value, setValue] = useState('')
  return (
    <div className="modal-back" onMouseDown={onCancel}>
      <form
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          if (value.trim()) onDone(value.trim())
        }}
      >
        <label className="modal-label">{label}</label>
        <input className="field" autoFocus placeholder="Title" value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && onCancel()} />
        <div className="row-end">
          <button type="button" className="linkish" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!value.trim()}>
            Create
          </button>
        </div>
      </form>
    </div>
  )
}

export function App(): React.JSX.Element {
  const [tree, setTree] = useState<BookTree | null | undefined>(undefined)
  const [arranging, setArranging] = useState<ArrangeState | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [spend, setSpend] = useState<SpendSummary>({ todayUsd: 0, capUsd: 5 })
  const [route, setRoute] = useState<Route | null>(null)
  const [reveal, setReveal] = useState<{ quote: string; file: 'prose' | 'notes'; n: number } | null>(null)
  const [place, setPlace] = useState<Place>({ label: 'nowhere yet', page: 'none' })
  const [passages, setPassages] = useState<PassageRef[]>([])
  // A narrow window starts with the chat closed, since there it covers the page.
  const [chatOpen, setChatOpen] = useState<boolean>(() => load('chatOpen', true) && !window.matchMedia?.('(max-width: 900px)').matches)
  // On a narrow window (a small iPad) the rail is a drawer, out of the way until asked for.
  const [railOpen, setRailOpen] = useState(false)
  const [chatFocus, setChatFocus] = useState(0)
  const [ban, setBan] = useState<string[]>([])
  const [job, setJob] = useState<JobStatus | null>(null)
  const [prompt, setPrompt] = useState<{ kind: 'chapter' } | { kind: 'scene'; chapterId: string } | { kind: 'note'; place: NotePlace; label: string } | null>(null)
  const routeRef = useRef<Route | null>(null)
  routeRef.current = route
  const treeRef = useRef<BookTree | null | undefined>(undefined)
  treeRef.current = tree
  const jobTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    void Promise.all([ck.getBook(), ck.getSettings(), ck.getSpend()]).then(([t, s, sp]) => {
      setTree(t)
      setSettings(s)
      setSpend(sp)
      if (t) setRoute(firstScene(t))
    })
    const offs = [
      ck.onBookChanged(setTree),
      ck.onSpend(setSpend),
      ck.onJob((j) => {
        setJob(j)
        if (jobTimer.current) clearTimeout(jobTimer.current)
        if (j.state !== 'running') jobTimer.current = setTimeout(() => setJob(null), j.state === 'error' ? 15000 : 5000)
      }),
      ck.onNavigate((t) => navigate(t)),
      ck.onBookOpened((t) => opened(t)),
      ck.onArrange(setArranging),
      ck.onMenu((cmd) => {
        const t = treeRef.current
        const r = routeRef.current
        if (cmd === 'settings') return setRoute({ kind: 'settings' })
        if (cmd === 'arrange-closed') return setTree(null)
        if (cmd === 'toggle-chat')
          return setChatOpen((o) => {
            store('chatOpen', !o)
            return !o
          })
        if (!t) return
        if (cmd === 'close-book') return void closeBook()
        if (cmd === 'new-chapter') return setPrompt({ kind: 'chapter' })
        if (cmd === 'new-note') return setPrompt({ kind: 'note', ...newNotePlace(t, r) })
        const current = currentChapter(t, r)
        if (cmd === 'new-scene') return setPrompt(current ? { kind: 'scene', chapterId: current } : { kind: 'chapter' })
        if (cmd === 'import' && current) void ck.importMarkdownDialog(current).then((x) => x && setTree(x))
      }),
      ck.onFileChanged((e) => {
        if (e.key === 'page:style.md' && e.text !== null) setBan(banList(e.text))
      })
    ]
    return () => offs.forEach((f) => f())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The ban list follows the style page; reread it when moving between pages.
  useEffect(() => {
    if (!tree) return
    void ck.readDoc({ kind: 'page', name: 'style.md' }).then((d) => setBan(banList(d.text)))
  }, [tree?.root, route?.kind, route?.kind === 'page' ? route.name : ''])

  const navigate = useCallback((t: NavTarget) => {
    setRoute(t)
    if ((t.kind === 'scene' || t.kind === 'page' || t.kind === 'note') && t.quote) {
      setReveal({ quote: t.quote, file: t.kind === 'scene' && t.file === 'notes' ? 'notes' : 'prose', n: Date.now() })
    } else setReveal(null)
  }, [])

  // The chat's place follows the page at once; an editor refines it to the paragraph.
  useEffect(() => {
    if (!tree || !route) return
    const chapterOf = (id: string): string | undefined => tree.chapters.find((c) => c.scenes.some((s) => s.id === id))?.id
    if (route.kind === 'scene') setPlace({ label: sceneTitle(route.sceneId), page: 'scene', sceneId: route.sceneId, chapterId: chapterOf(route.sceneId), file: route.file ?? 'prose' })
    else if (route.kind === 'chapter') {
      const c = tree.chapters.find((x) => x.id === route.chapterId)
      setPlace({ label: c ? `Chapter ${c.number}: ${c.title}` : 'Chapter', page: 'chapter', chapterId: route.chapterId })
    } else if (route.kind === 'page')
      setPlace({ label: route.name === NOTEBOOK_PAGE ? NOTEBOOK_TITLE : route.name.replace('.md', '').replace(/^./, (x) => x.toUpperCase()), page: 'page', pageName: route.name })
    else if (route.kind === 'note' && isSampleId(route.id)) {
      setPlace({ label: `${tree.samples.find((x) => x.id === route.id)?.title ?? 'a sample'} (a style sample)`, page: 'note', noteId: route.id })
    } else if (route.kind === 'note') {
      const n = allNotes(tree).find((x) => x.id === route.id)
      setPlace({ label: `${n?.title ?? 'a note'} (a note)`, page: 'note', noteId: route.id, chapterId: tree.chapters.find((c) => c.id === n?.folder)?.id })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route])

  const sceneTitle = useCallback(
    (id: string) => tree?.chapters.flatMap((c) => c.scenes).find((s) => s.id === id)?.title ?? id.split('/').pop() ?? id,
    [tree]
  )

  const noteTitle = useCallback((id: string) => (tree ? [...allNotes(tree), ...tree.samples].find((n) => n.id === id)?.title : undefined) ?? id.split('/').pop() ?? id, [tree])

  const api: AppApi | null = useMemo(
    () =>
      settings
        ? {
            navigate,
            attach: (p) => {
              setPassages((cur) => [...cur, p])
              setChatOpen(true)
              setChatFocus(Date.now())
            },
            setPlace,
            settings,
            ban,
            sceneTitle,
            noteTitle
          }
        : null,
    [navigate, settings, ban, sceneTitle, noteTitle]
  )

  async function closeBook(): Promise<void> {
    await ck.closeBook()
    setRoute(null)
    setPassages([])
    setTree(null)
  }

  async function newChapter(title: string, partId?: string): Promise<void> {
    const r = await ck.createChapter(title, partId ? { parent: partId } : undefined)
    setTree(r.tree)
    setRoute({ kind: 'chapter', chapterId: r.chapterId })
  }

  /** Drag to move in the rail. The page that is open follows the item (or the folder around it) to its new id. */
  async function moveItem(item: DragItem, to: MoveTarget): Promise<string | null> {
    try {
      let r: { tree: BookTree; id: string }
      if (item.kind === 'scene') {
        if (to.to !== 'chapter') return null
        const x = await ck.moveScene(item.id, to.chapterId, to.after)
        r = { tree: x.tree, id: x.sceneId }
      } else if (item.kind === 'note') {
        const place: NotePlace =
          to.to === 'notes'
            ? { where: 'notes', folder: to.folder }
            : to.to === 'chapter'
              ? { where: 'manuscript', chapterId: to.chapterId, after: to.after }
              : { where: 'manuscript', partId: to.parent === 'manuscript' ? undefined : to.parent, after: to.after }
        const x = await ck.moveNote(item.id, place)
        r = { tree: x.tree, id: x.noteId }
      } else if (item.kind === 'noteFolder') {
        if (to.to !== 'notes') return null
        r = await ck.moveNoteFolder(item.id, to.folder)
      } else {
        if (to.to !== 'manuscript') return null
        r = await ck.moveFolder(item.id, { parent: to.parent, after: to.after })
      }
      setTree(r.tree)
      const from = item.id
      const swap = (id: string): string => (id === from || id.startsWith(`${from}/`) ? r.id + id.slice(from.length) : id)
      setRoute((cur) => {
        if (!cur || from === r.id) return cur
        if (cur.kind === 'scene') return { ...cur, sceneId: swap(cur.sceneId) }
        if (cur.kind === 'chapter') return { ...cur, chapterId: swap(cur.chapterId) }
        if (cur.kind === 'note' || cur.kind === 'part' || cur.kind === 'folder') return { ...cur, id: swap(cur.id) }
        return cur
      })
      return null
    } catch (err) {
      return err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err)
    }
  }

  async function newPart(title: string): Promise<void> {
    const r = await ck.createPart(title)
    setTree(r.tree)
    setRoute({ kind: 'part', id: r.partId })
  }

  async function newNoteFolder(name: string, parent?: string): Promise<void> {
    const r = await ck.createNoteFolder(name, parent)
    setTree(r.tree)
    setRoute({ kind: 'folder', id: r.id })
  }

  async function newScene(chapterId: string, title: string): Promise<void> {
    const r = await ck.createScene(chapterId, title)
    setTree(r.tree)
    setRoute({ kind: 'scene', sceneId: r.sceneId })
  }

  async function newNote(title: string, place: NotePlace): Promise<void> {
    const r = await ck.createNote(title, place)
    setTree(r.tree)
    setRoute({ kind: 'note', id: r.noteId })
  }

  function opened(t: BookTree | null): void {
    if (!t) return
    setTree(t)
    setRoute(firstScene(t))
  }

  if (tree === undefined || !settings || !api) return <div className="splash" />
  const arrange = arranging && <ArrangePage state={arranging} onClose={() => setArranging(null)} />
  if (tree === null) {
    return (
      <div className="welcome">
        {arrange}
        <div className="welcome-card">
          <h1>CyberKitty</h1>
          <p>Write a novel with Claude, in your own voice. A book is a folder of Markdown files on your computer.</p>
          <div className="welcome-actions">
            <button className="btn btn-primary" onClick={() => void ck.createBookDialog().then(opened)}>
              New book
            </button>
            <button className="btn" onClick={() => void ck.openBookDialog().then(opened)}>
              Open a book folder
            </button>
            <button className="btn" onClick={() => void ck.importManuscriptDialog()}>
              Import a manuscript
            </button>
            <button className="btn" onClick={() => void ck.openSampleBook().then(opened)}>
              Try the sample book
            </button>
          </div>
          <p className="welcome-hint">A manuscript can be Markdown, text or Word, in one file or several. Claude proposes how to arrange it into chapters and scenes, and you see the book before anything is made.</p>
        </div>
      </div>
    )
  }

  const allScenes = tree.chapters.flatMap((c) => c.scenes)
  let page: React.JSX.Element
  if (route?.kind === 'scene' && allScenes.some((s) => s.id === route.sceneId)) {
    const chapter = tree.chapters.find((c) => c.scenes.some((s) => s.id === route.sceneId))
    page = (
      <ScenePage
        key={route.sceneId}
        sceneId={route.sceneId}
        title={sceneTitle(route.sceneId)}
        chapter={chapter}
        view={settings.sceneView}
        reveal={reveal}
        onViewChange={async (v) => setSettings(await ck.setSettings({ sceneView: v }))}
        canBeNote={!allScenes.find((s) => s.id === route.sceneId)?.hasProse}
        onTree={setTree}
      />
    )
  } else if (route?.kind === 'chapter' && tree.chapters.some((c) => c.id === route.chapterId)) {
    page = <ChapterPage key={route.chapterId} chapter={tree.chapters.find((c) => c.id === route.chapterId)!} tree={tree} onTree={(t) => t && setTree(t)} />
  } else if (route?.kind === 'page') {
    page = <DocPage key={route.name} name={route.name} reveal={reveal} tree={tree} onTree={setTree} />
  } else if (route?.kind === 'note' && tree.samples.some((n) => n.id === route.id)) {
    page = <SamplePage key={route.id} sample={tree.samples.find((n) => n.id === route.id)!} reveal={reveal} onTree={setTree} />
  } else if (route?.kind === 'note' && allNotes(tree).some((n) => n.id === route.id)) {
    page = <NotePage key={route.id} note={allNotes(tree).find((n) => n.id === route.id)!} tree={tree} reveal={reveal} onTree={setTree} />
  } else if (route?.kind === 'part' && tree.parts.some((p) => p.id === route.id)) {
    page = <PartPage key={route.id} partId={route.id} tree={tree} onTree={setTree} />
  } else if (route?.kind === 'folder' && tree.noteFolders.includes(route.id)) {
    page = <FolderPage key={route.id} folderId={route.id} tree={tree} onTree={setTree} />
  } else if (route?.kind === 'bible') {
    page = <BiblePage focusId={route.id} />
  } else if (route?.kind === 'timeline') {
    page = <TimelinePage />
  } else if (route?.kind === 'alerts') {
    page = <AlertsPage tree={tree} focusId={route.id} job={job} onTree={setTree} />
  } else if (route?.kind === 'change') {
    page = <ChangePage key={route.id} id={route.id} />
  } else if (route?.kind === 'diagrams') {
    page = <DiagramsPage />
  } else if (route?.kind === 'history') {
    page = <HistoryPage />
  } else if (route?.kind === 'voice') {
    page = <VoicePage />
  } else if (route?.kind === 'settings') {
    page = <SettingsPage settings={settings} onChange={setSettings} />
  } else {
    page = (
      <main className="page empty-page">
        <p className="muted">Start a chapter in the left rail, then add a scene to it.</p>
      </main>
    )
  }

  // Pages without an editor still tell the chat where the author is.
  const pagePlace: Place | null =
    route?.kind === 'part'
      ? { label: `the part “${tree.parts.find((p) => p.id === route.id)?.title ?? route.id}”`, page: 'part', folderId: route.id }
      : route?.kind === 'folder'
        ? { label: `the notes folder “${route.id.split('/').pop()}”`, page: 'folder', folderId: route.id }
        : route && route.kind !== 'scene' && route.kind !== 'page' && route.kind !== 'chapter' && route.kind !== 'note'
          ? { label: route.kind === 'bible' ? 'Story bible' : route.kind === 'voice' ? 'Find a voice' : route.kind[0].toUpperCase() + route.kind.slice(1), page: route.kind === 'diagrams' ? 'diagrams' : route.kind }
          : null

  return (
    <AppCtx.Provider value={api}>
      <div className={`app${chatOpen ? ' with-chat' : ''}${railOpen ? ' rail-open' : ''}`}>
        <div className="drawer-veil" onClick={() => setRailOpen(false)} />
        <div className="drawer-buttons">
          <button type="button" className="drawer-button" onClick={() => setRailOpen((o) => !o)} aria-expanded={railOpen}>
            Book
          </button>
          <button
            type="button"
            className="drawer-button"
            aria-pressed={chatOpen}
            onClick={() =>
              setChatOpen((o) => {
                store('chatOpen', !o)
                return !o
              })
            }
          >
            Chat
          </button>
        </div>
        <Rail
          tree={tree}
          route={route}
          spend={spend}
          job={job}
          chatOpen={chatOpen}
          onOpen={(r) => {
            setReveal(null)
            setRoute(r)
            setRailOpen(false)
          }}
          onNewChapter={(title, partId) => void newChapter(title, partId)}
          onNewPart={(title) => void newPart(title)}
          onNewNoteFolder={(name, parent) => void newNoteFolder(name, parent)}
          onNewScene={(chapterId, title) => void newScene(chapterId, title)}
          onNewNote={(title, place) => void newNote(title, place)}
          onNewSample={(title) =>
            void ck.createSample(title).then((r) => {
              setTree(r.tree)
              setReveal(null)
              setRoute({ kind: 'note', id: r.id })
            })
          }
          onNewBook={() => void ck.createBookDialog().then(opened)}
          onOpenBook={() => void ck.openBookDialog().then(opened)}
          onCloseBook={() => void closeBook()}
          onMove={moveItem}
          onToggleChat={() =>
            setChatOpen((o) => {
              store('chatOpen', !o)
              return !o
            })
          }
        />
        {page}
        {chatOpen && (
          <ChatPane
            place={pagePlace ?? place}
            passages={passages}
            onRemovePassage={(i) => setPassages((cur) => cur.filter((_p, j) => j !== i))}
            onClearPassages={() => setPassages([])}
            focusNonce={chatFocus}
            onClose={() => {
              store('chatOpen', false)
              setChatOpen(false)
            }}
          />
        )}
      </div>
      {prompt && (
        <NamePrompt
          label={prompt.kind === 'chapter' ? 'New chapter' : prompt.kind === 'note' ? prompt.label : `New scene in ${tree.chapters.find((c) => c.id === prompt.chapterId)?.title ?? 'this chapter'}`}
          onCancel={() => setPrompt(null)}
          onDone={(title) => {
            const p = prompt
            setPrompt(null)
            if (p.kind === 'chapter') void newChapter(title)
            else if (p.kind === 'note') void newNote(title, p.place)
            else void newScene(p.chapterId, title)
          }}
        />
      )}
      {arrange}
    </AppCtx.Provider>
  )
}
