import type { Contact, ContactDraft } from '../shared/contacts'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Annotation, ArxivPeek, ChatEvent, Folder, GlossaryEntry, JournalDay, NowPlaying, OpenReviewAccount, PaperMeta, PetState, PhoneThread, PhoneView, RoomView, Settings, StudyPlan, StudyState, TaskAction, TaskList, QuotaView } from '../shared/types'
import type { ServiceStatus } from '../shared/models'
import type { ConfOverview, EditionView, Follow, LaterItem, ListedPaper, PaperQuery } from '../shared/conferences'

const on = <T>(channel: string, fn: (v: T) => void) => {
  const h = (_e: unknown, v: T) => fn(v)
  ipcRenderer.on(channel, h)
  return () => {
    ipcRenderer.off(channel, h)
  }
}

const api = {
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch: Partial<Settings>) => ipcRenderer.invoke('settings:set', patch),
  chooseLibrary: () => ipcRenderer.invoke('settings:chooseLibrary'),
  listTerms: (): Promise<GlossaryEntry[]> => ipcRenderer.invoke('glossary:list'),
  saveTerm: (entry: Omit<GlossaryEntry, 'id'> & { id?: string }): Promise<GlossaryEntry[]> => ipcRenderer.invoke('glossary:save', entry),
  deleteTerm: (id: string): Promise<GlossaryEntry[]> => ipcRenderer.invoke('glossary:delete', id),
  listFolders: (): Promise<Folder[]> => ipcRenderer.invoke('folders:list'),
  createFolder: (name: string): Promise<Folder> => ipcRenderer.invoke('folders:create', name),
  renameFolder: (id: string, name: string) => ipcRenderer.invoke('folders:rename', id, name),
  deleteFolder: (id: string) => ipcRenderer.invoke('folders:delete', id),
  serviceStatus: (fresh?: boolean): Promise<ServiceStatus> => ipcRenderer.invoke('services:status', fresh),
  serviceLogin: (provider: 'claude' | 'openai') => ipcRenderer.invoke('services:login', provider),
  openTerminal: () => ipcRenderer.invoke('services:terminal'),
  setFishKey: (key: string): Promise<{ error?: string; settings?: Settings }> => ipcRenderer.invoke('voice:fishKey', key),
  setDeepseekKey: (key: string): Promise<{ error?: string; status: ServiceStatus }> => ipcRenderer.invoke('services:deepseekKey', key),
  setGeminiKey: (key: string): Promise<{ error?: string; status: ServiceStatus }> => ipcRenderer.invoke('services:geminiKey', key),

  listPapers: () => ipcRenderer.invoke('papers:list'),
  importDialog: () => ipcRenderer.invoke('papers:importDialog'),
  importFiles: (files: File[]) => ipcRenderer.invoke('papers:importPaths', files.map((f) => webUtils.getPathForFile(f))),
  importArxiv: (input: string) => ipcRenderer.invoke('papers:importArxiv', input),
  peekArxiv: (input: string): Promise<ArxivPeek | undefined> => ipcRenderer.invoke('papers:peekArxiv', input),
  clipboardArxiv: (): Promise<string | undefined> => ipcRenderer.invoke('clipboard:arxiv'),
  updatePaper: (id: string, patch: Partial<PaperMeta>) => ipcRenderer.invoke('papers:update', id, patch),
  processPaper: (id: string, fresh?: boolean) => ipcRenderer.invoke('papers:process', id, fresh),
  writeGuide: (id: string) => ipcRenderer.invoke('papers:guide', id),
  translateAppendix: (id: string) => ipcRenderer.invoke('papers:appendix', id),
  findVenue: (id: string): Promise<{ changed: boolean; meta?: PaperMeta }> => ipcRenderer.invoke('papers:findVenue', id),
  cancelPaper: (id: string) => ipcRenderer.invoke('papers:cancel', id),
  trashPaper: (id: string) => ipcRenderer.invoke('papers:trash', id),
  revealPaper: (id: string) => ipcRenderer.invoke('papers:reveal', id),
  loadDoc: (id: string) => ipcRenderer.invoke('papers:doc', id),
  loadAnnotations: (id: string) => ipcRenderer.invoke('papers:annotations', id),
  saveAnnotations: (id: string, list: Annotation[]) => ipcRenderer.invoke('papers:saveAnnotations', id, list),
  loadChat: (id: string) => ipcRenderer.invoke('papers:chat', id),
  loadNote: (id: string): Promise<object | null> => ipcRenderer.invoke('papers:note', id),
  saveNote: (id: string, doc: object) => ipcRenderer.invoke('papers:saveNote', id, doc),
  saveNoteImage: (id: string, ext: string, bytes: ArrayBuffer): Promise<string> => ipcRenderer.invoke('papers:saveNoteImage', id, ext, bytes),
  saveChatImage: (id: string, ext: string, bytes: ArrayBuffer): Promise<string> => ipcRenderer.invoke('chat:saveImage', id, ext, bytes),

  tasks: (): Promise<TaskList> => ipcRenderer.invoke('tasks:list'),
  taskAct: (a: TaskAction) => ipcRenderer.invoke('tasks:act', a),
  onTasksChanged: (fn: (list: TaskList) => void) => on('tasks:changed', fn),
  quota: (): Promise<QuotaView> => ipcRenderer.invoke('quota:get'),
  readQuota: (): Promise<QuotaView> => ipcRenderer.invoke('quota:read'),
  onQuotaChanged: (fn: (v: QuotaView) => void) => on('quota:changed', fn),

  ask: (id: string, input: { text: string; quote?: { block: string; text: string }; images?: string[]; model?: string; effort?: string }) =>
    ipcRenderer.invoke('chat:ask', id, input),
  stopAsking: (id: string) => ipcRenderer.invoke('chat:stop', id),
  resetChat: (id: string) => ipcRenderer.invoke('chat:reset', id),
  openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),

  petState: (): Promise<PetState> => ipcRenderer.invoke('pet:state'),
  togglePet: (contact: string): Promise<PetState> => ipcRenderer.invoke('pet:toggle', contact),
  callReading: (id: string | null) => ipcRenderer.send('call:reading', id),
  revealMemory: (contact: string) => ipcRenderer.invoke('call:revealMemory', contact),
  listContacts: (): Promise<Contact[]> => ipcRenderer.invoke('contacts:list'),
  saveContact: (draft: ContactDraft): Promise<Contact[]> => ipcRenderer.invoke('contacts:save', draft),
  deleteContact: (id: string): Promise<Contact[]> => ipcRenderer.invoke('contacts:delete', id),
  contactRomaji: (name: string): Promise<string> => ipcRenderer.invoke('contacts:romaji', name),
  pickPortrait: (): Promise<string | undefined> => ipcRenderer.invoke('contacts:pickPortrait'),
  contactPicture: (id: string, name: 'portrait.jpg' | 'avatar-source.jpg'): Promise<string | undefined> => ipcRenderer.invoke('contacts:picture', id, name),
  onContactsChanged: (fn: (list: Contact[]) => void) => on('contacts:changed', fn),
  onPetChanged: (fn: (s: PetState) => void) => on('pet:changed', fn),

  confOverview: (): Promise<ConfOverview> => ipcRenderer.invoke('conf:overview'),
  confStart: () => ipcRenderer.invoke('conf:start'),
  confAdd: (name: string, fullName?: string) => ipcRenderer.invoke('conf:add', name, fullName),
  confSetTracking: (id: string, on: boolean) => ipcRenderer.invoke('conf:setTracking', id, on),
  confDelete: (id: string) => ipcRenderer.invoke('conf:delete', id),
  confRetry: (id: string) => ipcRenderer.invoke('conf:retry', id),
  confAddPast: (id: string, year: number) => ipcRenderer.invoke('conf:addPast', id, year),
  confChooseMark: (id: string) => ipcRenderer.invoke('conf:chooseMark', id),
  confClearMark: (id: string) => ipcRenderer.invoke('conf:clearMark', id),
  confDeleteEdition: (conf: string, year: number) => ipcRenderer.invoke('conf:deleteEdition', conf, year),
  confRefresh: (conf: string, year: number) => ipcRenderer.invoke('conf:refresh', conf, year),
  confEdition: (conf: string, year: number): Promise<EditionView | undefined> => ipcRenderer.invoke('conf:edition', conf, year),
  confPapers: (q: PaperQuery): Promise<ListedPaper[]> => ipcRenderer.invoke('conf:papers', q),
  confPaper: (ref: string): Promise<ListedPaper | undefined> => ipcRenderer.invoke('conf:paper', ref),
  confSeen: (conf: string, year: number) => ipcRenderer.invoke('conf:seen', conf, year),
  confTranslate: (ref: string): Promise<string> => ipcRenderer.invoke('conf:translate', ref),
  confImport: (ref: string): Promise<PaperMeta | { signIn: true }> => ipcRenderer.invoke('conf:import', ref),
  openReviewAccount: (): Promise<OpenReviewAccount | undefined> => ipcRenderer.invoke('openreview:account'),
  openReviewSignIn: (): Promise<OpenReviewAccount | undefined> => ipcRenderer.invoke('openreview:signIn'),
  openReviewSignOut: () => ipcRenderer.invoke('openreview:signOut'),
  followAdd: (name: string): Promise<Follow> => ipcRenderer.invoke('follows:add', name),
  followFromFolders: () => ipcRenderer.invoke('follows:fromFolders'),
  followFromMap: (edition: string, o: { branch?: string; theme?: string }): Promise<Follow> => ipcRenderer.invoke('follows:fromMap', edition, o),
  followUpdate: (id: string, patch: Partial<Pick<Follow, 'name' | 'note' | 'keywords'>>) => ipcRenderer.invoke('follows:update', id, patch),
  followDelete: (id: string) => ipcRenderer.invoke('follows:delete', id),
  laterList: (): Promise<LaterItem[]> => ipcRenderer.invoke('later:list'),
  laterSet: (ref: string, on: boolean) => ipcRenderer.invoke('later:set', ref, on),
  laterRemove: (ref: string) => ipcRenderer.invoke('later:remove', ref),
  laterSeen: () => ipcRenderer.invoke('later:seen'),
  onConfChanged: (fn: () => void) => on('conf:changed', fn),
  onLaterChanged: (fn: () => void) => on('later:changed', fn),
  onOpenReviewChanged: (fn: () => void) => on('openreview:changed', fn),

  roomView: (): Promise<RoomView> => ipcRenderer.invoke('room:view'),
  chooseWallpaper: () => ipcRenderer.invoke('room:chooseWallpaper'),
  clearWallpaper: () => ipcRenderer.invoke('room:clearWallpaper'),
  journal: (year: number, month: number): Promise<JournalDay[]> => ipcRenderer.invoke('room:journal', year, month),
  study: (): Promise<StudyState | null> => ipcRenderer.invoke('room:study'),
  studyPlan: (): Promise<StudyPlan> => ipcRenderer.invoke('room:studyPlan'),
  studyStart: (plan: StudyPlan, withContact?: string) => ipcRenderer.invoke('room:studyStart', plan, withContact),
  studyPause: () => ipcRenderer.invoke('room:studyPause'),
  studyResume: () => ipcRenderer.invoke('room:studyResume'),
  studyStop: () => ipcRenderer.invoke('room:studyStop'),
  onRoomChanged: (fn: (v: RoomView) => void) => on('room:changed', fn),
  phoneView: (): Promise<PhoneView> => ipcRenderer.invoke('phone:view'),
  phoneThread: (id: string): Promise<PhoneThread> => ipcRenderer.invoke('phone:thread', id),
  phoneRead: (id: string) => ipcRenderer.invoke('phone:read', id),
  phoneMute: (id: string, on: boolean) => ipcRenderer.invoke('phone:mute', id, on),
  phoneAct: (notice: string) => ipcRenderer.invoke('phone:act', notice),
  onPhoneChanged: (fn: (v: PhoneView) => void) => on('phone:changed', fn),
  onStudyChanged: (fn: (s: StudyState | null) => void) => on('room:study', fn),
  nowPlaying: (withCover: boolean): Promise<NowPlaying | undefined> => ipcRenderer.invoke('np:get', withCover),
  playerSend: (command: 'play' | 'pause' | 'toggle' | 'next' | 'previous') => ipcRenderer.invoke('np:send', command),
  showPlayer: (bundle: string) => ipcRenderer.invoke('np:show', bundle),
  playerIcon: (bundle: string): Promise<string | null> => ipcRenderer.invoke('np:icon', bundle),

  onPaperChanged: (fn: (m: PaperMeta) => void) => on('paper:changed', fn),
  onFoldersChanged: (fn: (f: Folder[]) => void) => on('folders:changed', fn),
  onPaperRemoved: (fn: (id: string) => void) => on('paper:removed', fn),
  onChatEvent: (fn: (e: ChatEvent) => void) => on('chat:event', fn)
}

// Used only by the hidden pdf.js worker window.
const workerBridge = {
  ready: () => ipcRenderer.send('worker:ready'),
  onCall: (fn: (id: number, method: string, args: any) => void) =>
    ipcRenderer.on('worker:call', (_e, id: number, method: string, args: any) => fn(id, method, args)),
  reply: (id: number, error: string | null, value: unknown) => ipcRenderer.send('worker:result', id, error, value)
}

contextBridge.exposeInMainWorld('api', api)
contextBridge.exposeInMainWorld('workerBridge', workerBridge)

export type Api = typeof api
export type WorkerBridge = typeof workerBridge
