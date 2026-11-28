import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { getSettings } from './settings'
import { execCli, findOnPath, IS_WIN, openUserTerminal, pathEnvKey, readSystemProxy, spawnCli } from './platform'

/*
 * Claude goes through the user's own, unmodified Claude Code CLI, signed in with their Claude subscription.
 * DeepSeek runs in the same CLI, pointed at DeepSeek's Anthropic-compatible API with the user's key.
 * Nothing here talks to an API directly.
 */

const CANDIDATES = IS_WIN
  ? [
      join(homedir(), '.local', 'bin', 'claude.exe'),
      join(homedir(), '.claude', 'local', 'claude.exe'),
      join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'claude', 'claude.exe'),
      join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm', 'claude.cmd'),
      join(homedir(), '.npm-global', 'claude.cmd'),
      join(homedir(), 'scoop', 'shims', 'claude.exe'),
      join(homedir(), 'scoop', 'shims', 'claude.cmd')
    ]
  : [
      join(homedir(), '.local/bin/claude'),
      join(homedir(), '.claude/local/claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      join(homedir(), '.npm-global/bin/claude')
    ]

let found: string | undefined

export async function findClaude(): Promise<string | undefined> {
  const configured = getSettings().claudePath
  if (configured && existsSync(configured)) return configured
  if (found && existsSync(found)) return found
  found = CANDIDATES.find((p) => existsSync(p))
  if (!found) {
    // Apps started from Finder (or GUI shortcuts) may get a minimal PATH; query the system PATH/login shell.
    found = await findOnPath('claude')
  }
  return found
}

/**
 * A clean environment for the CLI: an ANTHROPIC_API_KEY would take precedence over the
 * subscription login (and bill the API), and variables of a parent Claude Code session
 * must not leak into ours. `extra` points it elsewhere, as for DeepSeek.
 */
export function claudeEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    const up = k.toUpperCase()
    if (up.startsWith('ANTHROPIC_') || (up.startsWith('CLAUDE') && up !== 'CLAUDE_CONFIG_DIR')) continue
    env[k] = v
  }
  return { ...withProxy(env), ...extra }
}

/** The PATH and proxy a CLI started from Finder/GUI lacks. */
export function withProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = pathEnvKey(env)
  const extraPaths = IS_WIN
    ? [
        join(homedir(), '.local', 'bin'),
        join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm')
      ]
    : ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local/bin')]
  env[key] = [env[key], ...extraPaths].filter(Boolean).join(delimiter)
  // GUI-launched apps may not inherit shell proxy variables, and CLIs ignore OS system proxies;
  // hand the OS proxy over explicitly when one is configured.
  if (!env.HTTPS_PROXY && !env.https_proxy) {
    const proxy = systemProxy()
    if (proxy) {
      env.HTTPS_PROXY = env.HTTP_PROXY = proxy.url
      if (proxy.exceptions) env.NO_PROXY = proxy.exceptions
    }
  }
  return env
}

let proxyCache: { url: string; exceptions?: string } | null | undefined

function systemProxy(): { url: string; exceptions?: string } | null {
  if (proxyCache !== undefined) return proxyCache
  proxyCache = readSystemProxy()
  return proxyCache
}

export interface ClaudeStatus {
  path?: string
  version?: string
  loggedIn: boolean
  account?: string
  error?: string
}

export async function claudeStatus(): Promise<ClaudeStatus> {
  const path = await findClaude()
  if (!path) return { loggedIn: false, error: 'not-installed' }
  try {
    const [{ stdout: version }, { stdout: auth }] = await Promise.all([
      execCli(path, ['--version'], { env: claudeEnv(), timeout: 15000 }),
      execCli(path, ['auth', 'status', '--json'], { env: claudeEnv(), timeout: 15000 })
    ])
    const info = JSON.parse(auth)
    return {
      path,
      version: version.trim().split(' ')[0],
      loggedIn: !!info.loggedIn,
      account: info.email || info.account?.email || info.authMethod
    }
  } catch (e) {
    return { path, loggedIn: false, error: String((e as Error).message || e) }
  }
}

/** Open Terminal with `claude auth login`; the sign-in itself happens in the browser. */
export async function openLogin(): Promise<void> {
  await openUserTerminal({ bin: (await findClaude()) || 'claude', args: ['auth', 'login'] })
}

export const quote = (path: string) => `'${path.replace(/'/g, "'\\''")}'`

/** Open a terminal window, running a command in it if one is given. */
export async function inTerminal(cmd?: { bin: string; args: string[] }): Promise<void> {
  await openUserTerminal(cmd)
}

