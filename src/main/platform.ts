import { app, BrowserWindow } from 'electron'
import { spawn, execFile, execFileSync, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio, type ExecFileOptions } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

export const IS_WIN = process.platform === 'win32'
export const IS_MAC = process.platform === 'darwin'

const WIN_EXT_RANK = ['.exe', '.cmd', '.bat', '.com']

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Search Windows PATH directly in Node.js (Unicode-safe for non-ASCII user profiles like C:\Users\中文;
 * where.exe writes in the OEM codepage and would corrupt non-ASCII paths).
 */
function findOnWindowsPath(name: string): string | undefined {
  const pathVal = process.env[pathEnvKey(process.env)] ?? ''
  const dirs = pathVal
    .split(delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  const hasExt = /\.[a-z0-9]+$/i.test(name)
  const exts = hasExt ? [''] : WIN_EXT_RANK
  // Prefer higher-ranked extensions (.exe > .cmd > .bat > .com) within each PATH directory.
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`)
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

/** Find an executable on PATH (or via a macOS login shell, since Finder apps inherit a minimal PATH). */
export async function findOnPath(name: string): Promise<string | undefined> {
  if (IS_WIN) return findOnWindowsPath(name)
  try {
    const shell = IS_MAC ? '/bin/zsh' : '/bin/sh'
    const args = IS_MAC ? ['-lc', `command -v ${name}`] : ['-c', `command -v ${name}`]
    const { stdout } = await runFile(shell, args, { timeout: 8000 })
    const p = stdout.trim().split('\n').pop()
    return p && p.startsWith('/') && existsSync(p) ? p : undefined
  } catch {
    return undefined
  }
}

let cachedNode: string | null | undefined

function findNodeExe(nearDir?: string): string | null {
  if (nearDir) {
    const local = join(nearDir, 'node.exe')
    if (isFile(local)) return local
  }
  if (cachedNode !== undefined) return cachedNode
  cachedNode = findOnWindowsPath('node.exe') ?? null
  return cachedNode
}

/**
 * Node.js 20.12+/22 refuses to spawn .cmd/.bat without shell:true (CVE-2024-27980), while shell:true mangles
 * multi-line prompts and quotes. Unwrap npm/pnpm .cmd shims to their underlying .exe or node + .js entry so we
 * can spawn directly via CreateProcessW with zero shell quoting issues and zero console window flashing.
 */
export function resolveCommand(
  bin: string,
  args: string[]
): { command: string; args: string[]; shell: boolean; extraEnv?: NodeJS.ProcessEnv } {
  if (!IS_WIN || !/\.(cmd|bat)$/i.test(bin)) return { command: bin, args, shell: false }
  try {
    const dir = dirname(bin)
    const body = readFileSync(bin, 'utf8')
    // Case 1: standard npm/cmd-shim pointing to a Node.js script (e.g. @openai/codex)
    const jsMatch = body.match(/["']%(?:dp0|~dp0)%[\\/]([^"'\r\n]+\.(?:m?js|cjs))["']/i)
    if (jsMatch) {
      const target = resolve(dir, jsMatch[1])
      if (isFile(target)) {
        const node = findNodeExe(dir)
        if (node) return { command: node, args: [target, ...args], shell: false }
        return { command: process.execPath, args: [target, ...args], shell: false, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } }
      }
    }
    // Case 2: shim pointing straight to a native .exe (e.g. @anthropic-ai/claude-code), ignoring IF EXIST "%dp0%\node.exe"
    for (const m of body.matchAll(/["']%(?:dp0|~dp0)%[\\/]([^"'\r\n]+\.exe)["']/gi)) {
      const target = resolve(dir, m[1])
      if (!/(?:^|[\\/])node\.exe$/i.test(target) && isFile(target)) return { command: target, args, shell: false }
    }
  } catch {
    /* fall through to shell */
  }
  return { command: bin, args, shell: true }
}

/** Spawn a CLI cleanly across macOS and Windows (unwrapping .cmd shims and hiding Windows consoles). */
export function spawnCli(bin: string, args: string[], opts: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams {
  const r = resolveCommand(bin, args)
  const env = r.extraEnv ? { ...(opts.env ?? process.env), ...r.extraEnv } : opts.env
  return spawn(r.command, r.args, { ...opts, env, shell: r.shell, windowsHide: true })
}

/** Run a short-lived CLI command and capture stdout/stderr. */
export async function execCli(
  bin: string,
  args: string[],
  opts: ExecFileOptions & { encoding?: BufferEncoding } = {}
): Promise<{ stdout: string; stderr: string }> {
  const r = resolveCommand(bin, args)
  const env = r.extraEnv ? { ...(opts.env ?? process.env), ...r.extraEnv } : opts.env
  const res = await runFile(r.command, r.args, { ...opts, env, shell: r.shell, windowsHide: true, encoding: 'utf8' })
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
}

/** Read the OS-configured HTTP/HTTPS proxy, if any. */
export function readSystemProxy(): { url: string; exceptions?: string } | null {
  if (IS_MAC) {
    try {
      const out = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 3000 })
      const get = (k: string) => out.match(new RegExp(`\\b${k} : (\\S+)`))?.[1]
      for (const kind of ['HTTPS', 'HTTP']) {
        if (get(`${kind}Enable`) === '1' && get(`${kind}Proxy`)) {
          const list = out.match(/ExceptionsList : <array> \{([^}]*)\}/)?.[1]
          const exceptions = list
            ?.split('\n')
            .map((l) => l.split(' : ')[1]?.trim())
            .filter(Boolean)
            .join(',')
          return { url: `http://${get(`${kind}Proxy`)}:${get(`${kind}Port`) ?? 80}`, exceptions }
        }
      }
    } catch {
      /* no proxy */
    }
    return null
  }
  if (IS_WIN) {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      )
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)
      if (!enabled) return null
      const server = out.match(/ProxyServer\s+REG_SZ\s+(.+)/i)?.[1]?.trim()
      if (!server) return null
      let raw = server
      if (server.includes('=')) {
        const parts = Object.fromEntries(
          server
            .split(';')
            .map((p) => p.split('='))
            .filter((kv) => kv.length === 2)
            .map(([k, v]) => [k.trim().toLowerCase(), v.trim()])
        )
        raw = parts.https || parts.http || ''
      }
      if (!raw) return null
      const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
      const override = out.match(/ProxyOverride\s+REG_SZ\s+(.+)/i)?.[1]?.trim()
      const exceptions = override
        ? override
            .split(';')
            .map((s) => (s.trim().toLowerCase() === '<local>' ? 'localhost,127.0.0.1' : s.trim()))
            .filter(Boolean)
            .join(',')
        : undefined
      return { url, exceptions }
    } catch {
      /* no proxy */
    }
  }
  return null
}

