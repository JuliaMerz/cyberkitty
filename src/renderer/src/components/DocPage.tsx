// A book page in one editor: the direction pages (summary, theme, tropes,
// characters, outline), the style page, the planned bible, and Claude's
// notebook (whose fresh lines stay shaded until the author leaves the page).

import { useEffect, useState } from 'react'
import { DIRECTION_PAGES, isNotebookFresh, NOTEBOOK_PAGE, NOTEBOOK_TITLE, type Alert, type BookTree, type DocRef, type PageName } from '@shared/types'
import { inlineSamples, styleHasVoice } from '@shared/style'
import { useApp } from '../appContext'
import { DocEditor } from './DocEditor'
import { KeyBar, stepTo, useCounts } from './KeyBar'
import { SamplesPanel } from './SamplePage'

const ck = window.ck

const PLACEHOLDERS: Partial<Record<PageName, string>> = {
  'summary.md': 'What the book is, in a paragraph or two. It can change as the story finds itself.',
  'theme.md': 'What the book is about underneath the plot.',
  'tropes.md': '- Trope: played straight, or how it is turned',
  'characters.md': '## Name\n\nWho they are, what they want, how they talk.\n\nArc: where they start, where they end.',
  'outline.md': 'As loose or as tight as you like. Chapter by chapter, or just the big turns. It is normal for it to go stale as you write.'
}

export function DocPage({
  name,
  reveal,
  extra,
  tree,
  onTree
}: {
  name: PageName
  reveal?: { quote: string; n: number } | null
  extra?: React.ReactNode
  tree?: BookTree
  onTree?: (t: BookTree) => void
}): React.JSX.Element {
  const app = useApp()
  const meta = DIRECTION_PAGES.find((p) => p.name === name)
  const notebook = name === NOTEBOOK_PAGE
  const title = meta?.title ?? (name === 'bible.md' ? 'Planned bible' : notebook ? NOTEBOOK_TITLE : name.replace('.md', ''))
  const hint =
    meta?.hint ??
    (notebook
      ? 'Claude’s own working notes: how you work together, what you decided and why, open questions, and what it is holding. Claude writes here directly, and new lines stay shaded until you have looked. Edit anything: your changes stick, and every Claude reads this page.'
      : undefined)
  const ref: DocRef = { kind: 'page', name }
  const [tick, setTick] = useState(0)
  const counts = useCounts([ref], tick)
  const [alerts, setAlerts] = useState<Alert[]>([])

  useEffect(() => {
    const load = (): void => void ck.getAlerts().then(setAlerts)
    load()
    return ck.onDataChanged((w) => w === 'alerts' && load())
  }, [])

  // The style page offers Find a voice, and says so plainly while it has no voice at all.
  // Its samples are pages of their own, listed above the editor; samples still written on the page can move out.
  const [styleText, setStyleText] = useState<string | null>(null)
  useEffect(() => {
    if (name === 'style.md') void ck.readDoc(ref).then((d) => setStyleText(d.text ?? ''))
  }, [name, tree?.samples.length])
  const hasSamples = !!tree?.samples.some((s) => s.words > 0)
  const voiceless = name === 'style.md' && styleText !== null && !styleHasVoice(styleText) && !hasSamples
  const inline = name === 'style.md' && styleText !== null && inlineSamples(styleText) !== null

  const diverged = alerts.filter((a) => a.status === 'open' && a.kind === 'diverged').length
  const samples = alerts.filter((a) => a.status === 'open' && a.kind === 'style-sample')

  return (
    <main className="page">
      <header className="page-header">
        <div className="crumbs">
          <span className="crumb-parent">{name === 'bible.md' ? 'Book' : notebook ? 'Notes' : 'Direction'}</span>
          <span className="crumb-sep">/</span>
          <span className="crumb-current">{title}</span>
        </div>
        {extra}
        <div className="header-right">
          {name === 'outline.md' && diverged > 0 && (
            <button className="chip chip-orange" onClick={() => app.navigate({ kind: 'alerts' })}>
              {diverged} diverged
            </button>
          )}
          {name === 'style.md' && (
            <button className="btn small" onClick={() => app.navigate({ kind: 'voice' })}>
              Find a voice
            </button>
          )}
          <span className="mono muted">{name}</span>
        </div>
      </header>
      {hint && <div className="page-hint">{hint}</div>}
      {name === 'style.md' && tree && onTree && <SamplesPanel tree={tree} inline={inline} onTree={onTree} />}
      {name === 'style.md' && voiceless && (
        <div className="notice notice-info">
          <span>
            No samples or description yet, so the writer has only the ban list to go on. Add a sample of your own prose, or{' '}
            <button className="linkish" onClick={() => app.navigate({ kind: 'voice' })}>
              find a voice by picking between passages
            </button>
            .
          </span>
        </div>
      )}
      {name === 'style.md' && samples.length > 0 && (
        <div className="notice notice-info">
          <span>
            Claude proposes a passage you wrote as a style sample.{' '}
            <button className="linkish" onClick={() => app.navigate({ kind: 'alerts', id: samples[0].id })}>
              Review it
            </button>
          </span>
        </div>
      )}
      <div className="single-pane">
        <DocEditor
          docRef={ref}
          kind="page"
          initial={`# ${title}\n\n`}
          placeholder={PLACEHOLDERS[name]}
          place={{ label: title, page: 'page', pageName: name }}
          reveal={reveal}
          clearOnLeave={notebook ? isNotebookFresh : undefined}
          onUpdate={(u) => {
            if (u.docChanged || u.transactions.some((t) => t.effects.length)) setTick((t) => t + 1)
            if (u.docChanged && name === 'style.md') setStyleText(u.state.doc.toString())
          }}
          onView={() => setTick((t) => t + 1)}
        />
      </div>
      <KeyBar counts={counts} onStep={(k) => stepTo([ref], k)} acceptRefs={[ref]} />
    </main>
  )
}
