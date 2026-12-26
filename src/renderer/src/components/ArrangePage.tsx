import { useEffect, useRef, useState } from 'react'
import type { ArrangeState } from '@shared/arrange'

const ck = window.ck

const HEADS: Record<ArrangeState['mode'], string> = {
  repair: 'Arranging a folder as a book',
  tidy: 'Arranging this book’s files',
  import: 'Importing a manuscript'
}

/**
 * Claude arranging a folder into a book: what it is looking at, then its plan
 * and the book as it will be, with Do it, an answer in words, or Cancel. Shown
 * over everything, with or without a book open.
 */
export function ArrangePage({ state, onClose }: { state: ArrangeState; onClose: () => void }): React.JSX.Element {
  const [answer, setAnswer] = useState('')
  const logEnd = useRef<HTMLDivElement>(null)
  useEffect(() => {
    logEnd.current?.scrollIntoView({ block: 'end' })
  }, [state.activity.length, state.phase])

  const busy = state.phase === 'looking' || state.phase === 'applying'
  const p = state.preview
  const chapters = p ? p.parts.reduce((n, x) => n + x.chapters.length, 0) : 0
  const scenes = p ? p.parts.reduce((n, x) => n + x.chapters.reduce((m, c) => m + c.scenes.length, 0), 0) : 0

  const send = (): void => {
    if (!answer.trim()) return
    void ck.reviseArrange(answer)
    setAnswer('')
  }

  return (
    <div className="arrange-back">
      <div className="arrange" role="dialog" aria-label={HEADS[state.mode]}>
        <header className="arrange-head">
          <div>
            <h1>{HEADS[state.mode]}</h1>
            <div className="arrange-source">{state.source}</div>
          </div>
          {state.phase !== 'done' && state.phase !== 'undone' && state.phase !== 'failed' && (
            <button className="btn" onClick={() => void ck.cancelArrange().then(onClose)} disabled={state.phase === 'applying'}>
              Cancel
            </button>
          )}
        </header>

        <div className="arrange-body">
          <section className="arrange-talk">
            {state.talk.map((t, i) => (
              <div key={i} className={`arrange-say arrange-say-${t.who}`}>
                <span className="arrange-who">{t.who === 'claude' ? 'Claude' : 'You'}</span>
                <p>{t.text}</p>
              </div>
            ))}
            {busy && (
              <div className="arrange-activity" aria-live="polite">
                {state.activity.slice(-8).map((a, i) => (
                  <div key={i}>{a}</div>
                ))}
                <div className="arrange-working">{state.phase === 'applying' ? 'Arranging the folder…' : 'Claude is looking…'}</div>
              </div>
            )}
            {state.phase === 'failed' && <div className="arrange-error">{state.error}</div>}
            {state.phase === 'plan' && state.plan && (
              <details className="arrange-steps">
                <summary>
                  {state.plan.steps.length} step{state.plan.steps.length === 1 ? '' : 's'}
                </summary>
                <ol>
                  {state.plan.steps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ol>
              </details>
            )}
            {state.phase === 'done' && (
              <div className="arrange-done">
                {state.mode === 'import'
                  ? 'The book is made and open. Your files are where they were.'
                  : `Done. The files as they were are kept in ${state.backup ?? 'the book’s hidden folder'}.`}
              </div>
            )}
            {state.phase === 'undone' && <div className="arrange-done">Put back. The folder is exactly as it was before.</div>}
            <div ref={logEnd} />
          </section>

          <section className="arrange-preview" aria-label="The book as it will be">
            {p ? (
              <>
                <div className="arrange-preview-head">
                  <strong>{p.title}</strong>
                  <span>
                    {chapters} chapter{chapters === 1 ? '' : 's'}, {scenes} scene{scenes === 1 ? '' : 's'}, {p.words.toLocaleString()} words
                  </span>
                </div>
                <ol className="arrange-tree">
                  {p.parts.map((part, i) => (
                    <li key={i} className={part.title ? 'arrange-part' : 'arrange-noparts'}>
                      {part.title && <div className="arrange-part-title">{part.title}</div>}
                      <ol>
                        {part.chapters.map((c, j) => (
                          <li key={j}>
                            <div className="arrange-chapter">{c.title}</div>
                            <ul>
                              {c.scenes.map((s, k) => (
                                <li key={k}>
                                  {s.title} <span className="arrange-words">{s.words.toLocaleString()}</span>
                                </li>
                              ))}
                              {c.notes > 0 && (
                                <li className="arrange-words">
                                  {c.notes} note{c.notes === 1 ? '' : 's'}
                                </li>
                              )}
                            </ul>
                          </li>
                        ))}
                      </ol>
                    </li>
                  ))}
                </ol>
                {p.notes.length > 0 && (
                  <div className="arrange-extra">
                    <div className="arrange-part-title">Notes</div>
                    <ul>
                      {p.notes.slice(0, 12).map((n) => (
                        <li key={n}>{n}</li>
                      ))}
                      {p.notes.length > 12 && <li className="arrange-words">and {p.notes.length - 12} more</li>}
                    </ul>
                  </div>
                )}
                {p.other.length > 0 && (
                  <div className="arrange-extra">
                    <div className="arrange-part-title">Left as they are</div>
                    <ul>
                      {p.other.map((n) => (
                        <li key={n}>{n}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : (
              <div className="arrange-empty">{busy ? 'The book as it will be shows here.' : ''}</div>
            )}
          </section>
        </div>

        <footer className="arrange-foot">
          {state.phase === 'plan' && (
            <>
              <input
                className="arrange-answer"
                value={answer}
                placeholder="Tell Claude what to change…"
                onChange={(e) => setAnswer(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && send()}
              />
              <button className="btn" onClick={send} disabled={!answer.trim()}>
                Send
              </button>
              <button className="btn btn-primary" onClick={() => void ck.applyArrange()}>
                Do it
              </button>
            </>
          )}
          {state.phase === 'done' && (
            <>
              <span className="arrange-note">Nothing was deleted and no words changed.</span>
              {state.canUndo && (
                <button className="btn" onClick={() => void ck.undoArrange()}>
                  Put it back
                </button>
              )}
              <button className="btn btn-primary" onClick={() => void ck.cancelArrange().then(onClose)}>
                Start writing
              </button>
            </>
          )}
          {(state.phase === 'failed' || state.phase === 'undone') && (
            <button className="btn btn-primary" onClick={() => void ck.cancelArrange().then(onClose)}>
              Close
            </button>
          )}
        </footer>
      </div>
    </div>
  )
}
