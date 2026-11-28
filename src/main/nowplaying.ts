import { app, ipcMain, nativeImage } from 'electron'
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { NowPlaying } from '../shared/types'
import { IS_MAC, IS_WIN } from './platform'

/*
 * What the OS says is playing (NetEase Cloud Music, QQ Music, Spotify or any other player), and its
 * play/pause/next/previous controls.
 * - macOS: native/nowplaying loaded via Apple's perl (~20 ms per query).
 * - Windows: native/nowplaying/nowplaying.ps1 talking to Windows SMTC over a single persistent PowerShell process.
 * If unavailable on either OS, every answer is empty and the room simply shows no player.
 */

// Packed, native helpers sit outside the asar so perl/powershell can load them.
const unpackedDir = () => join(app.getAppPath(), 'resources', 'native').replace(/app\.asar(?=[/\\])/, 'app.asar.unpacked')
const macLib = () => join(unpackedDir(), 'libShioriNowPlaying.dylib')

function winScript(): string | undefined {
  for (const p of [join(unpackedDir(), 'nowplaying.ps1'), join(app.getAppPath(), 'native', 'nowplaying', 'nowplaying.ps1')]) {
    if (existsSync(p)) return p
  }
  return undefined
}

/* ---------- macOS backend ---------- */

function runMac(args: string[]): Promise<any> {
  return new Promise((resolve) => {
    if (!existsSync(macLib())) return resolve(undefined)
    execFile('/usr/bin/perl', [join(unpackedDir(), 'nowplaying.pl'), macLib(), ...args], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(undefined)
      try {
        resolve(JSON.parse(out.split('\n')[0]))
      } catch {
        resolve(undefined)
      }
    })
  })
}

/* ---------- Windows SMTC backend (persistent PowerShell) ---------- */

let winChild: ChildProcessByStdio<Writable, Readable, null> | undefined
let winBuf = ''
let winQueue: Promise<any> = Promise.resolve()
let winWaiter: ((line: string | undefined) => void) | undefined

function ensureWin(): ChildProcessByStdio<Writable, Readable, null> | undefined {
  if (winChild && !winChild.killed && winChild.exitCode === null) return winChild
  const script = winScript()
  if (!script) return undefined
  winBuf = ''
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true
  })
  winChild = child
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    winBuf += chunk
    let nl: number
    while ((nl = winBuf.indexOf('\n')) >= 0) {
      const line = winBuf.slice(0, nl).trim()
      winBuf = winBuf.slice(nl + 1)
      if (!line) continue
      const w = winWaiter
      winWaiter = undefined
      w?.(line)
    }
  })
  const closed = () => {
    if (winChild === child) winChild = undefined
    const w = winWaiter
    winWaiter = undefined
    w?.(undefined)
  }
  child.on('error', closed)
  child.on('close', closed)
  child.stdin.on('error', () => {})
  return child
}

function runWin(line: string): Promise<any> {
  const exec = () =>
    new Promise<any>((resolve) => {
      const child = ensureWin()
      if (!child) return resolve(undefined)
      const timer = setTimeout(() => {
        if (winWaiter === onLine) winWaiter = undefined
        resolve(undefined)
      }, 4000)
      const onLine = (raw: string | undefined) => {
        clearTimeout(timer)
        if (!raw) return resolve(undefined)
        try {
          resolve(JSON.parse(raw))
        } catch {
          resolve(undefined)
        }
      }
      winWaiter = onLine
      child.stdin.write(line + '\n')
    })
  const next = winQueue.then(exec, exec)
  winQueue = next.catch(() => undefined)
  return next
}

export function closeNowPlaying(): void {
  if (winChild) {
    try {
      winChild.kill()
    } catch {
      /* ignore */
    }
    winChild = undefined
  }
}

/* ---------- shared API ---------- */

/** The cover only changes with the song, so it is sent once per song and the page keeps it. */
let lastCover = ''

export async function nowPlaying(withCover: boolean): Promise<NowPlaying | undefined> {
  const r = IS_MAC ? await runMac(['get']) : IS_WIN ? await runWin(`get ${withCover ? 1 : 0}`) : undefined
  if (!r || r.error || !r.app || !r.title) return undefined
  const song = `${r.app}|${r.title}|${r.artist ?? ''}`
  const cover = r.artwork ? `data:${r.artworkType};base64,${r.artwork}` : undefined
  const fresh = withCover || song !== lastCover
  if (fresh) lastCover = song
  return {
    app: r.app,
    appName: r.appName,
    playing: !!r.playing,
    title: r.title,
    artist: r.artist ?? undefined,
    album: r.album ?? undefined,
    duration: r.duration ?? undefined,
    elapsed: r.elapsed ?? undefined,
    at: Date.now(),
    ...(fresh ? { cover: cover ?? null } : {})
  }
}

