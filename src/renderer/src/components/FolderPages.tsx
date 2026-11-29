// The pages of folders: a part of the manuscript (a folder of chapters, its
// title in part.md) and a folder of the Notes section. Each lists what is in
// it, and renames, moves or removes the folder; what is inside moves with it.

import { useState } from 'react'
import { NOTES_DIR, type BookTree, type NotePlace, type Placement } from '@shared/types'
import { useApp } from '../appContext'
import { partPath, placementGroups, type Group } from '../places'
import { FolderGlyph, NoteGlyph } from './Rail'

const ck = window.ck

function message(err: unknown): string {
  return err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err)
}

/** A title that edits in place: click it, type, Enter. */
function EditableTitle({ value, label, onSave }: { value: string; label: string; onSave: (v: string) => void }): React.JSX.Element {
  const [editing, setEditing] = useState<string | null>(null)
  if (editing === null)
    return (
      <button className="crumb-current linkish" title={`Rename this ${label}`} onClick={() => setEditing(value)}>
        {value}
      </button>
    )
  const done = (): void => {
    const v = editing.trim()
    setEditing(null)
    if (v && v !== value) onSave(v)
  }
  return (
    <input
      className="field title-field"
      autoFocus
      aria-label={`Name of this ${label}`}
      value={editing}
      onChange={(e) => setEditing(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key === 'Enter') done()
        if (e.key === 'Escape') setEditing(null)
      }}
    />
  )
}

