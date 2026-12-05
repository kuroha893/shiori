import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { net } from 'electron'
import { CLAUDE_EFFORTS, CLAUDE_MODELS, DEEPSEEK_EFFORTS, DEEPSEEK_MODELS, GEMINI_EFFORTS, normalizeModel, parseModel, pickEffort, pickModel, PROVIDER_NAMES, type ModelOption, type ModelUse, type Provider, type ServiceStatus } from '../shared/models'
import { claudeStatus, openConversation, runClaude, type Conversation } from './claude'
import { codexAccount, findCodex, isDesktopCodex, openCodexConversation, runCodex, type Activity, type CodexModel } from './codex'
import { forgetGeminiSession, geminiModels, geminiStatus, openGeminiConversation, runGemini } from './gemini'
import { getSettings } from './settings'

/*
 * One way in for every AI run, whichever service the chosen model belongs to. Claude and DeepSeek go through
 * Claude Code, ChatGPT through Codex, Gemini through Gemini CLI.
 */

export type { Activity }

export const DEEPSEEK_URL = process.env.DEEPSEEK_API_URL ?? 'https://api.deepseek.com'

/** Claude Code pointed at DeepSeek: every model name it might use maps to the one DeepSeek model that sees images. */
function deepseekEnv(model: string): NodeJS.ProcessEnv {
  const api = DEEPSEEK_MODELS.find((m) => m.id === model)?.api ?? DEEPSEEK_MODELS[0].api
  return {
    ANTHROPIC_BASE_URL: `${DEEPSEEK_URL}/anthropic`,
    ANTHROPIC_AUTH_TOKEN: getSettings().deepseekKey,
    ANTHROPIC_MODEL: api,
    ANTHROPIC_DEFAULT_OPUS_MODEL: api,
    ANTHROPIC_DEFAULT_SONNET_MODEL: api,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: api,
    CLAUDE_CODE_SUBAGENT_MODEL: api,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
  }
}

/** The model name and environment for Claude Code. */
function viaClaude(provider: Provider, model: string): { model: string; env?: NodeJS.ProcessEnv } {
  if (provider === 'deepseek') return { model: DEEPSEEK_MODELS.find((m) => m.id === model)?.api ?? DEEPSEEK_MODELS[0].api, env: deepseekEnv(model) }
  return { model }
}

/* ---------- which services are connected ---------- */

let status: ServiceStatus | undefined
let checkedAt = 0
let checking: Promise<ServiceStatus> | undefined

/** Codex lists older generations too; offer the newest of each line (Sol, Terra, Luna, ...), as the ChatGPT app does. */
function codexOptions(models: CodexModel[]): ModelOption[] {
  const shown = models.filter((m) => !m.hidden)
  const gen = (id: string) => parseFloat(id.match(/^gpt-(\d+(?:\.\d+)?)/)?.[1] ?? '0')
  const line = (id: string) => id.replace(/^gpt-\d+(?:\.\d+)?-?/, '') || id
  const newest = new Map<string, number>()
  for (const m of shown) newest.set(line(m.id), Math.max(newest.get(line(m.id)) ?? 0, gen(m.id)))
  return shown
    .filter((m) => gen(m.id) === newest.get(line(m.id)))
    .sort((a, b) => gen(b.id) - gen(a.id))
    .map((m) => ({
      value: `openai:${m.id}`,
      provider: 'openai',
      name: m.displayName,
      process: m.inputModalities.includes('image'),
      efforts: m.supportedReasoningEfforts?.map((e) => e.reasoningEffort)
    }))
}

async function check(): Promise<ServiceStatus> {
  const [c, codexPath, g] = await Promise.all([claudeStatus(), findCodex(), geminiStatus()])
  const claude: ServiceStatus['claude'] = {
    state: !c.path ? 'missing' : c.loggedIn ? 'ready' : 'signedOut',
    version: c.version,
    account: c.account,
    path: c.path
  }
  let openai: ServiceStatus['openai'] = { state: 'missing' }
  let gpt: ModelOption[] = []
  if (codexPath) {
    openai = { state: 'signedOut', via: isDesktopCodex(codexPath) ? 'desktop' : 'cli', path: codexPath }
    try {
      const { account, models } = await codexAccount()
      if (account) {
        openai = { ...openai, state: 'ready', account }
        gpt = codexOptions(models)
      }
    } catch {
      /* Codex that won't start counts as not signed in */
    }
  }
  const deepseek: ServiceStatus['deepseek'] = { state: !getSettings().deepseekKey ? 'noKey' : !c.path ? 'needsClaudeCode' : 'ready' }
  const hasKey = !!getSettings().geminiKey
  const gemini: ServiceStatus['gemini'] = { state: !g.path ? 'missing' : !hasKey ? 'noKey' : 'ready', hasKey, version: g.version, path: g.path }
  const geminiOptions: ModelOption[] =
    gemini.state === 'ready'
      ? (await geminiModels()).map((m) => ({ value: `gemini:${m.id}`, provider: 'gemini' as const, name: m.name, process: m.process, efforts: GEMINI_EFFORTS, quick: m.quick }))
      : []
  const models: ModelOption[] = [
    ...(claude.state === 'ready'
      ? CLAUDE_MODELS.map((m) => ({ value: `claude:${m.id}`, provider: 'claude' as const, name: m.name, process: m.process, efforts: CLAUDE_EFFORTS }))
      : []),
    ...gpt,
    ...(deepseek.state === 'ready'
      ? DEEPSEEK_MODELS.map((m) => ({ value: `deepseek:${m.id}`, provider: 'deepseek' as const, name: m.name, process: m.process, efforts: DEEPSEEK_EFFORTS }))
      : []),
    ...geminiOptions
  ]
  return { claude, openai, deepseek, gemini, models }
}

