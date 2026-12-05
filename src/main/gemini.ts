import { randomUUID } from 'node:crypto'
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { app, net } from 'electron'
import { GEMINI_EFFORTS, GEMINI_MODELS } from '../shared/models'
import { withProxy, type Conversation } from './claude'
import type { Activity } from './codex'
import { execCli, findOnPath, IS_WIN, pathEnvKey, spawnCli } from './platform'
import { getSettings } from './settings'

/*
 * Gemini goes through the user's own, unmodified Gemini CLI with their API key. Shiori gives it a home of its
 * own (GEMINI_CLI_HOME), so neither the owner's ~/.gemini nor anything in a paper's folder changes how it runs:
 * the settings there are written by Shiori, and each run gets a policy that lets through only the tools it may use,
 * as Claude Code runs restricted. Its web_fetch is never among them: it refuses every page behind a fake-ip proxy,
 * so web pages come through Shiori's own fetch_page (resources/gemini/fetch.mjs), registered as an MCP server and
 * run by the same node the CLI runs on (the CLI refuses to pass ELECTRON_RUN_AS_NODE to it, so Electron can't).
 */

export const GEMINI_API = process.env.GEMINI_API_URL ?? 'https://generativelanguage.googleapis.com'

const CANDIDATES = IS_WIN
  ? [
      join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm', 'gemini.cmd'),
      join(homedir(), '.npm-global', 'gemini.cmd'),
      join(homedir(), 'scoop', 'shims', 'gemini.cmd'),
      join(homedir(), 'scoop', 'shims', 'gemini.exe')
    ]
  : ['/opt/homebrew/bin/gemini', '/usr/local/bin/gemini', join(homedir(), '.npm-global/bin/gemini'), join(homedir(), '.local/bin/gemini')]

let found: string | undefined

export async function findGemini(): Promise<string | undefined> {
  const configured = getSettings().geminiPath
  if (configured && existsSync(configured)) return configured
  if (found && existsSync(found)) return found
  found = CANDIDATES.find((p) => existsSync(p))
  // Apps started from Finder get a minimal PATH; on a Mac a login shell also knows nvm's folders.
  if (!found) found = await findOnPath('gemini')
  return found
}

const home = () => join(app.getPath('userData'), 'gemini')

/** fetch_page's script; packed, it lives outside the asar so plain Node can read it. */
const fetchScript = () => join(app.getAppPath(), 'resources', 'gemini', 'fetch.mjs').replace(/app\.asar(?=[/\\])/, 'app.asar.unpacked')

/** The model alias that carries a thinking level, defined in Shiori's settings for the CLI. */
const alias = (model: string, effort?: string) => `shiori-${model}-${effort && GEMINI_EFFORTS.includes(effort) ? effort : 'high'}`

/**
 * The CLI's environment: none of the owner's Gemini or Google variables (an OAuth choice or another key would
 * take over), Shiori's home and key, and the PATH and proxy a CLI started from Finder lacks. The folder the CLI is
 * in goes first on PATH, since a CLI installed under nvm needs the node beside it.
 */
function geminiEnv(path: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    // Windows names variables in any case.
    const up = k.toUpperCase()
    if (up.startsWith('GEMINI_') || up.startsWith('GOOGLE_') || up === 'ELECTRON_RUN_AS_NODE') continue
    env[k] = v
  }
  const out = withProxy(env)
  const key = pathEnvKey(out)
  out[key] = [dirname(path), out[key]].filter(Boolean).join(delimiter)
  return { ...out, GEMINI_CLI_HOME: home(), GEMINI_API_KEY: getSettings().geminiKey, ...extra }
}

/** The node on the CLI's PATH, the one it runs on itself. */
function nodeFor(env: NodeJS.ProcessEnv): string {
  const name = IS_WIN ? 'node.exe' : 'node'
  for (const dir of (env[pathEnvKey(env)] ?? '').split(delimiter)) {
    if (!dir) continue
    const p = join(dir.replace(/^"|"$/g, ''), name)
    try {
      accessSync(p, IS_WIN ? constants.F_OK : constants.X_OK)
      return p
    } catch {
      /* not here */
    }
  }
  return name
}