/** Find the case-exact PATH key in an env object (Windows often uses "Path"). */
export function pathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
}

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`

/** Open a user-facing terminal window, optionally running a command inside it. */
export async function openUserTerminal(cmd?: { bin: string; args: string[] }): Promise<void> {
  if (IS_MAC) {
    const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
    const line = cmd ? [q(cmd.bin), ...cmd.args.map(q)].join(' ') : undefined
    const script = line ? `tell application "Terminal" to do script "${line.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : 'tell application "Terminal" to reopen'
    await runFile('osascript', ['-e', script, '-e', 'tell application "Terminal" to activate'])
    return
  }
  if (IS_WIN) {
    const psCmd = cmd ? `& ${psQuote(cmd.bin)} ${cmd.args.map(psQuote).join(' ')}`.trim() : undefined
    const wt = await findOnPath('wt')
    if (wt) {
      const wtArgs = psCmd ? ['powershell.exe', '-NoExit', '-Command', psCmd] : ['powershell.exe']
      spawn(wt, wtArgs, { detached: true, stdio: 'ignore' }).unref()
    } else {
      const startArgs = psCmd ? ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', psCmd] : ['/c', 'start', '""', 'powershell.exe']
      spawn('cmd.exe', startArgs, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    }
    return
  }
  // Best-effort Linux fallback
  const sh = cmd ? `${cmd.bin} ${cmd.args.join(' ')}; exec bash` : 'exec bash'
  spawn('x-terminal-emulator', ['-e', 'bash', '-c', sh], { detached: true, stdio: 'ignore' }).unref()
}

/**
 * Notify when the application becomes active or inactive across all platforms.
 * macOS has native did-become-active / did-resign-active events; on Windows/Linux we track
 * BrowserWindow focus with a brief debounce so switching between Shiori's own windows doesn't flap.
 */
export function onAppActiveChange(onActive: () => void, onInactive: () => void): void {
  if (IS_MAC) {
    app.on('did-become-active', onActive)
    app.on('did-resign-active', onInactive)
    return
  }
  let active = !!BrowserWindow.getFocusedWindow()
  let blurTimer: NodeJS.Timeout | undefined
  app.on('browser-window-focus', () => {
    if (blurTimer) {
      clearTimeout(blurTimer)
      blurTimer = undefined
    }
    if (!active) {
      active = true
      onActive()
    }
  })
  app.on('browser-window-blur', () => {
    if (blurTimer) clearTimeout(blurTimer)
    blurTimer = setTimeout(() => {
      blurTimer = undefined
      if (!BrowserWindow.getFocusedWindow() && active) {
        active = false
        onInactive()
      }
    }, 150)
  })
}