const statusListeners: ((s: ServiceStatus, before?: ServiceStatus) => void)[] = []
/** A service was signed in or out, installed or removed, since the last look. */
export const onStatusChange = (fn: (s: ServiceStatus, before?: ServiceStatus) => void) => statusListeners.push(fn)
const stateKey = (s: ServiceStatus) => `${s.claude.state}/${s.openai.state}/${s.deepseek.state}/${s.gemini.state}`

/** Checking starts CLIs, so a recent answer is reused unless `fresh` is asked for. */
export async function serviceStatus(fresh = false): Promise<ServiceStatus> {
  if (!fresh && status && Date.now() - checkedAt < 30_000) return status
  checking ??= check()
    .then((s) => {
      const before = status
      status = s
      checkedAt = Date.now()
      if (!before || stateKey(before) !== stateKey(s)) for (const fn of statusListeners) fn(s, before)
      return s
    })
    .finally(() => (checking = undefined))
  return checking
}

const swapListeners: ((use: ModelUse, wanted: string, picked: string) => void)[] = []
/** The model picked for a place couldn't run, and another one did instead (picked === wanted once it can again). */
export const onModelSwap = (fn: (use: ModelUse, wanted: string, picked: string) => void) => swapListeners.push(fn)

/** The model to run for a place, falling back to another connected one; throws when nothing is connected. */
export async function modelFor(value: string, use: ModelUse): Promise<string> {
  let picked = pickModel(value, (await serviceStatus()).models, use)
  picked ??= pickModel(value, (await serviceStatus(true)).models, use)
  if (!picked) throw new Error('还没有接入模型服务，请先在设置里接入 Claude、ChatGPT、DeepSeek 或 Gemini')
  for (const fn of swapListeners) fn(use, normalizeModel(value), picked)
  return picked
}

/** The level a settled model runs at, from the level wanted for its place. */
async function effortFor(model: string, wanted: string | undefined): Promise<string | undefined> {
  return pickEffort(wanted, (await serviceStatus()).models.find((m) => m.value === model)?.efforts)
}

/** Ask DeepSeek whether a key is good, before keeping it. */
export async function checkDeepseekKey(key: string): Promise<string | undefined> {
  try {
    const res = await net.fetch(`${DEEPSEEK_URL}/models`, { headers: { Authorization: `Bearer ${key}` } })
    if (res.ok) return undefined
    return res.status === 401 ? '这个 key 不对' : `DeepSeek 返回 ${res.status}`
  } catch (e) {
    return `连不上 DeepSeek（${(e as Error).message}）`
  }
}

/* ---------- running ---------- */

export interface AgentRun {
  cwd: string
  prompt: string
  /** A "<provider>:<model>" already settled by modelFor */
  model: string
  /** The thinking level wanted, from the place's setting */
  effort?: string
  /** Whether it may write files in cwd */
  write: boolean
  search?: boolean
  /** May also read web pages (with search) */
  fetch?: boolean
  /** Added to the system prompt */
  instructions?: string
  /** Continue this session of the same service */
  session?: string
  /** A new session's id, chosen beforehand so an interrupted run can be resumed (Claude Code and Gemini CLI) */
  id?: string
  /** Keep the session for a later run */
  keep?: boolean
  /**
   * The files the instructions ask it to write, relative to cwd. Claude and Gemini write them themselves; ChatGPT hands them in
   * with its final answer and Shiori writes them, so the files are there either way.
   */
  files?: string[]
  /** The reply as it is written, with a blank line between messages */
  onText?: (delta: string) => void
  onActivity?: (a: Activity) => void
  signal?: AbortSignal
}

export interface AgentResult {
  text: string
  session: string
  isError: boolean
  /** Turned away because the service's allowance or balance is gone; `text` then says so in Chinese */
  limit?: Limit
}

