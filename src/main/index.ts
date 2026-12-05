import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, net, protocol, shell } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Annotation, ChatEvent, GlossaryEntry, PaperMeta, Settings, TaskAction } from '../shared/types'
import * as lib from './library'
import { getSettings, saveSettings } from './settings'
import { inTerminal, openLogin } from './claude'
import { closeCodex, openCodexLogin } from './codex'
import { checkDeepseekKey, serviceStatus } from './ai'
import { checkGeminiKey } from './gemini'
import { createFolder, deleteFolder, loadFolders, renameFolder } from './folders'
import { cancel, enqueue, initJobs, pendingFromPapers, prepare, restart, startAppendix, startGuide } from './jobs'
import { addTask, allowanceBack, forgetPaper, initTasks, loadTasks, taskAction, taskList } from './tasks'
import { initQuota, quotaSoon, quotaView, readQuota } from './quota'
import { initVenues } from './venue'
import { deleteEntry, loadGlossary, saveEntry } from './glossary'
import { ask, resetChat, stopAsking } from './chat'
import { destroyWorker } from './worker'
import { closePet, initPet, syncPet } from './pet'
import { checkFishKey, endCall, initCall, placeCall, startCall, watchPaper } from './call'
import { contactAsset, initContacts } from './contacts'
import { initConferences, markFile } from './conferences'
import { initOpenReview } from './openreview'
import { initRoom, wallpaperFile } from './room'
import { initPhone, phoneContactsChanged, phoneLibraryChanged, phonePaper } from './phone'
import { closeNowPlaying, initNowPlaying } from './nowplaying'
import { IS_MAC, IS_WIN } from './platform'

// Development: a separate profile (settings + default library) so tests don't touch the real one.
if (process.env.SHIORI_USER_DATA) app.setPath('userData', process.env.SHIORI_USER_DATA)

// On Windows, double-clicking the app while it's running would spawn a second process fighting over userData;
// enforce a single instance and focus/reopen the main window instead.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'shiori', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
])

let main: BrowserWindow | undefined

const isDark = () => {
  const t = getSettings().theme
  return t === 'dark' || (t === 'system' && nativeTheme.shouldUseDarkColors)
}

const bg = () => {
  const t = getSettings().theme
  return t === 'sepia' ? '#f6f1e7' : isDark() ? '#131315' : '#fcfdfe'
}

const titleBarOverlay = () => ({
  color: '#00000000',
  symbolColor: isDark() ? '#e4e4e7' : '#1f2328',
  height: 48
})

const syncWindowChrome = () => {
  if (!main || main.isDestroyed()) return
  main.setBackgroundColor(bg())
  if (IS_WIN) main.setTitleBarOverlay(titleBarOverlay())
}

function createWindow(): void {
  const iconPath = join(app.getAppPath(), 'build', 'icon.png')
  main = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 860,
    minHeight: 560,
    title: 'Shiori',
    ...(IS_MAC
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 18 } }
      : IS_WIN
        ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlay(), autoHideMenuBar: true }
        : { autoHideMenuBar: true }),
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    backgroundColor: bg(),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  })
  if (!IS_MAC) main.setMenuBarVisibility(false)
  main.once('ready-to-show', () => main?.show())
  // Links in answers and papers open in the browser, never inside the app.
  main.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  main.webContents.on('will-navigate', (e, url) => {
    if (url !== main?.webContents.getURL()) {
      e.preventDefault()
      if (/^https?:/.test(url)) shell.openExternal(url)
    }
  })
  if (process.env.ELECTRON_RENDERER_URL) main.loadURL(process.env.ELECTRON_RENDERER_URL)
  else main.loadFile(join(__dirname, '../renderer/index.html'))
  main.on('closed', () => {
    main = undefined
    closePet()
    destroyWorker()
    // On Windows/Linux, closing the main window exits the app cleanly (avoiding hidden worker/call windows keeping a ghost process alive).
    if (!IS_MAC) app.quit()
  })
}

const send = (channel: string, payload: unknown) => main?.webContents.send(channel, payload)
const paperChanged = (meta: PaperMeta) => {
  send('paper:changed', meta)
  watchPaper(meta)
  phonePaper(meta)
}
const foldersChanged = () => send('folders:changed', loadFolders())
/** The task list of the library now in use */
const reloadTasks = () => loadTasks(pendingFromPapers(), (id) => !!lib.readMeta(id))

