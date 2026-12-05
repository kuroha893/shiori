import { useEffect, useState } from 'react'
import type { OpenReviewAccount, Settings } from '../../../shared/types'
import { pickModel, type ModelOption, type ModelUse, type ServiceStatus } from '../../../shared/models'
import { api } from '../api'
import { isWin } from '../lib/platform'
import { Modal, themeOptions } from './Chrome'
import { ContactsList } from './ContactsList'
import { GlossaryList } from './GlossaryList'
import { FontPicker } from './FontPicker'
import { Icon } from './Icon'
import { ModelPicker } from './ModelPicker'
import { CHATGPT_DOWNLOAD, GEMINI_KEYS, installClaudeCode, installCodexCli, installGeminiCli, KeyInput, LinkButton, Pill, saveDeepseekKey, saveGeminiKey, Steps, useServicePolling, Waiting } from './ServiceSetup'

/** The OpenReview account conference papers download through: signing in happens on OpenReview's own page. */
function OpenReviewRow() {
  const [account, setAccount] = useState<OpenReviewAccount | null>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const load = () => api.openReviewAccount().then((a) => setAccount(a ?? null))
    load()
    return api.onOpenReviewChanged(load)
  }, [])
  const signIn = async () => {
    setBusy(true)
    try {
      await api.openReviewSignIn()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="set-row">
      <label>OpenReview</label>
      {account ? (
        <>
          <div className="path" title={account.name}>
            {account.name}
          </div>
          <button className="btn sm" onClick={() => api.openReviewSignOut()}>
            退出
          </button>
        </>
      ) : (
        <>
          <span className="spacer" />
          <button className="btn sm" disabled={busy || account === undefined} onClick={signIn}>
            登录
          </button>
        </>
      )}
    </div>
  )
}

/** Claude and DeepSeek both run in Claude Code, so it unfolds under the Claude row until it is installed. */
const InstallClaudeCode = () => (
  <div className="svc-more">
    <Steps steps={installClaudeCode({ title: <Waiting>装好后这里会自动检测到</Waiting> })} />
  </div>
)

const InstallCodexCli = () => (
  <div className="svc-more">
    <Steps steps={installCodexCli({ title: <Waiting>装好后这里会自动检测到</Waiting> })} />
  </div>
)

/** Gemini runs in Gemini CLI with the owner's key; while its install steps are open, keep looking for it. */
function GeminiRow({ services, onStatus, refresh }: { services: ServiceStatus; onStatus: (s: ServiceStatus) => void; refresh: (fresh?: boolean) => void }) {
  const [editing, setEditing] = useState(false)
  const [installing, setInstalling] = useState(false)
  const { gemini } = services
  const missing = gemini.state === 'missing'
  useEffect(() => {
    if (!installing || !missing) return
    const t = setInterval(() => refresh(true), 3000)
    return () => clearInterval(t)
  }, [installing, missing, refresh])
  return (
    <>
      <div className="svc-row">
        <span className="svc-name">Gemini</span>
        <span className="svc-kind faint">API</span>
        <span className="spacer" />
        {gemini.state === 'ready' ? <Pill ok>已连接</Pill> : missing ? <Pill>未安装 Gemini CLI</Pill> : null}
        {missing && !installing && (
          <button className="btn sm" onClick={() => setInstalling(true)}>
            安装
          </button>
        )}
        {!editing && (
          <button className="btn sm" onClick={() => setEditing(true)}>
            {gemini.hasKey ? '更换 key' : '填写 key'}
          </button>
        )}
      </div>
      {missing && installing && (
        <div className="svc-more">
          <Steps steps={installGeminiCli({ title: <Waiting>装好后这里会自动检测到</Waiting> })} />
        </div>
      )}
      {editing && (
        <div className="svc-more">
          <KeyInput
            placeholder="AIza…"
            save={saveGeminiKey((status) => {
              setEditing(false)
              onStatus(status)
            })}
            onCancel={() => setEditing(false)}
          />
          <div className="svc-link">
            <LinkButton url={GEMINI_KEYS}>在 Google AI Studio 创建 key</LinkButton>
          </div>
        </div>
      )}
    </>
  )
}