const COMMANDS = { play: 0, pause: 1, toggle: 2, next: 4, previous: 5 } as const

const safeWinId = (id: string) => id.length > 0 && id.length < 256 && !/[\r\n\0]/.test(id)

export function initNowPlaying(): void {
  ipcMain.handle('np:get', (_e, withCover: boolean) => nowPlaying(withCover))
  ipcMain.handle('np:send', async (_e, command: keyof typeof COMMANDS) => {
    if (!(command in COMMANDS)) return
    if (IS_MAC) await runMac(['send', String(COMMANDS[command])])
    else if (IS_WIN) await runWin(`send ${command}`)
    else return
    // The OS reports the old state for a moment after play or pause (the first play after the player starts can
    // take a second while it loads the song), so wait until the player says it did it before the page looks again.
    if (command !== 'play' && command !== 'pause') return
    const until = Date.now() + 2500
    while (Date.now() < until) {
      const r = IS_MAC ? await runMac(['get']) : await runWin('get 0')
      if (!r || r.error || !!r.playing === (command === 'play')) return
      await new Promise((ok) => setTimeout(ok, 150))
    }
  })
  // The player's own window, for anything beyond the three buttons.
  ipcMain.handle('np:show', (_e, bundle: string) => {
    if (IS_MAC && /^[\w.-]+$/.test(bundle)) execFile('/usr/bin/open', ['-b', bundle], () => {})
    else if (IS_WIN && safeWinId(bundle)) void runWin(`show ${bundle}`)
  })
  ipcMain.handle('np:icon', (_e, bundle: string) => appIcon(bundle))
}

/** The player's own icon, worn on the cover as the way back to it. */
const icons = new Map<string, Promise<string | null>>()
function appIcon(bundle: string): Promise<string | null> {
  if (IS_MAC) {
    if (!/^[\w.-]+$/.test(bundle)) return Promise.resolve(null)
    let p = icons.get(bundle)
    if (!p) {
      p = new Promise<string | null>((resolve) =>
        execFile('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${bundle}'`], { timeout: 4000 }, (err, out) => {
          const path = err ? undefined : out.split('\n').find((l) => l.endsWith('.app'))
          if (!path) return resolve(null)
          // The bundle's own .icns; Electron's file icon gives a blank placeholder for many apps on recent macOS.
          execFile('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', join(path, 'Contents', 'Info.plist')], (e2, name) => {
            const file = e2 ? '' : name.trim()
            const icns = file && join(path, 'Contents', 'Resources', file.endsWith('.icns') ? file : `${file}.icns`)
            const fallback = () =>
              app
                .getFileIcon(path, { size: 'normal' })
                .then((i) => resolve(i.isEmpty() ? null : i.toDataURL()))
                .catch(() => resolve(null))
            if (!icns || !existsSync(icns)) return fallback()
            // nativeImage can't read .icns; sips turns it into a small PNG.
            const png = join(app.getPath('temp'), `shiori-player-${bundle}.png`)
            execFile('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '64', icns, '--out', png], (e3) => {
              const img = e3 ? undefined : nativeImage.createFromPath(png)
              if (!img || img.isEmpty()) return fallback()
              resolve(img.toDataURL())
            })
          })
        })
      )
      icons.set(bundle, p)
    }
    return p
  }
  if (IS_WIN) {
    if (!safeWinId(bundle)) return Promise.resolve(null)
    let p = icons.get(bundle)
    if (!p) {
      p = (async () => {
        const r = await runWin(`exe ${bundle}`)
        const exePath = typeof r?.path === 'string' && existsSync(r.path) ? r.path : undefined
        if (!exePath) return null
        try {
          const img = await app.getFileIcon(exePath, { size: 'normal' })
          return img.isEmpty() ? null : img.toDataURL()
        } catch {
          return null
        }
      })()
      icons.set(bundle, p)
    }
    return p
  }
  return Promise.resolve(null)
}