async function addPdf(path: string): Promise<PaperMeta> {
  const meta = lib.importPdf(path)
  paperChanged(meta)
  await prepare(meta.id).catch(() => {})
  return lib.readMeta(meta.id) ?? meta
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => getSettings())
  ipcMain.handle('settings:set', (_e, patch: Partial<Settings>) => {
    const s = saveSettings(patch)
    if ('theme' in patch) syncWindowChrome()
    if ('petShown' in patch) syncPet()
    if ('contactsEnabled' in patch) {
      // Switched off: whoever is on the line hangs up, and the phone drops their conversations.
      if (!s.contactsEnabled) closePet()
      phoneContactsChanged()
    }
    if ('processModel' in patch || 'chatModel' in patch || 'callModel' in patch || 'contactsEnabled' in patch) void readQuota(false)
    // another model for the papers: the queue stops waiting on the old one
    if ('processModel' in patch) allowanceBack()
    if (patch.libraryPath) {
      lib.ensureLibrary()
      loadGlossary()
      reloadTasks()
      phoneLibraryChanged()
    }
    return s
  })
  ipcMain.handle('settings:chooseLibrary', async () => {
    const r = await dialog.showOpenDialog(main!, { properties: ['openDirectory', 'createDirectory'], message: '选择书库文件夹' })
    if (r.canceled || !r.filePaths[0]) return getSettings()
    const s = saveSettings({ libraryPath: r.filePaths[0] })
    lib.ensureLibrary()
    loadGlossary()
    reloadTasks()
    phoneLibraryChanged()
    return s
  })

  ipcMain.handle('glossary:list', () => loadGlossary())
  ipcMain.handle('glossary:save', (_e, entry: Omit<GlossaryEntry, 'id'> & { id?: string }) => saveEntry(entry))
  ipcMain.handle('glossary:delete', (_e, id: string) => deleteEntry(id))

  ipcMain.handle('folders:list', () => loadFolders())
  ipcMain.handle('folders:create', (_e, name: string) => {
    const folder = createFolder(name)
    foldersChanged()
    return folder
  })
  ipcMain.handle('folders:rename', (_e, id: string, name: string) => {
    renameFolder(id, name)
    foldersChanged()
  })
  ipcMain.handle('folders:delete', (_e, id: string) => {
    deleteFolder(id).forEach(paperChanged)
    foldersChanged()
  })

  ipcMain.handle('services:status', (_e, fresh?: boolean) => serviceStatus(fresh))
  ipcMain.handle('services:login', (_e, provider: 'claude' | 'openai') => (provider === 'openai' ? openCodexLogin() : openLogin()))
  ipcMain.handle('services:terminal', () => inTerminal())
  ipcMain.handle('voice:fishKey', async (_e, key: string) => {
    const error = await checkFishKey(key.trim())
    return error ? { error } : { settings: saveSettings({ fishKey: key.trim() }) }
  })
  ipcMain.handle('services:deepseekKey', async (_e, key: string) => {
    const clean = key.trim()
    const error = clean ? await checkDeepseekKey(clean) : undefined
    if (!error) saveSettings({ deepseekKey: clean })
    return { error, status: await serviceStatus(true) }
  })
  ipcMain.handle('services:geminiKey', async (_e, key: string) => {
    const clean = key.trim()
    const error = clean ? await checkGeminiKey(clean) : undefined
    if (!error) saveSettings({ geminiKey: clean })
    return { error, status: await serviceStatus(true) }
  })

  ipcMain.handle('papers:list', () => lib.listPapers())
  ipcMain.handle('papers:importDialog', async () => {
    const r = await dialog.showOpenDialog(main!, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'PDF', extensions: ['pdf'] }] })
    const out: PaperMeta[] = []
    for (const p of r.filePaths) out.push(await addPdf(p))
    return out
  })
  ipcMain.handle('papers:importPaths', async (_e, paths: string[]) => {
    const out: PaperMeta[] = []
    for (const p of paths.filter((p) => p.toLowerCase().endsWith('.pdf'))) out.push(await addPdf(p))
    return out
  })
  ipcMain.handle('papers:peekArxiv', (_e, input: string) => lib.peekArxiv(input))
  // An arXiv id or link on the clipboard, offered when the import box opens
  ipcMain.handle('clipboard:arxiv', async () => {
    const text = (await clipboard.readText()).trim()
    return text.length < 300 && lib.parseArxivId(text) ? text : undefined
  })
  ipcMain.handle('papers:importArxiv', async (_e, input: string) => {
    const meta = await lib.importArxiv(input)
    paperChanged(meta)
    await prepare(meta.id).catch(() => {})
    return lib.readMeta(meta.id) ?? meta
  })
  ipcMain.handle('papers:update', (_e, id: string, patch: Partial<PaperMeta>) => {
    const meta = lib.updateMeta(id, patch)
    if (meta) paperChanged(meta)
    return meta
  })
  // fresh: 重新处理, from the start; otherwise an interrupted paper carries on
  ipcMain.handle('papers:process', (_e, id: string, fresh?: boolean) => (fresh ? restart(id) : enqueue(id)))
  ipcMain.handle('papers:guide', (_e, id: string) => startGuide(id))
  ipcMain.handle('papers:appendix', (_e, id: string) => startAppendix(id))
  ipcMain.handle('papers:findVenue', async (_e, id: string) => ({ changed: !!(await addTask(id, 'venue')), meta: lib.readMeta(id) }))
  ipcMain.handle('papers:cancel', (_e, id: string) => cancel(id))
  ipcMain.handle('papers:trash', async (_e, id: string) => {
    forgetPaper(id)
    await lib.trashPaper(id)
    send('paper:removed', id)
  })
  ipcMain.handle('papers:reveal', (_e, id: string) => lib.revealPaper(id))
  ipcMain.handle('papers:doc', (_e, id: string) => lib.loadDoc(id))
  ipcMain.handle('papers:annotations', (_e, id: string) => lib.loadAnnotations(id))
  ipcMain.handle('papers:saveAnnotations', (_e, id: string, list: Annotation[]) => lib.saveAnnotations(id, list))
  ipcMain.handle('papers:chat', (_e, id: string) => lib.loadChat(id))
  ipcMain.handle('papers:note', (_e, id: string) => lib.loadNote(id))
  ipcMain.handle('papers:saveNote', (_e, id: string, doc: object) => lib.saveNote(id, doc))
  ipcMain.handle('papers:saveNoteImage', (_e, id: string, ext: string, bytes: ArrayBuffer) => lib.saveNoteImage(id, ext, bytes))
  ipcMain.handle('chat:saveImage', (_e, id: string, ext: string, bytes: ArrayBuffer) => lib.saveChatImage(id, ext, bytes))

  ipcMain.handle('tasks:list', () => taskList())
  ipcMain.handle('tasks:act', (_e, a: TaskAction) => taskAction(a))
  ipcMain.handle('quota:get', () => quotaView())
  ipcMain.handle('quota:read', () => readQuota(true))

  ipcMain.handle('chat:ask', (_e, id: string, input) => ask(id, input, (ev: ChatEvent) => send('chat:event', ev)))
  ipcMain.handle('chat:stop', (_e, id: string) => stopAsking(id))
  ipcMain.handle('chat:reset', (_e, id: string) => resetChat(id))

  ipcMain.handle('app:openExternal', (_e, url: string) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
  })
}

