import { app } from 'electron'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Settings } from '../shared/types'
import { normalizeModel } from '../shared/models'

const defaults: Settings = {
  libraryPath: join(homedir(), 'Documents', 'Shiori'),
  deepseekKey: '',
  geminiKey: '',
  processModel: 'claude:opus',
  chatModel: 'claude:opus',
  processEffort: 'high',
  chatEffort: 'medium',
  callEffort: 'low',
  appendix: 'translate',
  paperTitle: 'zh',
  libraryView: 'card',
  libraryGroup: 'none',
  theme: 'system',
  readingFont: 'serif',
  uiFont: 'Outfit Variable',
  monoFont: 'DM Mono',
  fontSize: 18,
  lineHeight: 1.85,
  panelWidth: 400,
  panelFontSize: 13.5,
  callModel: 'claude:opus',
  callMood: 'normal',
  petShown: false,
  fishKey: '',
  fishModel: 's2.1-pro',
  view: 'zh',
  wallpaperIn: ['room'],
  wallpaperBlur: 24,
  readingBlur: 24,
  readingWall: 'sheet',
  contactsEnabled: true,
  mutedContacts: []
}

const file = () => join(app.getPath('userData'), 'settings.json')

let cache: Settings | undefined

export function getSettings(): Settings {
  if (!cache) {
    try {
      const { fishVoice, callLanguage, wallpaperUse, ...saved } = JSON.parse(readFileSync(file(), 'utf8'))
      cache = { ...defaults, ...saved }
      // Where the wallpaper shows used to be one of three steps, each including the one before.
      if (!saved.wallpaperIn && wallpaperUse) {
        cache!.wallpaperIn = wallpaperUse === 'all' ? ['room', 'pages', 'reading'] : wallpaperUse === 'pages' ? ['room', 'pages'] : ['room']
        cache!.readingBlur = saved.wallpaperBlur ?? defaults.readingBlur
      }
      for (const k of ['processModel', 'chatModel', 'callModel'] as const) cache![k] = normalizeModel(cache![k])
      // Voice and language used to be one setting, from before there could be several contacts.
      if (fishVoice !== undefined && !cache!.contacts?.yachiyo) {
        cache!.contacts = { ...cache!.contacts, yachiyo: { voice: fishVoice, language: callLanguage ?? 'ja' } }
      }
    } catch {
      cache = { ...defaults }
    }
  }
  return cache!
}

/** Whether the contacts are switched on: they write, take calls and stand on the desktop only then. */
export const contactsOn = (): boolean => getSettings().contactsEnabled !== false

export function saveSettings(patch: Partial<Settings>): Settings {
  cache = { ...getSettings(), ...patch }
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(file(), JSON.stringify(cache, null, 2))
  return cache
}