export interface RunOptions {
  cwd: string
  prompt: string
  model: string
  effort?: string
  tools: string[]
  /** Tools that may run without asking; headless runs cannot ask */
  allowedTools?: string[]
  systemPrompt?: string
  /** Start a new session with this id, or resume it when `resume` is set */
  sessionId: string
  resume?: boolean
  /** Allow file writes inside cwd without asking */
  writable?: boolean
  partial?: boolean
  onEvent?: (event: any) => void
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

export interface RunResult {
  text: string
  sessionId: string
  isError: boolean
  usage?: any
}

export interface Conversation {
  /** One turn; onText gets the reply as it is written. Turns must not overlap. */
  send(text: string, onText: (text: string) => void): Promise<void>
  alive(): boolean
  close(): void
}

/**
 * A single CLI process kept open across turns, with no tools. Replies start far sooner than
 * resuming a session for each message, which is what makes a conversation feel spoken.
 */
export async function openConversation(opts: { cwd: string; model: string; systemPrompt: string; effort?: string; env?: NodeJS.ProcessEnv }): Promise<Conversation> {
  const path = await findClaude()
  if (!path) throw new Error('没有找到 Claude Code，请先在设置里安装并登录')
  const child = spawnCli(
    path,
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model',
      opts.model,
      ...(opts.effort ? ['--effort', opts.effort] : []),
      '--restricted',
      '--strict-mcp-config',
      '--tools',
      '',
      '--system-prompt',
      opts.systemPrompt,
      '--no-session-persistence'
    ],
    { cwd: opts.cwd, env: claudeEnv(opts.env), stdio: ['pipe', 'pipe', 'pipe'] }
  )
  let open = true
  let out = ''
  let err = ''
  let turn: { onText: (text: string) => void; done: () => void; fail: (e: Error) => void } | undefined
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    out += chunk
    let nl: number
    while ((nl = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, nl).trim()
      out = out.slice(nl + 1)
      if (!line) continue
      let event: any
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') turn?.onText(event.event.delta.text)
      if (event.type === 'result') {
        const current = turn
        turn = undefined
        if (event.is_error) current?.fail(new Error(event.result || 'Claude 出错了'))
        else current?.done()
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c: string) => (err += c))
  const closed = () => {
    open = false
    turn?.fail(new Error(err.trim().split('\n').slice(-2).join(' ') || 'Claude Code 退出了'))
    turn = undefined
  }
  child.on('error', closed)
  child.on('close', closed)
  child.stdin.on('error', () => {})
  return {
    send: (text, onText) =>
      new Promise((done, fail) => {
        turn = { onText, done, fail }
        child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n')
      }),
    alive: () => open,
    close: () => child.kill('SIGTERM')
  }
}

/** Run one headless Claude Code turn and stream its JSON events. */
export async function runClaude(opts: RunOptions): Promise<RunResult> {
  const path = await findClaude()
  if (!path) throw new Error('没有找到 Claude Code，请先在设置里安装并登录')

  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    opts.model,
    // No code execution, no user/project settings, file tools confined to cwd.
    '--restricted',
    '--strict-mcp-config',
    '--tools',
    opts.tools.join(','),
    opts.resume ? '--resume' : '--session-id',
    opts.sessionId
  ]
  if (opts.effort) args.push('--effort', opts.effort)
  if (opts.writable) args.push('--permission-mode', 'acceptEdits')
  if (opts.allowedTools?.length) args.push('--allowedTools', opts.allowedTools.join(','))
  if (opts.partial) args.push('--include-partial-messages')
  if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt)

  return new Promise<RunResult>((resolveRun, rejectRun) => {
    const child = spawnCli(path, args, { cwd: opts.cwd, env: claudeEnv(opts.env), stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let result: RunResult | undefined

    const onAbort = () => child.kill('SIGTERM')
    opts.signal?.addEventListener('abort', onAbort)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      out += chunk
      let nl: number
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim()
        out = out.slice(nl + 1)
        if (!line) continue
        let event: any
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        if (event.type === 'result') {
          result = {
            text: event.result ?? '',
            sessionId: event.session_id ?? opts.sessionId,
            isError: !!event.is_error || event.subtype !== 'success',
            usage: event.usage
          }
        }
        opts.onEvent?.(event)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c: string) => (err += c))
    child.on('error', (e) => rejectRun(e))
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort)
      if (opts.signal?.aborted) return rejectRun(new Error('已取消'))
      // An error with nothing to say (no such session, for one) says it on stderr.
      if (result?.isError && !result.text && err.trim()) result.text = err.trim().split('\n').slice(-3).join('\n')
      if (result) return resolveRun(result)
      rejectRun(new Error(err.trim().split('\n').slice(-3).join('\n') || `Claude Code 退出（代码 ${code}）`))
    })
    child.stdin.end(opts.prompt)
  })
}