/* ---------- allowance running out ---------- */

export interface Limit {
  provider: Provider
  /** When the service said it comes back */
  resetsAt?: number
}

/**
 * How the services say their allowance or balance is gone, or that they are turning requests away for a while:
 * Claude Code's and Codex's usage limits, a Gemini project's quota or spending cap, DeepSeek's balance. The CLIs retry
 * brief rate limits themselves, so one that reaches Shiori lasts.
 */
const LIMIT =
  /usage limit|hit your (?:usage )?limit|limit reached|rate[- ]?limit|resource[_ ]exhausted|quota|spending cap|credits are depleted|insufficient balance|credit balance is too low|\b(?:402|429)\b/i

export function limitIn(provider: Provider, text: string): Limit | undefined {
  if (!LIMIT.test(text)) return undefined
  // Claude Code's older wording carries the time it comes back: "Claude AI usage limit reached|1764000000"
  const at = Number(text.match(/limit reached\|(\d{10})\b/)?.[1])
  return at ? { provider, resetsAt: at * 1000 } : { provider }
}

const limitListeners: ((l: Limit) => void)[] = []
const workedListeners: ((p: Provider) => void)[] = []
/** A run was turned away for its service's allowance. */
export const onLimit = (fn: (l: Limit) => void) => limitListeners.push(fn)
/** A run of this service went through, so whatever allowance it lacked is back. */
export const onWorked = (fn: (p: Provider) => void) => workedListeners.push(fn)

function settled(provider: Provider, res: AgentResult): AgentResult {
  if (!res.isError) {
    for (const fn of workedListeners) fn(provider)
    return res
  }
  const limit = limitIn(provider, res.text)
  if (!limit) return res
  for (const fn of limitListeners) fn(limit)
  return { ...res, text: `${PROVIDER_NAMES[provider]} 额度用完了`, limit }
}

/** Claude Code's tool calls in the same terms as Codex's. */
function claudeActivity(name: string, input: any): Activity | undefined {
  if (name === 'Read') return { kind: 'read', path: String(input?.file_path ?? '') }
  if (name === 'Write' || name === 'Edit') return { kind: 'write', path: String(input?.file_path ?? '') }
  if (name === 'Grep' || name === 'Glob') return { kind: 'find' }
  if (name === 'WebSearch' || name === 'WebFetch') return { kind: 'search' }
  return { kind: 'think' }
}

export async function runAgent(r: AgentRun): Promise<AgentResult> {
  return settled(parseModel(r.model).provider, await run(r))
}

async function run(r: AgentRun): Promise<AgentResult> {
  const { provider, model } = parseModel(r.model)
  const effort = await effortFor(r.model, r.effort)
  let streamed = ''
  const text = (d: string) => {
    streamed += d
    r.onText?.(d)
  }
  // A new message after tool use reads as a new paragraph.
  const message = () => {
    if (streamed && !streamed.endsWith('\n\n')) text(streamed.endsWith('\n') ? '\n' : '\n\n')
  }

  if (provider === 'openai' && r.files?.length) return handIn(r, model, effort)
  if (provider === 'openai') {
    const res = await runCodex({
      cwd: r.cwd,
      prompt: r.prompt,
      model,
      effort,
      write: r.write,
      search: r.search,
      instructions: r.instructions,
      thread: r.session,
      keep: r.keep,
      onText: text,
      onMessage: message,
      onActivity: r.onActivity,
      signal: r.signal
    })
    return { text: res.text, session: res.thread, isError: res.isError }
  }

  if (provider === 'gemini') {
    // Gemini CLI's own system prompt can't be added to, only replaced; what Claude gets appended opens a new
    // session's first message instead, and stays in the session from then on.
    const res = await runGemini({
      cwd: r.cwd,
      prompt: r.instructions && !r.session ? `<instructions>\n${r.instructions}\n</instructions>\n\n${r.prompt}` : r.prompt,
      model,
      effort,
      write: r.write,
      search: r.search,
      // Its search hands back an answer written from the results, not the pages; a run that may search may also
      // open what it found, or "a page you actually read" (venue checks) could never be met.
      fetch: r.fetch || r.search,
      sessionId: r.session ?? r.id ?? randomUUID(),
      resume: !!r.session,
      onText: text,
      onMessage: message,
      onActivity: r.onActivity,
      signal: r.signal
    })
    if (r.files) fixCase(r.cwd, r.files)
    return { text: res.text, session: res.sessionId, isError: res.isError }
  }

  const cli = viaClaude(provider, model)
  const tools = r.write ? ['Read', 'Write', 'Edit', 'Glob', 'Grep'] : ['Read', 'Grep', 'Glob']
  if (r.search) tools.push('WebSearch')
  if (r.fetch) tools.push('WebFetch')
  const web = tools.filter((t) => t.startsWith('Web'))
  const sessionId = r.session ?? r.id ?? randomUUID()
  const res = await runClaude({
    cwd: r.cwd,
    prompt: r.prompt,
    model: cli.model,
    effort,
    env: cli.env,
    tools,
    allowedTools: web.length ? web : undefined,
    systemPrompt: r.instructions,
    sessionId,
    resume: !!r.session,
    writable: r.write,
    partial: !!r.onText,
    signal: r.signal,
    onEvent: (event) => {
      if (event.type === 'stream_event') {
        const d = event.event
        if (d?.type === 'content_block_delta' && d.delta?.type === 'text_delta') text(d.delta.text)
      } else if (event.type === 'assistant') {
        message()
        for (const c of event.message?.content ?? []) {
          if (c.type !== 'tool_use') continue
          const a = claudeActivity(c.name, c.input)
          if (a) r.onActivity?.(a.kind === 'read' && c.input?.pages ? { ...a, path: `${a.path}#${c.input.pages}` } : a)
        }
      }
    }
  })
  return { text: res.text, session: res.sessionId, isError: res.isError }
}