if (gotLock) {
  app.on('second-instance', () => {
    if (main && !main.isDestroyed()) {
      if (main.isMinimized()) main.restore()
      main.show()
      main.focus()
    } else if (app.isReady()) {
      createWindow()
    }
  })

  app.whenReady().then(() => {
  app.setName('Shiori')
  // shiori://paper/<id>/<path> serves files of a paper folder (PDF, figures, thumbnails); shiori://contact/<id>/<path> a contact's picture and character;
  // shiori://conf/<id>/mark a conference's downloaded mark; shiori://room/wallpaper the wallpaper of 大厅.
  // Every picture is marked shareable: the page reads pixels from them on a canvas (the lobby's brightness, the ink
  // of words on the phone's glass), which a picture without the mark would forbid.
  const shareable = async (res: Response | Promise<Response>): Promise<Response> => {
    const r = await res
    const headers = new Headers(r.headers)
    headers.set('Access-Control-Allow-Origin', '*')
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers })
  }
  protocol.handle('shiori', (req) => shareable(serve(req)))
  const serve = (req: Request): Response | Promise<Response> => {
    const u = new URL(req.url)
    if (u.host === 'contact') {
      const [id, ...rest] = u.pathname.slice(1).split('/').map(decodeURIComponent)
      const file = contactAsset(id, rest.join('/'))
      return file ? net.fetch(pathToFileURL(file).toString()) : new Response('not found', { status: 404 })
    }
    if (u.host === 'room') {
      const file = u.pathname === '/wallpaper' && wallpaperFile()
      if (!file) return new Response('not found', { status: 404 })
      return net.fetch(pathToFileURL(file).toString())
    }
    if (u.host === 'conf') {
      const file = markFile(decodeURIComponent(u.pathname.slice(1).split('/')[0]))
      return file ? net.fetch(pathToFileURL(file).toString()) : new Response('not found', { status: 404 })
    }
    if (u.host !== 'paper') return new Response('not found', { status: 404 })
    const [id, ...rest] = u.pathname.slice(1).split('/').map(decodeURIComponent)
    try {
      return net.fetch(pathToFileURL(lib.paperFile(id, rest.join('/'))).toString())
    } catch {
      return new Response('forbidden', { status: 403 })
    }
  }
  lib.ensureLibrary()
  loadGlossary()
  registerIpc()
  initPet(
    (state) => {
      send('pet:changed', state)
      if (state.contact) startCall(state.contact)
      else endCall()
    },
    () => placeCall()
  )
  initCall(closePet)
  initContacts((list) => send('contacts:changed', list))
  createWindow()
  initJobs(paperChanged)
  initVenues(paperChanged)
  // a task that has just finished has spent some allowance
  let lastRunning: string | undefined
  initTasks((list) => {
    send('tasks:changed', list)
    if (lastRunning && list.running?.key !== lastRunning) quotaSoon()
    lastRunning = list.running?.key
  })
  initQuota((v) => send('quota:changed', v))
  reloadTasks()
  initOpenReview({ send, window: () => main })
  initConferences({ send, paperChanged })
  initRoom({ send, window: () => main })
  initPhone({ send, papers: lib.listPapers() })
  initNowPlaying()
  nativeTheme.on('updated', () => syncWindowChrome())
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().some((w) => w.isVisible())) createWindow()
  })
})
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  destroyWorker()
  closePet()
  closeCodex()
  closeNowPlaying()
})
