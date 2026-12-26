// The model gateway: the one module that talks to Anthropic. It streams,
// places cache breakpoints, handles refusals and errors, enforces the daily
// cap on background work and logs cost per task.

import Anthropic from '@anthropic-ai/sdk'
import type { BetaContentBlock, BetaMessage, BetaMessageParam, BetaTextBlockParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { costUsd, promptTokens } from '@shared/pricing'
import type { SpendSummary, WebSource } from '@shared/types'
import type { LaneSetting } from '@shared/types'
import { addSpend, getApiKey, getSpend } from './settings'
import { fake } from './fake'

export type SystemBlocks = BetaTextBlockParam[]
/** A request's user turn: plain text, or blocks (history batches, then the task). */
export type UserContent = string | BetaTextBlockParam[]

/** The user turn as plain text, for the stand-in model. */
export function userText(u: UserContent): string {
  return typeof u === 'string' ? u : u.map((b) => b.text).join('\n\n')
}

export class NoKeyError extends Error {
  constructor() {
    super('Add your Anthropic API key in Settings to let Claude work.')
  }
}

export class CapError extends Error {
  constructor() {
    super('Background work paused: today’s spending cap is reached. Raise it in Settings, or wait until tomorrow.')
  }
}

export class RefusedError extends Error {
  constructor() {
    super('Claude declined this request. Rephrase it, or pick another model for this kind of work in Settings and try again.')
  }
}

// Read without writing `process.env`: the web build's bundler replaces that with an empty object, which left ?fake dead on the iPad build.
const FAKE = (): boolean => {
  const proc = (globalThis as { process?: object }).process
  return Boolean(proc && (Reflect.get(proc, 'env') as Record<string, string | undefined> | undefined)?.CYBERKITTY_FAKE_WRITER)
}
/** Whether the local stand-in replaces Claude (tests and demos). */
export const isFake = FAKE
const BETAS = ['server-side-fallback-2026-07-01']

let onSpend: ((s: SpendSummary) => void) | null = null
export function setSpendListener(fn: (s: SpendSummary) => void): void {
  onSpend = fn
}

async function client(): Promise<Anthropic> {
  const apiKey = await getApiKey()
  if (!apiKey) throw new NoKeyError()
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true })
}

async function record(model: string, usage: Parameters<typeof costUsd>[1]): Promise<number> {
  const usd = costUsd(model, usage)
  if (usd > 0) onSpend?.(await addSpend(usd, promptTokens(usage)))
  return usd
}

/**
 * Checks a key before it is saved, with the cheapest call there is (listing
 * one model, which is free). Only a key Anthropic turns down counts as bad: if
 * Anthropic cannot be reached, the key is saved and the author is told it is
 * unchecked.
 */
export async function checkKey(apiKey: string): Promise<{ ok: true } | { ok: false; bad: boolean; message: string }> {
  if (FAKE()) return { ok: true }
  try {
    await new Anthropic({ apiKey, maxRetries: 1, timeout: 15_000, dangerouslyAllowBrowser: true }).models.list({ limit: 1 })
    return { ok: true }
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError)
      return { ok: false, bad: true, message: 'Anthropic did not accept this key. Check that it was copied whole, from console.anthropic.com.' }
    return { ok: false, bad: false, message: `Saved, but CyberKitty could not check it just now: ${describeError(err)}` }
  }
}

/** Whether Claude can be called at all: a key is set, or the stand-in model is on. */
export async function canCall(): Promise<boolean> {
  return FAKE() || Boolean(await getApiKey())
}

export async function checkCap(): Promise<void> {
  const s = await getSpend()
  if (s.capUsd > 0 && s.todayUsd >= s.capUsd) throw new CapError()
}

export interface StreamTextArgs {
  lane: LaneSetting
  system: SystemBlocks
  user: UserContent
  maxTokens: number
  signal?: AbortSignal
  onText?: (delta: string) => void
  background?: boolean
}

export interface StreamTextResult {
  text: string
  model: string
  costUsd: number
  refused: boolean
}

