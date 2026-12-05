import { net } from 'electron'
import type { QuotaView, QuotaWindow, ServiceQuota } from '../shared/types'
import { parseModel, type Provider } from '../shared/models'
import { DEEPSEEK_URL, onLimit, onStatusChange, onWorked, serviceStatus } from './ai'
import { onTurnFailed } from './call'
import { serviceExhausted, serviceSignedOut } from './phone'
import { claudeEnv, findClaude } from './claude'
import { codexRateLimits, onCodexRateLimits } from './codex'
import { execCli } from './platform'
import { contactsOn, getSettings } from './settings'
import { allowanceBack, allowanceUntil } from './tasks'

/*
 * How much the owner has left on each connected service, for the status block in the top bar. Nothing here spends
 * any of it: Claude Code answers /usage without calling a model, Codex has a read for its rate limits, and DeepSeek
 * a balance endpoint. Both subscriptions are the owner's whole account, so the numbers include use outside Shiori.
 *
 * Read on start, every five minutes for the services Shiori runs on, a little after each of the owner's tasks, and
 * when the owner opens the panel or asks.
 */

let view: QuotaView = { services: [], inUse: [] }
let notify: (v: QuotaView) => void = () => {}
let reading: Promise<QuotaView> | undefined
/** Services a run found out of allowance; only another run that works says they are back, since a read can miss a
 * limit (Claude's per-model week, Google's spending cap). */
const ranOut = new Set<Provider>()

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** "Nov 15 at 8:50pm", "Nov 21 at 3pm" or "8:50pm", in the local time zone, the next such moment. */
export function parseReset(text: string, now = new Date()): number | undefined {
  const m = text.match(/(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i)
  if (!m) return undefined
  const [, mon, day, year, h, min, ap] = m
  let hour = +h % 12
  if (ap.toLowerCase() === 'pm') hour += 12
  const d = new Date(now)
  d.setSeconds(0, 0)
  d.setHours(hour, min ? +min : 0)
  if (mon) {
    const mi = MONTHS.indexOf(mon.toLowerCase())
    if (mi < 0) return undefined
    d.setMonth(mi, +day)
    if (year) d.setFullYear(+year)
    else if (d.getTime() < now.getTime() - 24 * 3600_000) d.setFullYear(d.getFullYear() + 1)
  } else if (d.getTime() < now.getTime()) d.setDate(d.getDate() + 1)
  return d.getTime()
}

/**
 * Claude Code's /usage, run headless, prints lines such as
 * "Current session: 82% used · resets Nov 15 at 8:50pm (Australia/Sydney)" and
 * "Current week (all models): 37% used · resets Nov 21 at 3pm (Australia/Sydney)". A per-model weekly line is left out.
 */
export function parseClaudeUsage(text: string, now = new Date()): QuotaWindow[] {
  const out: QuotaWindow[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*Current (session|week \(all models\))\s*:\s*(\d+(?:\.\d+)?)%\s*used(.*)$/i)
    if (!m) continue
    out.push({
      minutes: /session/i.test(m[1]) ? 300 : 10080,
      left: Math.max(0, Math.min(1, 1 - +m[2] / 100)),
      resetsAt: parseReset(m[3], now)
    })
  }
  return out
}

async function readClaude(): Promise<ServiceQuota> {
  const path = await findClaude()
  if (!path) return { provider: 'claude', failed: true }
  try {
    const { stdout } = await execCli(path, ['-p', '/usage', '--output-format', 'json'], { env: claudeEnv(), timeout: 30_000, maxBuffer: 4 << 20 })
    const result = JSON.parse(stdout).result ?? ''
    const windows = parseClaudeUsage(String(result))
    return windows.length ? { provider: 'claude', windows } : { provider: 'claude', failed: true }
  } catch {
    return { provider: 'claude', failed: true }
  }
}

async function readCodex(): Promise<ServiceQuota> {
  try {
    const limits = await codexRateLimits()
    const windows = [limits?.primary, limits?.secondary]
      .filter((w): w is NonNullable<typeof w> => !!w)
      .map((w) => ({
        minutes: w.windowDurationMins ?? 300,
        left: Math.max(0, Math.min(1, 1 - w.usedPercent / 100)),
        // Codex gives seconds
        resetsAt: w.resetsAt ? (w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt) : undefined
      }))
    return windows.length ? { provider: 'openai', windows } : { provider: 'openai', failed: true }
  } catch {
    return { provider: 'openai', failed: true }
  }
}