function Services({ services, onStatus, refresh }: { services?: ServiceStatus; onStatus: (s: ServiceStatus) => void; refresh: (fresh?: boolean) => void }) {
  const [editingKey, setEditingKey] = useState(false)
  if (!services) return <div className="svc"><div className="svc-row faint">检查中…</div></div>
  const { claude, openai, deepseek } = services
  return (
    <div className="svc">
      <div className="svc-row">
        <span className="svc-name">Claude</span>
        <span className="svc-kind faint">订阅</span>
        <span className="spacer" />
        {claude.state === 'ready' ? (
          <Pill ok>已连接</Pill>
        ) : claude.state === 'signedOut' ? (
          <>
            <Pill>未登录</Pill>
            <button className="btn sm" onClick={() => api.serviceLogin('claude')}>
              登录
            </button>
          </>
        ) : (
          <Pill>未安装 Claude Code</Pill>
        )}
      </div>
      {claude.state === 'missing' && <InstallClaudeCode />}
      <div className="svc-row">
        <span className="svc-name">ChatGPT</span>
        <span className="svc-kind faint">订阅</span>
        <span className="spacer" />
        {openai.state === 'ready' ? (
          <Pill ok>已连接{openai.via === 'desktop' ? ' · ChatGPT 桌面版' : ''}</Pill>
        ) : openai.state === 'signedOut' ? (
          <>
            <Pill>未登录</Pill>
            <button className="btn sm" onClick={() => api.serviceLogin('openai')}>
              登录
            </button>
          </>
        ) : (
          <>
            <Pill>{isWin ? '未安装 Codex CLI' : '未安装'}</Pill>
            {!isWin && (
              <button className="btn sm" onClick={() => api.openExternal(CHATGPT_DOWNLOAD)}>
                下载 ChatGPT 桌面版
              </button>
            )}
          </>
        )}
      </div>
      {isWin && openai.state === 'missing' && <InstallCodexCli />}
      <div className="svc-row">
        <span className="svc-name">DeepSeek</span>
        <span className="svc-kind faint">API</span>
        <span className="spacer" />
        {deepseek.state === 'ready' ? <Pill ok>已连接</Pill> : deepseek.state === 'needsClaudeCode' ? <Pill>需要 Claude Code</Pill> : null}
        {!editingKey && (
          <button className="btn sm" onClick={() => setEditingKey(true)}>
            {deepseek.state === 'noKey' ? '填写 key' : '更换 key'}
          </button>
        )}
      </div>
      {editingKey && (
        <div className="svc-more">
          <KeyInput
            placeholder="sk-…"
            save={saveDeepseekKey((status) => {
              setEditingKey(false)
              onStatus(status)
            })}
            onCancel={() => setEditingKey(false)}
          />
        </div>
      )}
      <GeminiRow services={services} onStatus={onStatus} refresh={refresh} />
    </div>
  )
}

