// A style sample: a page of the author's own prose in style/, which every
// writer call reads with the style page. One editor, like a note. Claude's
// words never go in here, so the samples stay the author's voice.

import { useState } from 'react'
import type { BookTree, DocRef, NoteRef } from '@shared/types'
import { useApp } from '../appContext'
import { DocEditor } from './DocEditor'
import { KeyBar, stepTo, useCounts } from './KeyBar'

const ck = window.ck

export function SamplePage({ sample, reveal, onTree }: { sample: NoteRef; reveal?: { quote: string; n: number } | null; onTree: (t: BookTree) => void }): React.JSX.Element {
  const app = useApp()
  const ref: DocRef = { kind: 'note', id: sample.id }
  const [tick, setTick] = useState(0)
  const counts = useCounts([ref], tick)
  const [confirm, setConfirm] = useState(false)

  async function remove(): Promise<void> {
    onTree(await ck.removeSample(sample.id))
    app.navigate({ kind: 'page', name: 'style.md' })
  }

  return (
    <main className="page">
      <header className="page-header">
        <div className="crumbs">
          <span className="crumb-parent">Direction</span>
          <span className="crumb-sep">/</span>
          <button className="crumb-parent linkish" onClick={() => app.navigate({ kind: 'page', name: 'style.md' })}>
            Style
          </button>
          <span className="crumb-sep">/</span>
          <span className="crumb-current">{sample.title}</span>
        </div>
        <div className="header-right">
          <span className="mono muted">{sample.words.toLocaleString()} words</span>
          {confirm ? (
            <>
              <button className="btn small sample-remove-yes" onClick={() => void remove()}>
                Remove it
              </button>
              <button className="linkish small" onClick={() => setConfirm(false)}>
                Keep
              </button>
            </>
          ) : (
            <button className="btn small sample-remove" onClick={() => setConfirm(true)} title="Take this sample out of the style. History keeps a copy.">
              Remove
            </button>
          )}
        </div>
      </header>
      <div className="page-hint">
        <span className="mono">{sample.id}</span> · A style sample: your own prose, which the writer matches in every call. Claude reads it and never writes in it. Rename it by changing its first heading.
      </div>
      <div className="single-pane">
        <DocEditor
          docRef={ref}
          kind="page"
          initial={`# ${sample.title}\n\n`}
          placeholder="Paste a passage of your own prose here."
          place={{ label: `${sample.title} (a style sample)`, page: 'note', noteId: sample.id }}
          reveal={reveal}
          onUpdate={(u) => (u.docChanged || u.transactions.some((t) => t.effects.length)) && setTick((t) => t + 1)}
          onView={() => setTick((t) => t + 1)}
        />
      </div>
      <KeyBar counts={counts} onStep={(k) => stepTo([ref], k)} acceptRefs={[ref]} />
    </main>
  )
}

/** The style page's list of samples, with ways to add more. */
export function SamplesPanel({ tree, inline, onTree }: { tree: BookTree; inline: boolean; onTree: (t: BookTree) => void }): React.JSX.Element {
  const app = useApp()
  const [error, setError] = useState<string | null>(null)
  const words = tree.samples.reduce((n, s) => n + s.words, 0)

  async function run(fn: () => Promise<{ tree: BookTree; id?: string; ids?: string[] } | null>): Promise<void> {
    setError(null)
    try {
      const r = await fn()
      if (!r) return
      onTree(r.tree)
      const go = r.id ?? (r.ids?.length === 1 ? r.ids[0] : undefined)
      if (go) app.navigate({ kind: 'note', id: go })
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err))
    }
  }

  return (
    <section className="samples-panel" aria-label="Style samples">
      <div className="samples-head">
        <span className="samples-label">Samples</span>
        <span className="mono muted">
          {tree.samples.length ? `${tree.samples.length} ${tree.samples.length === 1 ? 'page' : 'pages'} · ${words.toLocaleString()} words` : 'none yet'}
        </span>
        <span className="samples-actions">
          <button className="btn small samples-new" onClick={() => void run(() => ck.createSample('New sample'))}>
            New sample
          </button>
          <button className="btn small" onClick={() => void run(() => ck.importSamplesDialog())} title="Bring in Markdown or text files of your own prose, one sample each">
            Import files…
          </button>
        </span>
      </div>
      {tree.samples.length > 0 ? (
        <ul className="sample-cards">
          {tree.samples.map((s) => (
            <li key={s.id} className="note-card sample-card">
              <button className="linkish note-card-title" onClick={() => app.navigate({ kind: 'note', id: s.id })}>
                {s.title}
              </button>
              <span className="mono muted">{s.words.toLocaleString()} words</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted samples-empty">
          Your own prose, a page per piece: a few thousand words in all, a finished short story is a good start. Claude matches these more closely than anything written about them. Import files, or make a new sample and paste.
        </p>
      )}
      {inline && (
        <div className="notice notice-info">
          <span>
            This page still has samples written on it.{' '}
            <button className="linkish samples-move" onClick={() => void run(() => ck.samplesFromStylePage())}>
              Move them into pages of their own
            </button>{' '}
            (one per ### heading), so this page keeps only the description and ban list.
          </span>
        </div>
      )}
      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}
    </section>
  )
}