/** Shiori's settings for the CLI, rewritten when they change (the proxy can change between launches). */
function ensureHome(env: NodeJS.ProcessEnv): void {
  const customAliases: Record<string, unknown> = {}
  for (const m of GEMINI_MODELS)
    for (const e of GEMINI_EFFORTS)
      customAliases[alias(m.id, e)] = { extends: 'chat-base-3', modelConfig: { model: m.id, generateContentConfig: { thinkingConfig: { thinkingLevel: e.toUpperCase() } } } }
  const proxy = Object.fromEntries(['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'].filter((k) => env[k]).map((k) => [k, env[k]]))
  const settings = {
    security: { auth: { selectedType: 'gemini-api-key' } },
    privacy: { usageStatisticsEnabled: false },
    general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
    modelConfigs: { customAliases },
    mcpServers: {
      shiori: { command: nodeFor(env), args: [fetchScript()], env: { NODE_USE_ENV_PROXY: '1', ...proxy }, trust: true }
    }
  }
  const file = join(home(), '.gemini', 'settings.json')
  const text = JSON.stringify(settings, null, 2)
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

/**
 * Drop a finished session's record. The CLI keeps every turn of a session, a paper's PDF and page images included
 * (over 100 MB for one processing run), for 30 days; once a paper is done its session is never resumed.
 */
export function forgetGeminiSession(id: string): void {
  const tmp = join(home(), '.gemini', 'tmp')
  let projects: string[]
  try {
    projects = readdirSync(tmp)
  } catch {
    return
  }
  for (const p of projects) {
    const chats = join(tmp, p, 'chats')
    let files: string[]
    try {
      files = readdirSync(chats).filter((f) => f.endsWith(`-${id.slice(0, 8)}.jsonl`))
    } catch {
      continue
    }
    for (const f of files) {
      // The first line names the session; the file name carries only the start of its id.
      const file = join(chats, f)
      const buf = Buffer.alloc(512)
      const fd = openSync(file, 'r')
      readSync(fd, buf, 0, 512, 0)
      closeSync(fd)
      if (buf.toString('utf8').includes(`"sessionId":"${id}"`)) rmSync(file, { force: true })
    }
  }
}

/** The tools a run may use; everything else, shell above all, is denied and never shown to the model. */
function policy(o: { write: boolean; search?: boolean; fetch?: boolean; none?: boolean }): string {
  const tools = o.none ? [] : ['read_file', 'list_directory', 'glob', 'grep_search', 'update_topic']
  if (!o.none && o.write) tools.push('write_file', 'replace')
  if (!o.none && o.search) tools.push('google_web_search')
  if (!o.none && o.fetch) tools.push('mcp_shiori_fetch_page')
  const name = o.none ? 'none' : `${o.write ? 'w' : 'r'}${o.search ? 's' : ''}${o.fetch ? 'f' : ''}`
  const file = join(home(), 'policies', `${name}.toml`)
  const text = `[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 100\n${
    tools.length ? `\n[[rule]]\ntoolName = [${tools.map((t) => `"${t}"`).join(', ')}]\ndecision = "allow"\npriority = 200\n` : ''
  }`
  if (!existsSync(file) || readFileSync(file, 'utf8') !== text) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  return file
}

export interface GeminiStatus {
  path?: string
  version?: string
}

export async function geminiStatus(): Promise<GeminiStatus> {
  const path = await findGemini()
  if (!path) return {}
  try {
    const { stdout } = await execCli(path, ['--version'], { env: geminiEnv(path), timeout: 20000 })
    return { path, version: stdout.trim().split('\n').pop() }
  } catch {
    // Installed but not starting (no node beside it, say): treat as missing so the setup shows.
    return {}
  }
}

/** The models a key may use, asked once per key; offline or refused, every model is offered. */
let listed: { key: string; ids: Set<string> } | undefined

export async function geminiModels(): Promise<typeof GEMINI_MODELS> {
  const key = getSettings().geminiKey
  if (!key) return []
  if (listed?.key !== key) {
    try {
      const res = await net.fetch(`${GEMINI_API}/v1beta/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } })
      if (!res.ok) return GEMINI_MODELS
      const info = (await res.json()) as { models?: { name: string }[] }
      listed = { key, ids: new Set((info.models ?? []).map((m) => m.name.replace(/^models\//, ''))) }
    } catch {
      return GEMINI_MODELS
    }
  }
  const usable = GEMINI_MODELS.filter((m) => listed!.ids.has(m.id))
  return usable.length ? usable : GEMINI_MODELS
}

/** Ask Google whether a key is good, before keeping it. */
export async function checkGeminiKey(key: string): Promise<string | undefined> {
  try {
    const res = await net.fetch(`${GEMINI_API}/v1beta/models?pageSize=1`, { headers: { 'x-goog-api-key': key } })
    if (res.ok) return undefined
    return res.status === 400 || res.status === 401 || res.status === 403 ? '这个 key 不对' : `Gemini 返回 ${res.status}`
  } catch (e) {
    return `连不上 Gemini（${(e as Error).message}）`
  }
}

/** Gemini CLI's tool calls in the same terms as Codex's. */
function activity(name: string, input: any): Activity {
  if (name === 'read_file') return { kind: 'read', path: String(input?.file_path ?? '') }
  if (name === 'write_file' || name === 'replace') return { kind: 'write', path: String(input?.file_path ?? '') }
  if (name === 'glob' || name === 'grep_search' || name === 'list_directory') return { kind: 'find' }
  if (name === 'google_web_search' || name === 'mcp_shiori_fetch_page') return { kind: 'search' }
  return { kind: 'think' }
}

export interface GeminiRun {
  cwd: string
  prompt: string
  model: string
  effort?: string
  write: boolean
  search?: boolean
  fetch?: boolean
  /** Start a new session with this id, or resume it when `resume` is set */
  sessionId: string
  resume?: boolean
  onText?: (d: string) => void
  /** A new message begins after tool use */
  onMessage?: () => void
  onActivity?: (a: Activity) => void
  signal?: AbortSignal
}

/**
 * One headless Gemini CLI run. Its text is the last message, the one after the last tool use, as Claude Code's
 * result is; the prompt goes in on stdin, since a paper's prompt is long.
 */
export async function runGemini(o: GeminiRun): Promise<{ text: string; sessionId: string; isError: boolean }> {
  const path = await findGemini()
  if (!path) throw new Error('没有找到 Gemini CLI，请先在设置里安装')
  const env = geminiEnv(path)
  ensureHome(env)
  const args = [
    '-p',
    '',
    '--output-format',
    'stream-json',
    '-m',
    alias(o.model, o.effort),
    '--approval-mode',
    'yolo',
    '--skip-trust',
    '--policy',
    policy(o),
    // Without fetch, the MCP server isn't started at all.
    ...(o.fetch ? [] : ['--allowed-mcp-server-names', 'none']),
    ...(o.resume ? ['--resume', o.sessionId] : ['--session-id', o.sessionId])
  ]
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnCli(path, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let last = ''
    let afterTool = false
    let session = o.sessionId
    let result: { text: string; sessionId: string; isError: boolean } | undefined
    const onAbort = () => child.kill('SIGTERM')
    o.signal?.addEventListener('abort', onAbort)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      out += chunk
      let nl: number
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim()
        out = out.slice(nl + 1)
        if (!line) continue
        let ev: any
        try {
          ev = JSON.parse(line)
        } catch {
          continue
        }
        if (ev.type === 'init' && ev.session_id) session = ev.session_id
        else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
          if (afterTool) {
            afterTool = false
            last = ''
            o.onMessage?.()
          }
          last += ev.content
          o.onText?.(ev.content)
        } else if (ev.type === 'tool_use') {
          afterTool = true
          o.onActivity?.(activity(ev.tool_name, ev.parameters))
        } else if (ev.type === 'result') {
          const ok = ev.status === 'success'
          result = { text: ok ? last.trim() : String(ev.error?.message ?? 'Gemini 出错了'), sessionId: session, isError: !ok }
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c: string) => (err += c))
    child.on('error', (e) => rejectRun(e))
    child.on('close', (code) => {
      o.signal?.removeEventListener('abort', onAbort)
      if (o.signal?.aborted) return rejectRun(new Error('已取消'))
      if (result) return resolveRun(result)
      // A session that isn't there, a bad flag: said on stderr, with no result event.
      const said = err
        .split('\n')
        .filter((l) => l.trim() && !/^(Warning|YOLO|Ripgrep|\[STARTUP\])/.test(l.trim()))
        .slice(-3)
        .join('\n')
      resolveRun({ text: said || `Gemini CLI 退出（代码 ${code}）`, sessionId: session, isError: true })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(o.prompt)
  })
}

/**
 * A conversation over ACP (JSON-RPC on stdio), one CLI process kept open, no tools. The system prompt replaces
 * the CLI's own through GEMINI_SYSTEM_MD, a file kept while the call lasts.
 */
export async function openGeminiConversation(o: { cwd: string; model: string; systemPrompt: string; effort?: string }): Promise<Conversation> {
  const path = await findGemini()
  if (!path) throw new Error('没有找到 Gemini CLI，请先在设置里安装')
  const system = join(home(), 'system', `${randomUUID()}.md`)
  mkdirSync(dirname(system), { recursive: true })
  writeFileSync(system, o.systemPrompt)
  const env = geminiEnv(path, { GEMINI_SYSTEM_MD: system })
  ensureHome(env)
  const child = spawnCli(path, ['--acp', '-m', alias(o.model, o.effort), '--policy', policy({ write: false, none: true }), '--allowed-mcp-server-names', 'none'], {
    cwd: o.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let open = true
  let err = ''
  let out = ''
  let id = 0
  const waiting = new Map<number, { ok: (r: any) => void; fail: (e: Error) => void }>()
  let onText: ((t: string) => void) | undefined
  const drop = () => rmSync(system, { force: true })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    out += chunk
    let nl: number
    while ((nl = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, nl).trim()
      out = out.slice(nl + 1)
      if (!line) continue
      let m: any
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.id !== undefined && waiting.has(m.id) && (m.result !== undefined || m.error)) {
        const w = waiting.get(m.id)!
        waiting.delete(m.id)
        if (m.error) w.fail(new Error(m.error.message || 'Gemini 出错了'))
        else w.ok(m.result)
      } else if (m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk') {
        const t = m.params.update.content?.text
        if (t) onText?.(t)
      } else if (m.method === 'session/request_permission' && m.id !== undefined) {
        // No tool is allowed in a call; should one ask anyway, the answer is no.
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } }) + '\n')
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c: string) => (err = (err + c).slice(-4000)))
  const closed = () => {
    open = false
    drop()
    const e = new Error(err.trim().split('\n').slice(-2).join(' ') || 'Gemini CLI 退出了')
    for (const w of waiting.values()) w.fail(e)
    waiting.clear()
  }
  child.on('error', closed)
  child.on('close', closed)
  child.stdin.on('error', () => {})
  const call = (method: string, params: unknown) =>
    new Promise<any>((ok, fail) => {
      if (!open) return fail(new Error('Gemini CLI 退出了'))
      const i = ++id
      waiting.set(i, { ok, fail })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n')
    })
  try {
    await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } })
  } catch (e) {
    child.kill('SIGTERM')
    throw e
  }
  const session: Promise<string> = call('session/new', { cwd: o.cwd, mcpServers: [] }).then((r) => r.sessionId)
  session.catch(() => {})
  return {
    send: async (text, cb) => {
      const sessionId = await session
      onText = cb
      try {
        await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
      } finally {
        onText = undefined
      }
    },
    alive: () => open,
    close: () => {
      child.kill('SIGTERM')
      drop()
    }
  }
}
