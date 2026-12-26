// App settings and the API key. Both live in the app's user-data folder, never
// in the book folder. The key is encrypted with the operating system's
// keychain through Electron's safeStorage.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import { DEFAULT_SETTINGS, MODEL_GENERATION, REPLACED_DEFAULTS } from '@shared/defaults'
import type { KeyStatus, Lane, LaneSetting, Settings, SpendSummary } from '@shared/types'

const dir = (): string => app.getPath('userData')

let cached: Settings | null = null
let sessionKey: string | null = null

/** Lanes saved before the current defaults move to the models that replaced theirs, keeping their effort. */
function moveUp(lanes: Partial<Settings['lanes']>): Partial<Settings['lanes']> {
  const moved = Object.entries(lanes).map(([lane, l]): [Lane, LaneSetting] => [lane as Lane, { ...l, model: REPLACED_DEFAULTS[l.model] ?? l.model }])
  return Object.fromEntries(moved) as Partial<Settings['lanes']>
}

export async function loadSettings(): Promise<Settings> {
  if (cached) return cached
  try {
    const { modelGeneration = 0, ...raw } = JSON.parse(await fs.readFile(path.join(dir(), 'settings.json'), 'utf8')) as Partial<Settings> & { modelGeneration?: number }
    // Once only: saving records the generation, so an older model picked after that stays.
    const lanes = modelGeneration < MODEL_GENERATION ? moveUp(raw.lanes ?? {}) : raw.lanes
    cached = {
      ...DEFAULT_SETTINGS,
      ...raw,
      lanes: { ...DEFAULT_SETTINGS.lanes, ...lanes }
    }
  } catch {
    cached = structuredClone(DEFAULT_SETTINGS)
  }
  return cached
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const cur = await loadSettings()
  cached = { ...cur, ...patch, lanes: { ...cur.lanes, ...(patch.lanes ?? {}) } }
  await fs.mkdir(dir(), { recursive: true })
  await fs.writeFile(path.join(dir(), 'settings.json'), JSON.stringify({ ...cached, modelGeneration: MODEL_GENERATION }, null, 2))
  return cached
}

const keyFile = (): string => path.join(dir(), 'anthropic-key.bin')

/** Why the saved key could not be read, when it could not; cleared once a key is read or saved. */
let keyProblem: string | null = null
let loaded = false

async function encryption(): Promise<boolean> {
  try {
    return await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    return false
  }
}

export async function setApiKey(key: string): Promise<KeyStatus> {
  const trimmed = key.trim()
  sessionKey = trimmed || null
  keyProblem = null
  loaded = true
  if (!trimmed) {
    await fs.rm(keyFile(), { force: true })
    return keyStatus()
  }
  // Without a keychain the key is kept for this session only, never in plain text.
  if (!(await encryption())) return keyStatus()
  await fs.mkdir(dir(), { recursive: true })
  const sealed = await safeStorage.encryptStringAsync(trimmed)
  await fs.writeFile(keyFile(), sealed)
  // Read it back as the next start will, so a key that will not survive a restart is caught now.
  try {
    const back = await safeStorage.decryptStringAsync(await fs.readFile(keyFile()))
    if (back.result !== trimmed) keyProblem = 'The saved copy did not read back the same, so it may not survive a restart.'
  } catch (err) {
    keyProblem = `The saved copy could not be read back (${err instanceof Error ? err.message : String(err)}), so it may not survive a restart.`
  }
  return keyStatus()
}

async function loadKey(): Promise<void> {
  if (loaded) return
  loaded = true
  let sealed: Buffer
  try {
    sealed = await fs.readFile(keyFile())
  } catch {
    return // no saved key
  }
  if (!(await encryption())) {
    keyProblem = 'A key is saved, but this computer’s keychain is not available to CyberKitty right now, so it cannot be read.'
    loaded = false // try again next time: the keychain may come up later
    return
  }
  try {
    const r = await safeStorage.decryptStringAsync(sealed)
    sessionKey = r.result || null
    // The keychain changed its key since: store it again under the new one.
    if (r.shouldReEncrypt && r.result) await fs.writeFile(keyFile(), await safeStorage.encryptStringAsync(r.result))
  } catch (err) {
    keyProblem = `The saved key could not be read (${err instanceof Error ? err.message : String(err)}). Paste it again.`
  }
}

export async function getApiKey(): Promise<string | null> {
  if (sessionKey) return sessionKey
  await loadKey()
  return sessionKey ?? (process.env.ANTHROPIC_API_KEY || null)
}

/** Where the key in use comes from, for Settings. Never the key itself: only its last four characters. */
export async function keyStatus(): Promise<KeyStatus> {
  await loadKey()
  const tail = (k: string): string => k.slice(-4)
  const saved = await fs
    .access(keyFile())
    .then(() => true)
    .catch(() => false)
  if (sessionKey) return { source: saved ? 'saved' : 'session', last4: tail(sessionKey), ...(keyProblem ? { problem: keyProblem } : {}) }
  if (process.env.ANTHROPIC_API_KEY) return { source: 'env', last4: tail(process.env.ANTHROPIC_API_KEY), ...(keyProblem ? { problem: keyProblem } : {}) }
  return { source: 'none', ...(keyProblem ? { problem: keyProblem } : {}) }
}

// Spend, per day, across books. The meter is for the author, who pays.
const spendFile = (): string => path.join(dir(), 'spend.json')

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

type Tokens = NonNullable<SpendSummary['tokens']>
const tokensFile = (): string => path.join(dir(), 'tokens.json')

async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

export async function addSpend(usd: number, tokens?: Tokens): Promise<SpendSummary> {
  const data = await readJsonFile<Record<string, number>>(spendFile(), {})
  data[today()] = (data[today()] ?? 0) + usd
  await fs.mkdir(dir(), { recursive: true })
  await fs.writeFile(spendFile(), JSON.stringify(data))
  const all = await readJsonFile<Record<string, Tokens>>(tokensFile(), {})
  const cur = all[today()] ?? { uncached: 0, cacheRead: 0, cacheWrite: 0 }
  if (tokens) {
    all[today()] = { uncached: cur.uncached + tokens.uncached, cacheRead: cur.cacheRead + tokens.cacheRead, cacheWrite: cur.cacheWrite + tokens.cacheWrite }
    await fs.writeFile(tokensFile(), JSON.stringify(all))
  }
  return { todayUsd: data[today()], capUsd: (await loadSettings()).dailyCapUsd, tokens: all[today()] ?? cur }
}

export async function getSpend(): Promise<SpendSummary> {
  const todayUsd = (await readJsonFile<Record<string, number>>(spendFile(), {}))[today()] ?? 0
  const tokens = (await readJsonFile<Record<string, Tokens>>(tokensFile(), {}))[today()]
  return { todayUsd, capUsd: (await loadSettings()).dailyCapUsd, tokens }
}