/** A file asked for under one name and written under another case of it (MEMORY.md for memory.md) gets its name. */
function fixCase(cwd: string, files: string[]): void {
  for (const f of files) {
    const dir = join(cwd, dirname(f))
    const name = f.split('/').pop()!
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    if (entries.includes(name)) continue
    const other = entries.find((e) => e.toLowerCase() === name.toLowerCase())
    if (other) renameSync(join(dir, other), join(dir, name))
  }
}

/** ChatGPT's final answer when it hands files in, and what it is told about it. */
const HANDED_IN = (files: string[]) => ({
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string', enum: files }, content: { type: 'string' } },
        required: ['name', 'content'],
        additionalProperties: false
      }
    }
  },
  required: ['files'],
  additionalProperties: false
})

const handInNote = (files: string[]) => `

## Handing in your work

In this task you can read files and search, but you cannot write files. Wherever the instructions above say to
write a file, put its full contents in your final answer instead, as an entry of "files" with its name and contents.
Leave a file out where the instructions say not to write it, or to leave it alone. Your final answer takes the place
of the word DONE. Files you may hand in: ${files.join(', ')}.`

/** A ChatGPT run that answers with the files it was asked for; Shiori writes them where Claude would have. */
async function handIn(r: AgentRun, model: string, effort: string | undefined): Promise<AgentResult> {
  const res = await runCodex({
    cwd: r.cwd,
    prompt: r.prompt + handInNote(r.files!),
    model,
    effort,
    write: false,
    search: r.search,
    instructions: r.instructions,
    thread: r.session,
    keep: r.keep,
    outputSchema: HANDED_IN(r.files!),
    onActivity: r.onActivity,
    signal: r.signal
  })
  if (res.isError) return { text: res.text, session: res.thread, isError: true }
  let got: { name: string; content: string }[]
  try {
    got = JSON.parse(res.text).files
    if (!Array.isArray(got)) throw new Error()
  } catch {
    return { text: 'ChatGPT 没有按要求交回结果', session: res.thread, isError: true }
  }
  for (const f of got) {
    if (!r.files!.includes(f?.name) || typeof f.content !== 'string') continue
    const file = join(r.cwd, f.name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, f.content)
  }
  return { text: 'DONE', session: res.thread, isError: false }
}

/** A session that will never be resumed; only Gemini CLI's records are big enough to be worth dropping. */
export function forgetSession(model: string, session: string | undefined): void {
  if (session && parseModel(model).provider === 'gemini') forgetGeminiSession(session)
}

/** A conversation kept open across turns, for calls. */
export async function talkTo(o: { cwd: string; model: string; systemPrompt: string; effort?: string }): Promise<Conversation> {
  const { provider, model } = parseModel(o.model)
  const effort = await effortFor(o.model, o.effort)
  const cli = viaClaude(provider, model)
  const conv =
    provider === 'openai'
      ? await openCodexConversation({ ...o, model, effort })
      : provider === 'gemini'
        ? await openGeminiConversation({ ...o, model, effort })
        : await openConversation({ ...o, model: cli.model, effort, env: cli.env })
  // Each line tells, as a run does, whether the service still has allowance.
  const send = conv.send.bind(conv)
  conv.send = async (text, cb) => {
    try {
      await send(text, cb)
    } catch (e) {
      const limit = limitIn(provider, String((e as Error)?.message ?? e))
      if (limit) for (const fn of limitListeners) fn(limit)
      throw e
    }
    for (const fn of workedListeners) fn(provider)
  }
  return conv
}