async function readDeepseek(): Promise<ServiceQuota> {
  try {
    const res = await net.fetch(`${DEEPSEEK_URL}/user/balance`, {
      headers: { Authorization: `Bearer ${getSettings().deepseekKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000)
    })
    if (!res.ok) return { provider: 'deepseek', failed: true }
    const b = await res.json()
    const infos: { currency: string; total_balance: string }[] = b.balance_infos ?? []
    const info = infos.find((i) => i.currency === 'CNY') ?? infos[0]
    if (!info) return { provider: 'deepseek', failed: true }
    return { provider: 'deepseek', balance: { amount: parseFloat(info.total_balance) || 0, currency: info.currency, usable: b.is_available !== false } }
  } catch {
    return { provider: 'deepseek', failed: true }
  }
}

/** The services there is something to read for; a Gemini API key has no allowance or balance to ask about. */
type Readable = ServiceQuota['provider']
const READERS: Record<Readable, () => Promise<ServiceQuota>> = { claude: readClaude, openai: readCodex, deepseek: readDeepseek }

/** The services picked for processing, chat or calls (calls only while the contacts are on). */
function inUse(): Provider[] {
  const s = getSettings()
  return [...new Set([s.processModel, s.chatModel, ...(contactsOn() ? [s.callModel] : [])].map((m) => parseModel(m).provider))]
}

/** Asked again while a read was under way, which may have started before whatever changed */
let again = false

/** Read the connected services; `all` also reads those Shiori doesn't run on now, for the open panel. */
export function readQuota(all: boolean): Promise<QuotaView> {
  if (reading) again = true
  reading ??= (async () => {
    const status = await serviceStatus()
    const connected = (['claude', 'openai', 'deepseek'] as const).filter((p) => status[p].state === 'ready')
    const using = inUse().filter((p): p is Readable => (connected as Provider[]).includes(p))
    const signedOut = inUse().filter((p): p is 'claude' | 'openai' => (p === 'claude' || p === 'openai') && status[p].state === 'signedOut')
    const want = all ? connected : using
    const fresh = await Promise.all(want.map((p) => READERS[p]()))
    // Keep what was read before for services not read this time; drop services no longer connected.
    const services = connected
      .map((p) => fresh.find((q) => q.provider === p) ?? view.services.find((q) => q.provider === p))
      .filter((q): q is ServiceQuota => !!q)
      // a failed read keeps the last good numbers
      .map((q) => (q.failed ? (view.services.find((o) => o.provider === q.provider && !o.failed) ?? q) : q))
    view = { services, inUse: using, signedOut, checkedAt: Date.now() }
    for (const p of inUse()) serviceSignedOut(p, (signedOut as string[]).includes(p))
    // Only what was actually read this time says the allowance is gone or back.
    for (const q of fresh.filter((q) => !q.failed && using.includes(q.provider))) {
      const empty = q.windows?.filter((w) => w.left <= 0) ?? []
      const out = !!empty.length || (!!q.balance && !q.balance.usable)
      const resetsAt = empty.map((w) => w.resetsAt ?? 0).sort((a, b) => b - a)[0] || undefined
      if (out) {
        serviceExhausted(q.provider, true, resetsAt)
        if (resetsAt) allowanceUntil(q.provider, resetsAt)
      } else if (!ranOut.has(q.provider)) serviceExhausted(q.provider, false)
    }
    notify(view)
    return view
  })().finally(() => {
    reading = undefined
    if (again) {
      again = false
      void readQuota(false)
    }
  })
  return reading
}

export const quotaView = (): QuotaView => ({ ...view, inUse: inUse().filter((p): p is Readable => view.services.some((q) => q.provider === p)) })

let soon: NodeJS.Timeout | undefined
/** After the owner's task is done, read again once things settle. */
export function quotaSoon(): void {
  if (soon) clearTimeout(soon)
  soon = setTimeout(() => void readQuota(false), 10_000)
}

export function initQuota(onChange: (v: QuotaView) => void): void {
  notify = onChange
  setTimeout(() => void readQuota(false), 5_000)
  setInterval(() => void readQuota(false), 5 * 60_000)
  // Codex says when its numbers change while it runs.
  onCodexRateLimits(() => quotaSoon())
  // Signed in or out somewhere: the block and the notices follow at once.
  onStatusChange(() => void readQuota(false))
  // A call that couldn't reach its model may have run out of allowance.
  onTurnFailed(() => quotaSoon())
  // A run said the allowance is gone: tell the owner now, and read for when it comes back.
  onLimit(({ provider, resetsAt }) => {
    ranOut.add(provider)
    serviceExhausted(provider, true, resetsAt)
    if (resetsAt) allowanceUntil(provider, resetsAt)
    quotaSoon()
  })
  // A run went through: whatever was out is back.
  onWorked((p) => {
    ranOut.delete(p)
    serviceExhausted(p, false)
    allowanceBack(p)
  })
}