function MoveSelect<P>({ label, groups, onMove }: { label: string; groups: Array<Group<P>>; onMove: (p: P) => void }): React.JSX.Element | null {
  if (!groups.length) return null
  return (
    <select className="note-move" aria-label={label} value="" onChange={(e) => e.target.value && onMove(JSON.parse(e.target.value) as P)}>
      <option value="">Move to…</option>
      {groups.map((g) => (
        <optgroup key={g.group} label={g.group}>
          {g.options.map((o) => (
            <option key={JSON.stringify(o.place)} value={JSON.stringify(o.place)}>
              {o.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )
}

function NewRow({ label, placeholder, onCreate }: { label: string; placeholder: string; onCreate: (v: string) => void }): React.JSX.Element {
  const [value, setValue] = useState<string | null>(null)
  if (value === null)
    return (
      <button className="linkish small new-note" onClick={() => setValue('')}>
        + {label}
      </button>
    )
  const done = (): void => {
    const v = value.trim()
    setValue(null)
    if (v) onCreate(v)
  }
  return (
    <input
      className="field"
      autoFocus
      placeholder={placeholder}
      aria-label={label}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key === 'Enter') done()
        if (e.key === 'Escape') setValue(null)
      }}
    />
  )
}

export function PartPage({ partId, tree, onTree }: { partId: string; tree: BookTree; onTree: (t: BookTree) => void }): React.JSX.Element {
  const app = useApp()
  const [error, setError] = useState<string | null>(null)
  const part = tree.parts.find((p) => p.id === partId)!
  const parent = tree.parts.find((p) => p.id === part.parent)
  const chapters = tree.chapters.filter((c) => c.id.startsWith(`${part.id}/`))
  const words = chapters.reduce((n, c) => n + c.scenes.reduce((m, s) => m + s.words, 0), 0)

  async function run(fn: () => Promise<void>): Promise<void> {
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(message(err))
    }
  }

  return (
    <main className="page">
      <header className="page-header">
        <div className="crumbs">
          {parent ? (
            <button className="crumb-parent linkish" onClick={() => app.navigate({ kind: 'part', id: parent.id })}>
              {partPath(tree, parent.id)}
            </button>
          ) : (
            <span className="crumb-parent">Manuscript</span>
          )}
          <span className="crumb-sep">/</span>
          <EditableTitle value={part.title} label="part" onSave={(t) => void run(async () => onTree(await ck.renamePart(part.id, t)))} />
        </div>
        <div className="header-right">
          <span className="mono muted">
            {chapters.length} chapter{chapters.length === 1 ? '' : 's'} · {words.toLocaleString()} words
          </span>
          <MoveSelect<Placement>
            label="Move this part"
            groups={placementGroups(tree, part.id, part.parent)}
            onMove={(at) =>
              void run(async () => {
                const r = await ck.moveFolder(part.id, at)
                onTree(r.tree)
                app.navigate({ kind: 'part', id: r.id })
              })
            }
          />
        </div>
      </header>
      <div className="page-hint">
        <span className="mono">{part.id.split('/').pop()}</span> · A part is a folder of chapters. Chapters keep their numbers across the book; move one in or out from its chapter page.
      </div>
      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}
      <div className="folder-body">
        <ol className="scene-cards">
          {part.order.map((id) => {
            const c = tree.chapters.find((x) => x.id === id)
            const sub = tree.parts.find((x) => x.id === id)
            const n = part.notes.find((x) => x.id === id)
            if (c)
              return (
                <li key={id} className="scene-card">
                  <button className="scene-card-title linkish" onClick={() => app.navigate({ kind: 'chapter', chapterId: c.id })}>
                    {c.number} · {c.title}
                  </button>
                  <span className="mono muted">
                    {c.scenes.length} scene{c.scenes.length === 1 ? '' : 's'} · {c.scenes.reduce((m, s) => m + s.words, 0).toLocaleString()} words
                  </span>
                </li>
              )
            if (sub)
              return (
                <li key={id} className="note-card">
                  <button className="linkish note-card-title" onClick={() => app.navigate({ kind: 'part', id: sub.id })}>
                    <FolderGlyph /> {sub.title}
                  </button>
                  <span className="mono muted">part</span>
                </li>
              )
            return n ? (
              <li key={id} className="note-card">
                <button className="linkish note-card-title" onClick={() => app.navigate({ kind: 'note', id: n.id })}>
                  <NoteGlyph /> {n.title}
                </button>
                <span className="mono muted">note</span>
              </li>
            ) : null
          })}
        </ol>
        {!part.order.length && <p className="muted">Nothing in this part yet.</p>}
        <NewRow
          label="New chapter in this part"
          placeholder="Chapter title"
          onCreate={(t) =>
            void run(async () => {
              const r = await ck.createChapter(t, { parent: part.id })
              onTree(r.tree)
              app.navigate({ kind: 'chapter', chapterId: r.chapterId })
            })
          }
        />
        {!part.order.length && (
          <button
            className="linkish small"
            onClick={() =>
              void run(async () => {
                onTree(await ck.removeFolder(part.id))
                app.navigate(parent ? { kind: 'part', id: parent.id } : { kind: 'page', name: 'outline.md' })
              })
            }
          >
            Remove this empty part
          </button>
        )}
      </div>
    </main>
  )
}

export function FolderPage({ folderId, tree, onTree }: { folderId: string; tree: BookTree; onTree: (t: BookTree) => void }): React.JSX.Element {
  const app = useApp()
  const [error, setError] = useState<string | null>(null)
  const parent = folderId.split('/').slice(0, -1).join('/')
  const name = folderId.split('/').pop() ?? folderId
  const notes = tree.notes.filter((n) => n.folder === folderId)
  const subs = tree.noteFolders.filter((f) => f.split('/').slice(0, -1).join('/') === folderId)
  const crumbs = parent.split('/').slice(1)
  const targets = [NOTES_DIR, ...tree.noteFolders].filter((f) => f !== parent && f !== folderId && !f.startsWith(`${folderId}/`))

  async function run(fn: () => Promise<void>): Promise<void> {
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(message(err))
    }
  }
  const moved = (r: { tree: BookTree; id: string }): void => {
    onTree(r.tree)
    app.navigate({ kind: 'folder', id: r.id })
  }

  return (
    <main className="page">
      <header className="page-header">
        <div className="crumbs">
          <span className="crumb-parent">Notes</span>
          {crumbs.map((c, i) => (
            <span key={i} className="crumb-group">
              <span className="crumb-sep">/</span>
              <button className="crumb-parent linkish" onClick={() => app.navigate({ kind: 'folder', id: [NOTES_DIR, ...crumbs.slice(0, i + 1)].join('/') })}>
                {c}
              </button>
            </span>
          ))}
          <span className="crumb-sep">/</span>
          <EditableTitle value={name} label="folder" onSave={(v) => void run(async () => moved(await ck.moveNoteFolder(folderId, parent, v)))} />
        </div>
        <div className="header-right">
          <MoveSelect<string>
            label="Move this folder"
            groups={targets.length ? [{ group: 'Notes', options: targets.map((f) => ({ label: f === NOTES_DIR ? 'The Notes section' : `Notes / ${f.slice(NOTES_DIR.length + 1).split('/').join(' / ')}`, place: f })) }] : []}
            onMove={(to) => void run(async () => moved(await ck.moveNoteFolder(folderId, to)))}
          />
        </div>
      </header>
      <div className="page-hint">
        <span className="mono">{folderId}</span> · A folder of notes. Folders can hold folders; notes and folders inside move with it.
      </div>
      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}
      <div className="folder-body">
        <ol className="scene-cards">
          {subs.map((f) => (
            <li key={f} className="note-card">
              <button className="linkish note-card-title" onClick={() => app.navigate({ kind: 'folder', id: f })}>
                <FolderGlyph /> {f.split('/').pop()}
              </button>
              <span className="mono muted">folder</span>
            </li>
          ))}
          {notes.map((n) => (
            <li key={n.id} className="note-card">
              <button className="linkish note-card-title" onClick={() => app.navigate({ kind: 'note', id: n.id })}>
                <NoteGlyph /> {n.title}
              </button>
              <span className="mono muted">{n.words.toLocaleString()} words</span>
            </li>
          ))}
        </ol>
        {!subs.length && !notes.length && <p className="muted">This folder is empty.</p>}
        <NewRow
          label="New note here"
          placeholder="Note title"
          onCreate={(t) =>
            void run(async () => {
              const r = await ck.createNote(t, { where: 'notes', folder: folderId } as NotePlace)
              onTree(r.tree)
              app.navigate({ kind: 'note', id: r.noteId })
            })
          }
        />
        <NewRow label="New folder here" placeholder="Folder name" onCreate={(v) => void run(async () => moved(await ck.createNoteFolder(v, folderId)))} />
        {!subs.length && !notes.length && (
          <button
            className="linkish small"
            onClick={() =>
              void run(async () => {
                onTree(await ck.removeFolder(folderId))
                app.navigate(parent === NOTES_DIR ? { kind: 'page', name: 'outline.md' } : { kind: 'folder', id: parent })
              })
            }
          >
            Remove this empty folder
          </button>
        )}
      </div>
    </main>
  )
}

