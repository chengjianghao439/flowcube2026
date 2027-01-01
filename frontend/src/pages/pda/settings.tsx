/**
 * PDA 系统设置
 * 路由：/pda/settings
 *
 * 主视图只展示简洁菜单项（外观与显示、扫码提示音与震动、设备绑定、检查更新）
 * 与外部独立的「退出登录」按钮；外观与扫码提示音各自进入专用二级视图调整。
 * 不设业务权限门槛，任何已登录 PDA 的操作员均可访问。
 */
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Sun, Moon, Monitor, Smartphone, RefreshCw, ChevronRight, LogOut, RotateCcw, Volume2,
} from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaPageTransition from '@/components/pda/PdaPageTransition'
import type { PdaTransitionDirection } from '@/lib/pdaTransition'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useAuthStore } from '@/store/authStore'
import { useThemeStore, type ThemePreference } from '@/store/themeStore'
import { usePdaSoundStore } from '@/store/pdaSoundStore'
import {
  PDA_ERROR_SOUND_OPTIONS,
  PDA_SUCCESS_SOUND_OPTIONS,
  PDA_VOLUME_OPTIONS,
  playPdaErrorSound,
  playPdaSuccessSound,
} from '@/lib/pdaSounds'
import { performSessionLogout } from '@/lib/authSession'
import { getDeviceCredential, getDeviceSession, getPendingWarehouseChoice } from '@/lib/pdaDeviceBinding'
import { visibleAccountIdentity } from '@/lib/visibleAccountIdentity'
import { CURRENT_ERP_WEB_VERSION } from '@/constants/appVersion'

type SettingsView = 'root' | 'appearance' | 'sound'

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemePreference
  label: string
  hint: string
  icon: typeof Sun
}> = [
  { value: 'light', label: '浅色', hint: '灰白工作面与深蓝强调', icon: Sun },
  { value: 'dark', label: '深色', hint: '低眩光深灰蓝工作面', icon: Moon },
  { value: 'system', label: '跟随系统', hint: '自动匹配设备系统外观', icon: Monitor },
]