/** One streamed text reply. */
export async function streamText(args: StreamTextArgs): Promise<StreamTextResult> {
  if (args.background) await checkCap()
  if (FAKE()) return fake.text({ ...args, user: userText(args.user) })
  const c = await client()
  // Dark fiction can trip a safety classifier. Server-side fallback reruns a
  // declined request on a model that will take it, inside the same call.
  const stream = c.beta.messages.stream(
    {
      model: args.lane.model,
      max_tokens: args.maxTokens,
      betas: BETAS,
      fallbacks: 'default',
      output_config: { effort: args.lane.effort },
      system: args.system,
      messages: [{ role: 'user', content: args.user }]
    },
    { signal: args.signal }
  )
  let text = ''
  stream.on('text', (delta) => {
    text += delta
    args.onText?.(delta)
  })
  const final = await stream.finalMessage()
  return { text, model: final.model, costUsd: await record(final.model, final.usage), refused: final.stop_reason === 'refusal' }
}

/** A reply in a JSON shape, for anything the app parses. Replaces v1's regex parsing. */
export async function structured<T>(args: {
  lane: LaneSetting
  system: SystemBlocks
  user: UserContent
  schema: Record<string, unknown>
  maxTokens?: number
  signal?: AbortSignal
  background?: boolean
  fakeKey: string
}): Promise<T> {
  if (args.background) await checkCap()
  if (FAKE()) return fake.structured(args.fakeKey, userText(args.user)) as T
  const c = await client()
  let final = await askStructured(c, args)
  // Opus and Sonnet 5.6 stop this way when a reply never matched the schema. Such a reply is thrown away; asking again can work.
  if (offSchema(final)) final = await askStructured(c, args)
  if (final.stop_reason === 'refusal') throw new RefusedError()
  const text = offSchema(final) ? '' : final.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error('Claude’s reply could not be read. Try again.')
  }
}

/** The installed SDK's types do not list this stop reason yet. */
const offSchema = (m: BetaMessage): boolean => (m.stop_reason as string | null) === 'schema_enforcement_failed'

async function askStructured(c: Anthropic, args: Omit<Parameters<typeof structured>[0], 'fakeKey'>): Promise<BetaMessage> {
  const stream = c.beta.messages.stream(
    {
      model: args.lane.model,
      max_tokens: args.maxTokens ?? 32000,
      betas: BETAS,
      fallbacks: 'default',
      output_config: { effort: args.lane.effort, format: { type: 'json_schema', schema: args.schema } },
      system: args.system,
      messages: [{ role: 'user', content: args.user }]
    },
    { signal: args.signal }
  )
  const final = await stream.finalMessage()
  await record(final.model, final.usage)
  return final
}

export interface AgentTurnArgs {
  lane: LaneSetting
  system: SystemBlocks
  tools: BetaToolUnion[]
  messages: BetaMessageParam[]
  signal?: AbortSignal
  onText?: (delta: string) => void
  /** A web search or a page read, as it starts. They run at Anthropic, inside the request. */
  onWeb?: (w: WebUse) => void
}

export type WebUse = { kind: 'search'; query: string } | { kind: 'fetch'; url: string }

export interface AgentTurnResult {
  content: BetaContentBlock[]
  stopReason: string | null
  model: string
  costUsd: number
  /** The whole prompt's size in tokens, cached or not. */
  promptTokens?: number
  /** Web pages the reply cites or read, in order, once each. */
  sources?: WebSource[]
}

/**
 * The web tools for a model: the newer versions filter results with code
 * before they reach the context; models without them get the basic ones.
 */
export function webTools(model: string): BetaToolUnion[] {
  const filtering = !/haiku/.test(model)
  return filtering
    ? [
        { type: 'web_search_20260209', name: 'web_search', max_uses: 8 },
        { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 8 }
      ]
    : [
        { type: 'web_search_20250305', name: 'web_search', max_uses: 8 },
        { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 8 }
      ]
}

/** What a server tool call is, for the chat. */
export function webUse(b: BetaContentBlock): WebUse | null {
  if (b.type !== 'server_tool_use') return null
  const input = (b.input ?? {}) as { query?: unknown; url?: unknown }
  if (b.name === 'web_search' && typeof input.query === 'string') return { kind: 'search', query: input.query }
  if (b.name === 'web_fetch' && typeof input.url === 'string') return { kind: 'fetch', url: input.url }
  return null
}

