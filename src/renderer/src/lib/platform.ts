import { api } from '../api'

export const isMac = api.platform === 'darwin'
export const isWin = api.platform === 'win32'

export const MOD = isMac ? '⌘' : 'Ctrl+'

export const modKey = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey)