export default function PdaSettingsPage() {
  const navigate = useNavigate()
  const user = useAuthStore(s => s.user)
  const themePreference = useThemeStore(s => s.preference)
  const resolvedTheme = useThemeStore(s => s.resolved)
  const setThemePreference = useThemeStore(s => s.setPreference)
  const successSound = usePdaSoundStore(s => s.successSound)
  const errorSound = usePdaSoundStore(s => s.errorSound)
  const soundVolume = usePdaSoundStore(s => s.volume)
  const vibrateEnabled = usePdaSoundStore(s => s.vibrateEnabled)
  const setSuccessSound = usePdaSoundStore(s => s.setSuccessSound)
  const setErrorSound = usePdaSoundStore(s => s.setErrorSound)
  const setSoundVolume = usePdaSoundStore(s => s.setVolume)
  const setVibrateEnabled = usePdaSoundStore(s => s.setVibrateEnabled)
  const resetSoundDefaults = usePdaSoundStore(s => s.resetDefaults)

  const [viewState, setViewState] = useState<{ view: SettingsView; direction: PdaTransitionDirection }>({
    view: 'root',
    direction: 'none',
  })
  const view = viewState.view
  const openSubView = (next: Exclude<SettingsView, 'root'>) => {
    setViewState({ view: next, direction: 'forward' })
  }
  const backToRoot = () => {
    setViewState({ view: 'root', direction: 'back' })
  }
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false)
  const [, setBindingTick] = useState(0)

  useEffect(() => {
    const onChange = () => setBindingTick(t => t + 1)
    window.addEventListener('pda:device-binding-change', onChange)
    return () => window.removeEventListener('pda:device-binding-change', onChange)
  }, [])

  // 二级设置页按 PDA 实体返回键时，先退回设置主页而不是直接退出到工作台
  useEffect(() => {
    if (view === 'root') return
    const onHardwareBack = (event: Event) => {
      event.preventDefault()
      setViewState({ view: 'root', direction: 'back' })
    }
    window.addEventListener('pda:hardware-back', onHardwareBack)
    return () => window.removeEventListener('pda:hardware-back', onHardwareBack)
  }, [view])

  const credential = getDeviceCredential()
  const session = getDeviceSession()
  const deviceBound = !!credential
  const sessionReady = !!session?.warehouseId
  const identity = visibleAccountIdentity(user ?? {})

  const selectedThemeOption = THEME_OPTIONS.find(o => o.value === themePreference) ?? THEME_OPTIONS[0]
  const selectedSuccessOption = PDA_SUCCESS_SOUND_OPTIONS.find(o => o.id === successSound) ?? PDA_SUCCESS_SOUND_OPTIONS[0]
  const selectedErrorOption = PDA_ERROR_SOUND_OPTIONS.find(o => o.id === errorSound) ?? PDA_ERROR_SOUND_OPTIONS[0]

  const deviceTone = !deviceBound ? 'danger' : sessionReady ? 'success' : 'warning'
  const deviceStatusLabel = !deviceBound ? '未绑定' : sessionReady ? '已绑定' : getPendingWarehouseChoice() ? '待选仓' : '待续期'
  const deviceSubtitle = !deviceBound
    ? '点击扫码绑定设备'
    : session?.warehouseName
      ? `${credential.deviceCode} · ${session.warehouseName}`
      : credential.deviceCode
  const soundSummary = `${selectedSuccessOption.label} / ${selectedErrorOption.label}`

  const content = view === 'appearance' ? (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader title="外观与显示" backLabel="← 系统设置" onBack={backToRoot} />
        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-md space-y-4 px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))]">
            <PdaCard className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">界面主题</h2>
                <span className="text-xs text-muted-foreground">
                  当前{resolvedTheme === 'dark' ? '深色' : '浅色'}
                </span>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                切换界面配色主题，仅保存在当前设备并即时生效，不影响其他同事。
              </p>
              <div className="grid grid-cols-3 gap-2" role="group" aria-label="界面外观主题">
                {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
                  const active = themePreference === value
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setThemePreference(value)}
                      className={`flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border px-2 py-2.5 text-center transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95 ${
                        active
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-card text-foreground active:bg-muted'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`flex h-8 w-8 items-center justify-center rounded-lg ${
                          active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                      </span>
                      <span className="text-sm font-semibold leading-tight">{label}</span>
                    </button>
                  )
                })}
              </div>
              <p className="text-xs text-muted-foreground">{selectedThemeOption.hint}</p>
            </PdaCard>
          </div>
        </div>
      </div>
    ) : view === 'sound' ? (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader title="扫码提示音与震动" backLabel="← 系统设置" onBack={backToRoot} />
        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-md space-y-4 px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))]">
            <PdaCard className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">提示音量</h2>
                <button
                  type="button"
                  onClick={() => {
                    resetSoundDefaults()
                    playPdaSuccessSound('crisp-chime', 'high', { interruptPrevious: true })
                  }}
                  className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  恢复默认
                </button>
              </div>
              <div className="grid grid-cols-3 gap-2" role="group" aria-label="提示音量">
                {PDA_VOLUME_OPTIONS.map(opt => {
                  const active = soundVolume === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setSoundVolume(opt.value)
                        if (successSound !== 'none') {
                          playPdaSuccessSound(successSound, opt.value, { interruptPrevious: true })
                        } else if (errorSound !== 'none') {
                          playPdaErrorSound(errorSound, opt.value, { interruptPrevious: true })
                        }
                      }}
                      className={`min-h-11 rounded-md border px-3 text-sm font-semibold transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95 ${
                        active
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-card text-foreground active:bg-muted'
                      }`}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>

              {/* 扫描成功提示音 */}
              <div className="space-y-2 border-t border-border pt-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-medium text-foreground">扫描成功提示音</p>
                  <span className="text-xs text-muted-foreground">点击自动播放</span>
                </div>
                <div className="grid grid-cols-2 gap-2" role="group" aria-label="扫描成功提示音">
                  {PDA_SUCCESS_SOUND_OPTIONS.map(opt => {
                    const active = successSound === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setSuccessSound(opt.id)
                          playPdaSuccessSound(opt.id, soundVolume, { interruptPrevious: true })
                        }}
                        className={`flex min-h-11 items-center justify-center rounded-md border px-3 py-2 text-sm font-semibold transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95 ${
                          active
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border bg-card text-foreground active:bg-muted'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
                <p className="text-xs text-muted-foreground">{selectedSuccessOption.hint}</p>
              </div>

              {/* 扫描失败提示音 */}
              <div className="space-y-2 border-t border-border pt-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-medium text-foreground">扫描失败提示音</p>
                  <span className="text-xs text-muted-foreground">点击自动播放</span>
                </div>
                <div className="grid grid-cols-2 gap-2" role="group" aria-label="扫描失败提示音">
                  {PDA_ERROR_SOUND_OPTIONS.map(opt => {
                    const active = errorSound === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setErrorSound(opt.id)
                          playPdaErrorSound(opt.id, soundVolume, { interruptPrevious: true })
                        }}
                        className={`flex min-h-11 items-center justify-center rounded-md border px-3 py-2 text-sm font-semibold transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95 ${
                          active
                            ? 'border-destructive bg-destructive/10 text-destructive-ink'
                            : 'border-border bg-card text-foreground active:bg-muted'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
                <p className="text-xs text-muted-foreground">{selectedErrorOption.hint}</p>
              </div>

              {/* 震动反馈 */}
              <div className="flex min-h-11 items-center justify-between gap-3 border-t border-border pt-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">震动反馈</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">扫码成功短震、失败双震</p>
                </div>
                <Switch
                  className="relative after:absolute after:-inset-x-1 after:-inset-y-3"
                  checked={vibrateEnabled}
                  onCheckedChange={setVibrateEnabled}
                  aria-label="震动反馈"
                />
              </div>
            </PdaCard>
          </div>
        </div>
      </div>
    ) : (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title="系统设置" backLabel="← 工作台" onBack={() => navigate('/pda', { state: { pdaTransition: 'back' } })} />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-md space-y-4 px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))]">
          {/* 统一设置菜单栏 */}
          <PdaCard className="overflow-hidden p-0 divide-y divide-border">
            <button
              type="button"
              onClick={() => openSubView('appearance')}
              className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors motion-reduce:transition-none active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  {resolvedTheme === 'dark' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">外观与显示</p>
                  <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {selectedThemeOption.label}{themePreference === 'system' && `（当前${resolvedTheme === 'dark' ? '深色' : '浅色'}）`}
                  </p>
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => openSubView('sound')}
              className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors motion-reduce:transition-none active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <Volume2 className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">扫码提示音与震动</p>
                  <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{soundSummary}</p>
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => navigate('/pda/bind?from=settings', { state: { from: '/pda/settings', pdaTransition: 'forward' } })}
              className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors motion-reduce:transition-none active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <Smartphone className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">设备绑定</p>
                  <p className="mt-0.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {deviceSubtitle}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <SoftStatusLabel label={deviceStatusLabel} tone={deviceTone} />
                <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              </div>
            </button>

            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event('pda:check-update'))}
              className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors motion-reduce:transition-none active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-info/10 text-info-ink">
                  <RefreshCw className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">检查更新</p>
                  <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                    当前版本 v{CURRENT_ERP_WEB_VERSION}
                  </p>
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </PdaCard>

          {/* 外部仅保留独立退出登录按钮 */}
          <Button
            type="button"
            variant="outline"
            size="pda"
            className="w-full px-4 text-destructive-ink hover:text-destructive-ink"
            onClick={() => setLogoutConfirmOpen(true)}
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            退出登录
          </Button>
        </div>
      </div>

      {logoutConfirmOpen && (
        <PdaDialog
          title="退出当前账号"
          description="退出后将返回操作员登录页，下一位同事可直接登录作业。"
          onDismiss={() => setLogoutConfirmOpen(false)}
          footer={
            <div className="flex gap-2">
              <Button variant="outline" size="pda" className="flex-1 px-3" onClick={() => setLogoutConfirmOpen(false)}>
                取消
              </Button>
              <Button
                variant="destructive"
                size="pda"
                className="flex-1 px-3"
                onClick={() => {
                  setLogoutConfirmOpen(false)
                  performSessionLogout()
                }}
              >
                确认退出
              </Button>
            </div>
          }
        >
          <p className="text-sm text-foreground">
            当前操作员：<span className="font-semibold">{identity.name}</span>
          </p>
        </PdaDialog>
      )}
    </div>
  )

  return (
    <PdaPageTransition transitionKey={view} direction={viewState.direction} resetScroll>
      {content}
    </PdaPageTransition>
  )
}