/** The pages a reply drew on: every search result it cites and every page it read. */
export function webSources(content: BetaContentBlock[]): WebSource[] {
  const out = new Map<string, WebSource>()
  for (const b of content) {
    if (b.type === 'text')
      for (const c of b.citations ?? []) if (c.type === 'web_search_result_location' && !out.has(c.url)) out.set(c.url, { url: c.url, title: c.title || c.url })
    if (b.type === 'web_fetch_tool_result' && b.content.type === 'web_fetch_result' && !out.has(b.content.url))
      out.set(b.content.url, { url: b.content.url, title: b.content.content.title || b.content.url })
  }
  return [...out.values()]
}

/** Whether the API turned a request down because web search or fetch is switched off for the organization. */
export function isWebDisabled(err: unknown): boolean {
  return isBadRequest(err) && /web (search|fetch)/i.test(err instanceof Error ? err.message : String(err))
}

/** One request of the planner's agent loop. The caller runs tools and loops. */
export async function agentTurn(args: AgentTurnArgs): Promise<AgentTurnResult> {
  if (FAKE()) {
    const r = await fake.agent(args)
    for (const b of r.content) {
      const w = webUse(b)
      if (w) args.onWeb?.(w)
    }
    return { ...r, sources: webSources(r.content) }
  }
  const c = await client()
  const stream = c.beta.messages.stream(
    {
      model: args.lane.model,
      max_tokens: 64000,
      betas: BETAS,
      fallbacks: 'default',
      output_config: { effort: args.lane.effort },
      system: args.system,
      tools: args.tools,
      messages: args.messages,
      // The growing conversation is cached automatically. One hour, like the
      // system blocks before it (longer TTLs must come first): the author
      // replies at a human pace, often more than five minutes apart.
      cache_control: { type: 'ephemeral', ttl: '1h' }
    },
    { signal: args.signal }
  )
  // Text after a web search is a new paragraph; text split by citations is not.
  let wrote = false
  let afterTool = false
  stream.on('streamEvent', (e) => {
    if (e.type !== 'content_block_start') return
    if (e.content_block.type === 'text') {
      if (afterTool && wrote) args.onText?.('\n\n')
      afterTool = false
    } else if (e.content_block.type !== 'thinking' && e.content_block.type !== 'redacted_thinking') afterTool = true
  })
  stream.on('contentBlock', (b) => {
    const w = webUse(b)
    if (w) args.onWeb?.(w)
  })
  stream.on('text', (delta) => {
    if (delta) wrote = true
    args.onText?.(delta)
  })
  const final = await stream.finalMessage()
  const u = final.usage
  return {
    content: final.content,
    stopReason: final.stop_reason,
    model: final.model,
    costUsd: await record(final.model, u),
    promptTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    sources: webSources(final.content)
  }
}

export function describeError(err: unknown): string {
  if (err instanceof NoKeyError || err instanceof CapError || err instanceof RefusedError) return err.message
  if (err instanceof Anthropic.AuthenticationError) return 'Anthropic did not accept the API key. Check it in Settings.'
  if (err instanceof Anthropic.RateLimitError) return 'Anthropic is rate limiting this key. Try again in a minute.'
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach Anthropic. Check the connection and try again.'
  if (err instanceof Anthropic.APIUserAbortError) return 'Stopped.'
  if (err instanceof Anthropic.APIError) {
    // The body is {type: 'error', error: {type, message}}; an error that arrives mid-stream has no status.
    const body = (err.error as { error?: { type?: string; message?: string } } | undefined)?.error
    const status = err.status ?? 0
    if (status === 529 || status >= 500 || body?.type === 'overloaded_error' || body?.type === 'api_error')
      return 'Claude is busy right now. Try again in a moment.'
    if (err instanceof Anthropic.PermissionDeniedError) return `Anthropic refused this key for that request${body?.message ? `: ${body.message}` : '.'}`
    if (err instanceof Anthropic.NotFoundError) return `Anthropic does not know that model or endpoint${body?.message ? `: ${body.message}` : '.'} Check the models in Settings.`
    return `Anthropic could not take that request: ${body?.message ?? err.message}`
  }
  return err instanceof Error ? err.message : String(err)
}

/** The API rejected the request itself (as opposed to a passing failure). */
export function isBadRequest(err: unknown): boolean {
  return err instanceof Anthropic.BadRequestError
}

export function isAbort(err: unknown): boolean {
  return err instanceof Anthropic.APIUserAbortError || (err instanceof Error && err.name === 'AbortError')
}
