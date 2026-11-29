// Find a voice: for an author with no prose of their own, build the style
// page by picking between two versions of the same moment, round by round.
// The session is kept in the book (.cyberkitty/voice.json), so leaving the
// page or quitting loses nothing.

import { useEffect, useState } from 'react'
import { answered, dimensionName, openRound, VOICE_ENOUGH, VOICE_MIN_PICKS, type VoicePick, type VoiceRound, type VoiceSession } from '@shared/voice'
import type { ToolResult } from '@shared/types'
import { useApp } from '../appContext'

const ck = window.ck

export function VoicePage(): React.JSX.Element {
  const app = useApp()
  const [session, setSession] = useState<VoiceSession | null | undefined>(undefined)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [touchstones, setTouchstones] = useState('')
  const [wants, setWants] = useState('')
  const [texts, setTexts] = useState<{ a: string; b: string }>({ a: '', b: '' })
  const [comment, setComment] = useState('')
  const [confirmReset, setConfirmReset] = useState(false)

  const round = openRound(session ?? null)
  const picks = answered(session ?? null)

  useEffect(() => {
    void ck.getVoice().then(setSession)
  }, [])

  // A new pair resets the editable copies.
  useEffect(() => {
    if (round) setTexts({ a: round.a.text.trim(), b: round.b.text.trim() })
    setComment('')
  }, [round?.id])

  async function run<T>(label: string, fn: () => Promise<ToolResult<T>>): Promise<{ value: T | undefined } | null> {
    setBusy(label)
    setError(null)
    const res = await fn()
    setBusy(null)
    if (!res.ok) {
      setError(res.error ?? 'That did not work.')
      return null
    }
    return { value: res.value }
  }

  async function start(): Promise<void> {
    const s = await run('Claude is writing the first pair…', () => ck.startVoice(touchstones, wants))
    setSession(s?.value ?? (await ck.getVoice()))
  }

  async function next(): Promise<void> {
    const s = await run('Claude is writing the next pair…', () => ck.nextVoiceRound())
    if (s?.value) setSession(s.value)
  }

  async function pick(r: VoiceRound, p: VoicePick): Promise<void> {
    const edited = p === 'a' ? texts.a : p === 'b' ? texts.b : undefined
    setSession(await ck.pickVoice(r.id, p, edited, comment))
    await next()
  }

  async function writeUp(): Promise<void> {
    const s = await run('Claude is writing your style page…', () => ck.writeUpVoice())
    if (s?.value) {
      setSession(s.value)
      app.navigate({ kind: 'page', name: 'style.md' })
    }
  }

  async function plainDefault(): Promise<void> {
    const ok = await run('Writing the plain default…', () => ck.useDefaultVoice())
    if (ok) app.navigate({ kind: 'page', name: 'style.md' })
  }

  const header = (
    <header className="page-header">
      <div className="crumbs">
        <span className="crumb-parent">Direction</span>
        <span className="crumb-sep">/</span>
        <button className="crumb-parent linkish" onClick={() => app.navigate({ kind: 'page', name: 'style.md' })}>
          Style
        </button>
        <span className="crumb-sep">/</span>
        <span className="crumb-current">Find a voice</span>
      </div>
      <div className="header-right">
        {session && !confirmReset && (
          <button className="btn small" disabled={!!busy} onClick={() => setConfirmReset(true)}>
            Start over
          </button>
        )}
        {confirmReset && (
          <>
            <button
              className="btn small btn-primary"
              onClick={async () => {
                setSession(await ck.resetVoice())
                setConfirmReset(false)
              }}
            >
              Forget these rounds
            </button>
            <button className="linkish small" onClick={() => setConfirmReset(false)}>
              Cancel
            </button>
          </>
        )}
      </div>
    </header>
  )

  if (session === undefined) return <main className="page">{header}</main>

  return (
    <main className="page voice-page">
      {header}
      <div className="page-hint">
        For when you have no prose of your own to paste yet. Each round shows one moment from your book written two ways. Pick the one that sounds right, edit it first if a word is off, or say what is wrong with both. Your own writing pasted under Samples will always beat this.
      </div>
      <div className="scroll-page">
        {!session && (
          <section className="voice-intro">
            <h2>Find a voice</h2>
            <p>
              Claude writes short pairs of passages that differ in one way: how long the sentences run, how close the narration sits, plain or rich words, and so on. After about {VOICE_ENOUGH} rounds it writes a description of
              the voice you picked and keeps one or two of your favourite passages on the style page, as references for the writer. It will still sound a little like Claude; your edits are what pull it toward you.
            </p>
            <label className="voice-label" htmlFor="voice-touchstones">
              Books or authors whose prose you love <span className="muted">(optional)</span>
            </label>
            <textarea id="voice-touchstones" className="field" rows={2} placeholder="e.g. Ursula K. Le Guin, early Ishiguro" value={touchstones} onChange={(e) => setTouchstones(e.target.value)} />
            <label className="voice-label" htmlFor="voice-wants">
              Anything you already know you want or can't stand <span className="muted">(optional)</span>
            </label>
            <textarea id="voice-wants" className="field" rows={2} placeholder="e.g. first person; no purple prose" value={wants} onChange={(e) => setWants(e.target.value)} />
            <div className="row-end">
              {error && <span className="error-text">{error}</span>}
              <button className="btn" disabled={!!busy} onClick={() => void plainDefault()}>
                Use a plain default instead
              </button>
              <button className="btn btn-primary" disabled={!!busy} onClick={() => void start()}>
                {busy ?? 'Start'}
              </button>
            </div>
          </section>
        )}

        {session && (
          <>
            {round && (
              <section className="voice-round" aria-label={`Round ${picks.length + 1}`}>
                <div className="section-title">
                  Round {picks.length + 1}
                  {picks.length < VOICE_ENOUGH ? ` of about ${VOICE_ENOUGH}` : ''}
                </div>
                <p className="voice-moment">{round.moment}</p>
                <div className="voice-pair">
                  {(['a', 'b'] as const).map((side) => (
                    <div className="voice-passage" key={side}>
                      <div className="voice-side">{side.toUpperCase()}</div>
                      <textarea
                        className="voice-text"
                        aria-label={`Passage ${side.toUpperCase()}`}
                        value={texts[side]}
                        rows={Math.max(8, Math.ceil(texts[side].length / 62) + texts[side].split('\n').length)}
                        onChange={(e) => setTexts((t) => ({ ...t, [side]: e.target.value }))}
                      />
                      <div className="row-end">
                        {texts[side] !== round[side].text.trim() && <span className="muted small-text">edited</span>}
                        <button className="btn btn-primary" disabled={!!busy} onClick={() => void pick(round, side)}>
                          This one
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <input className="field voice-comment" placeholder="What would make it better? (optional)" value={comment} onChange={(e) => setComment(e.target.value)} />
                <div className="row-end">
                  {error && <span className="error-text">{error}</span>}
                  <button className="btn" disabled={!!busy} onClick={() => void pick(round, 'neither')}>
                    Neither
                  </button>
                  <button className="btn" disabled={!!busy} onClick={() => void pick(round, 'either')}>
                    Either is fine
                  </button>
                </div>
              </section>
            )}
            {!round && (
              <div className="row-end voice-waiting">
                {error && <span className="error-text">{error}</span>}
                {busy ? (
                  <span className="muted">
                    <span className="pulse" /> {busy}
                  </span>
                ) : (
                  <button className="btn" onClick={() => void next()}>
                    Another pair
                  </button>
                )}
              </div>
            )}

            <section className="voice-finish">
              <div className="row-between">
                <span className="muted">
                  {picks.length === 0
                    ? 'Your picks will build up here.'
                    : picks.length < VOICE_MIN_PICKS
                      ? `${VOICE_MIN_PICKS - picks.length} more ${VOICE_MIN_PICKS - picks.length === 1 ? 'pick' : 'picks'} before Claude can write it up.`
                      : picks.length < VOICE_ENOUGH
                        ? 'Enough to write up, though a few more rounds will sharpen it.'
                        : 'That is usually enough. Keep going if it is not there yet.'}
                  {session.writtenAt ? ' Already written to the style page once; writing again adds to it.' : ''}
                </span>
                <button className="btn btn-primary" disabled={!!busy || picks.length < VOICE_MIN_PICKS} onClick={() => void writeUp()}>
                  Write my style page
                </button>
              </div>
              {picks.length > 0 && (
                <ol className="voice-history">
                  {session.rounds.map((r) =>
                    r.pick ? (
                      <li key={r.id}>
                        <span className="voice-dim">{dimensionName(r.dimension)}</span>
                        <span className="muted"> {r.question}</span>
                        <div>
                          {r.pick === 'neither' ? (
                            <span>
                              Neither: <s>{r.a.label}</s>, <s>{r.b.label}</s>
                            </span>
                          ) : r.pick === 'either' ? (
                            <span>
                              Either: {r.a.label}, {r.b.label}
                            </span>
                          ) : (
                            <span>
                              <strong>{(r.pick === 'a' ? r.a : r.b).label}</strong> over {(r.pick === 'a' ? r.b : r.a).label}
                              {r.edited ? ', edited' : ''}
                            </span>
                          )}
                          {r.comment && <span className="muted"> · “{r.comment}”</span>}
                        </div>
                      </li>
                    ) : null
                  )}
                </ol>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  )
}
