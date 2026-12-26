import type { Settings } from './types'

// Recommended defaults, from the spec's "Model choices". Judgment calls, not
// measurements; the style eval will replace them.
export const DEFAULT_SETTINGS: Settings = {
  lanes: {
    planner: { model: 'claude-opus-5-6', effort: 'medium' },
    writer: { model: 'claude-sonnet-5-6', effort: 'medium' },
    writerQuick: { model: 'claude-sonnet-5-6', effort: 'low' },
    quick: { model: 'claude-haiku-5-5', effort: 'low' },
    background: { model: 'claude-opus-5-6', effort: 'high' }
  },
  dailyCapUsd: 5,
  lastBook: null,
  sceneView: 'both',
  settleSeconds: 30,
  scanIdleMinutes: 10,
  alternativesAhead: false,
  reviewWhenSeen: false,
  ghostText: false,
  blockingHelp: 'some',
  webSearch: true
}

/**
 * Defaults that a newer model replaced. Any saved setting stores every lane's
 * model, so an install that only ever changed the spending cap would stay on
 * these for good; `loadSettings` moves them up once. When a default changes,
 * add the old one here and raise the generation.
 */
export const REPLACED_DEFAULTS: Record<string, string> = {
  'claude-opus-5-5': 'claude-opus-5-6',
  'claude-sonnet-5-5': 'claude-sonnet-5-6'
}
/** Saved beside the settings: the generation of defaults they have been moved to. */
export const MODEL_GENERATION = 1

export const LANE_LABELS: Record<keyof Settings['lanes'], { name: string; tasks: string }> = {
  planner: { name: 'Planner', tasks: 'Chat, outline, blocking help, change specs, settling' },
  writer: { name: 'Writer', tasks: 'Scene drafts, texture, rewrites' },
  writerQuick: { name: 'Writer, quick tools', tasks: 'Sentence alternatives, humanize tools' },
  quick: { name: 'Quick tools', tasks: 'Tell detector, ghost text' },
  background: { name: 'Background', tasks: 'Whole-book consistency scan' }
}