export function SettingsModal(props: {
  settings: Settings
  services?: ServiceStatus
  onChange: (patch: Partial<Settings>) => void
  onLibraryChosen: (s: Settings) => void
  refreshServices: (fresh?: boolean) => void
  onServices: (s: ServiceStatus) => void
  onClose: () => void
  toast: (text: string) => void
}) {
  const { settings: s, services, refreshServices } = props
  const models: ModelOption[] = services?.models ?? []

  useServicePolling(services, refreshServices)

  const picker = (label: string, use: ModelUse) => (
    <div className="set-row">
      <label>{label}</label>
      <ModelPicker
        value={pickModel(s[`${use}Model`], models, use)}
        options={models.filter((m) => use !== 'process' || m.process)}
        onChange={(v) => props.onChange({ [`${use}Model`]: v })}
        effort={s[`${use}Effort`]}
        onEffort={(v) => props.onChange({ [`${use}Effort`]: v })}
      />
    </div>
  )

  return (
    <Modal title="设置" onClose={props.onClose}>
      <section className="set-section">
        <h3>模型选择</h3>
        <div className="set-rows">
          <Services services={services} onStatus={props.onServices} refresh={props.refreshServices} />
          {picker('处理论文', 'process')}
          <div className="set-row">
            <label>附录</label>
            <div className="seg">
              {(
                [
                  ['translate', '翻译'],
                  ['skip', '跳过']
                ] as const
              ).map(([v, label]) => (
                <button key={v} className={s.appendix === v ? 'on' : ''} onClick={() => props.onChange({ appendix: v })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          {picker('问答默认', 'chat')}
          {s.contactsEnabled && picker('通话模型', 'call')}
        </div>
      </section>

      <section className="set-section">
        <h3>书库</h3>
        <div className="set-rows">
          <div className="set-row">
            <div className="path" title={s.libraryPath}>
              {s.libraryPath}
            </div>
            <button className="btn sm" onClick={async () => props.onLibraryChosen(await api.chooseLibrary())}>
              更改
            </button>
          </div>
          <div className="set-row">
            <label>论文标题</label>
            <div className="seg">
              {(
                [
                  ['zh', '翻译'],
                  ['en', '原文']
                ] as const
              ).map(([v, label]) => (
                <button key={v} className={s.paperTitle === v ? 'on' : ''} onClick={() => props.onChange({ paperTitle: v })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <OpenReviewRow />
        </div>
      </section>

      <section className="set-section">
        <h3>阅读</h3>
        <div className="set-rows">
          <div className="set-row">
            <label>主题</label>
            <div className="seg">
              {themeOptions.map((t) => (
                <button key={t.id} className={s.theme === t.id ? 'on' : ''} onClick={() => props.onChange({ theme: t.id })}>
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="set-row">
            <label>正文字体</label>
            <div className="seg">
              <button className={s.readingFont === 'serif' ? 'on' : ''} onClick={() => props.onChange({ readingFont: 'serif' })}>
                {isWin ? '宋体 · Georgia' : '宋体 · Charter'}
              </button>
              <button className={s.readingFont === 'sans' ? 'on' : ''} onClick={() => props.onChange({ readingFont: 'sans' })}>
                {isWin ? '微软雅黑 · 界面字体' : '苹方 · 界面字体'}
              </button>
            </div>
          </div>
          <div className="set-row">
            <label>界面字体</label>
            <FontPicker kind="ui" value={s.uiFont} onChange={(uiFont) => props.onChange({ uiFont })} />
          </div>
          <div className="set-row">
            <label>等宽字体</label>
            <FontPicker kind="mono" value={s.monoFont} onChange={(monoFont) => props.onChange({ monoFont })} />
          </div>
        </div>
      </section>

      <section className="set-section">
        <h3>壁纸</h3>
        <div className="set-rows">
          <WallpaperRow />
          <div className="set-row">
            <label>用在</label>
            <div className="seg multi">
              {(
                [
                  ['room', '大厅'],
                  ['pages', '书库，会议'],
                  ['reading', '阅读']
                ] as const
              ).map(([v, label]) => {
                const on = s.wallpaperIn.includes(v)
                return (
                  <button
                    key={v}
                    className={on ? 'on' : ''}
                    onClick={() => props.onChange({ wallpaperIn: on ? s.wallpaperIn.filter((p) => p !== v) : [...s.wallpaperIn, v] })}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>
          {s.wallpaperIn.includes('pages') && (
            <div className="set-row">
              <label>模糊度</label>
              <BlurStepper value={s.wallpaperBlur} onChange={(wallpaperBlur) => props.onChange({ wallpaperBlur })} />
            </div>
          )}
          {s.wallpaperIn.includes('reading') && (
            <>
              <div className="set-row">
                <label>阅读页</label>
                <div className="seg">
                  {(
                    [
                      ['sheet', '纸张'],
                      ['full', '铺满']
                    ] as const
                  ).map(([v, label]) => (
                    <button key={v} className={s.readingWall === v ? 'on' : ''} onClick={() => props.onChange({ readingWall: v })}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="set-row">
                <label>阅读页模糊度</label>
                <BlurStepper value={s.readingBlur} onChange={(readingBlur) => props.onChange({ readingBlur })} />
              </div>
            </>
          )}
        </div>
      </section>

      <section className="set-section">
        <h3>联系人</h3>
        <div className="set-rows">
          <div className="set-row">
            <label>联系人功能</label>
            <div className="seg">
              {(
                [
                  [true, '开启'],
                  [false, '关闭']
                ] as const
              ).map(([v, label]) => (
                <button key={label} className={s.contactsEnabled === v ? 'on' : ''} onClick={() => props.onChange({ contactsEnabled: v })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          {s.contactsEnabled && <ContactsList petShown={s.petShown} onPetShown={(petShown) => props.onChange({ petShown })} toast={props.toast} />}
        </div>
      </section>

      {s.contactsEnabled && (
        <section className="set-section">
          <h3>声音</h3>
          <div className="set-rows">
            <div className="set-row">
              <label>Fish Audio 密钥</label>
              <input className="input" type="password" spellCheck={false} value={s.fishKey} onChange={(e) => props.onChange({ fishKey: e.target.value.trim() })} />
            </div>
            <div className="set-row">
              <label>声音模型</label>
              <div className="seg">
                {['s2.1-pro', 's2.1-pro-free', 'drama-3'].map((m) => (
                  <button key={m} className={s.fishModel === m ? 'on' : ''} onClick={() => props.onChange({ fishModel: m })}>
                    {m}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      <section className="set-section">
        <h3>术语表</h3>
        <GlossaryList />
      </section>
    </Modal>
  )
}

/** How blurred the wallpaper is behind the other pages: one step at a time, or typed. */
function BlurStepper({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const MAX = 60
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const clamp = (v: number) => Math.min(MAX, Math.max(0, Math.round(v)))
  const commit = () => {
    const v = parseInt(text, 10)
    const next = Number.isFinite(v) ? clamp(v) : value
    setText(String(next))
    if (next !== value) onChange(next)
  }
  return (
    <div className="stepper">
      <button className="icon-btn" onClick={() => onChange(clamp(value - 1))}>
        <Icon name="minus" size={14} />
      </button>
      <input
        className="input mono stepper-input"
        value={text}
        inputMode="numeric"
        onChange={(e) => {
          const t = e.target.value.replace(/\D/g, '').slice(0, 2)
          setText(t)
          const v = parseInt(t, 10)
          if (v >= 0 && v <= MAX) onChange(v)
        }}
        onFocus={(e) => e.target.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            onChange(clamp(value + (e.key === 'ArrowUp' ? 1 : -1)))
          }
        }}
      />
      <button className="icon-btn" onClick={() => onChange(clamp(value + 1))}>
        <Icon name="plus" size={14} />
      </button>
    </div>
  )
}

/** The wallpaper of 大厅: a small preview, then choose or remove. */
function WallpaperRow() {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    api.roomView().then((v) => setUrl(v.wallpaper))
    return api.onRoomChanged((v) => setUrl(v.wallpaper))
  }, [])
  return (
    <div className="set-row">
      {url && <img className="set-wallpaper" src={url} alt="" />}
      <span className="spacer" />
      {url && (
        <button className="btn sm" onClick={() => api.clearWallpaper()}>
          移除
        </button>
      )}
      <button className="btn sm" onClick={() => api.chooseWallpaper()}>
        {url ? '更换' : '选择'}
      </button>
    </div>
  )
}
