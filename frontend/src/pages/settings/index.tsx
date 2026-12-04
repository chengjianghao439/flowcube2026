import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Sun, Moon, Monitor, Sparkles, RotateCcw, Building2, ArrowRight, RefreshCw, Laptop } from 'lucide-react'
import PageHeader from '@/components/shared/PageHeader'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useThemeStore, type ThemePreference } from '@/store/themeStore'
import { useXiaomanPetStore } from '@/store/xiaomanPetStore'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { CURRENT_ERP_WEB_VERSION } from '@/constants/appVersion'
import { getElectronBridge, isElectronRuntime } from '@/lib/platform'
import { toast } from '@/lib/toast'

const THEME_PREF_OPTIONS: { value: ThemePreference; label: string; hint: string; icon: typeof Sun }[] = [
  { value: 'light', label: '浅色模式', hint: '灰白工作面与深蓝强调', icon: Sun },
  { value: 'dark', label: '深色模式', hint: '低眩光深灰蓝工作面', icon: Moon },
  { value: 'system', label: '跟随系统', hint: '自动匹配操作系统外观', icon: Monitor },
]

export default function SettingsPage() {
  const navigate = useNavigate()
  const { can } = usePermission()
  const addTab = useWorkspaceStore(s => s.addTab)
  const canViewCompany = can(PERMISSIONS.SETTINGS_VIEW)
  const canUseAssistant = can(PERMISSIONS.ASSISTANT_USE)
  const isDesktop = isElectronRuntime()

  const themePreference = useThemeStore(s => s.preference)
  const resolvedTheme = useThemeStore(s => s.resolved)
  const setThemePreference = useThemeStore(s => s.setPreference)

  const petEnabled = useXiaomanPetStore(s => s.petEnabled)
  const setPetEnabled = useXiaomanPetStore(s => s.setPetEnabled)
  const resetPetPosition = useXiaomanPetStore(s => s.resetPetPosition)

  const [checkingUpdate, setCheckingUpdate] = useState(false)

  const handleOpenCompanyInfo = () => {
    const reg = buildWorkspaceTabRegistrationFromPath('/settings/company')
    if (addTab({ ...reg, title: '公司信息' })) {
      navigate('/settings/company')
    }
  }

  const handleCheckDesktopUpdate = async () => {
    const fn = getElectronBridge()?.triggerUpdateCheck
    if (typeof fn !== 'function') return
    setCheckingUpdate(true)
    try {
      await fn()
      toast.success('已发起客户端更新检查')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '检查更新失败')
    } finally {
      setCheckingUpdate(false)
    }
  }

  return (
    <div className="desktop-page-sample settings-page-sample space-y-5">
      <PageHeader
        title="系统设置"
        description="管理界面外观、随行助手与本机客户端偏好，修改即时保存在当前设备并生效。"
      />

      <div className="sample-settings-grid">
        {/* 外观与显示 */}
        <section className="sample-settings-card" aria-label="外观与显示">
          <header>
            <h2>外观与显示</h2>
            <span className="sample-settings-count">
              本机偏好 · 当前{resolvedTheme === 'dark' ? '深色' : '浅色'}
            </span>
          </header>
          <div className="space-y-3 py-5">
            <p className="text-xs text-muted-foreground">
              切换界面配色主题，同步作用于 ERP、PDA 与桌面端窗口外壳，仅保存在本机，不影响团队其他成员；打印模板纸张画布保持白底黑字。
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3" role="group" aria-label="界面外观主题">
              {THEME_PREF_OPTIONS.map(({ value, label, hint, icon: Icon }) => {
                const active = themePreference === value
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setThemePreference(value)}
                    className={`flex items-start gap-3 rounded-lg border px-3.5 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? 'border-primary bg-accent/70 text-foreground'
                        : 'border-border bg-card text-foreground hover:bg-muted/40'
                    }`}
                  >
                    <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ${active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>
                      <Icon className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{label}</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </section>

        {/* 小满随行伙伴（仅具备小满使用权限者展示） */}
        {canUseAssistant && (
          <section className="sample-settings-card" aria-label="小满随行伙伴">
            <header>
              <h2 className="inline-flex items-center gap-1.5">
                <Sparkles className="size-4 text-muted-foreground" aria-hidden="true" />
                小满随行伙伴
              </h2>
              <span className="sample-settings-count">本机偏好</span>
            </header>
            <div className="sample-settings-fields divide-y divide-border">
              <div className="sample-setting-row">
                <div>
                  <p className="text-sm font-medium text-foreground">显示随行悬浮球</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    在右下角显示可拖拽的小满随行助手。隐藏后仍可从顶栏「小满」进入完整工作台。
                  </p>
                </div>
                <div className="flex items-center gap-2.5">
                  <Switch
                    checked={petEnabled}
                    onCheckedChange={setPetEnabled}
                    aria-label="显示随行悬浮球"
                  />
                  <span className="text-xs font-medium text-foreground">{petEnabled ? '已开启' : '已隐藏'}</span>
                </div>
              </div>

              <div className="sample-setting-row">
                <div>
                  <p className="text-sm font-medium text-foreground">悬浮球位置</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    如果悬浮球停靠在屏幕边缘找不到或位置偏出视野，可一键恢复到右下角默认位置。
                  </p>
                </div>
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!petEnabled}
                    onClick={() => {
                      resetPetPosition()
                      toast.success('小满悬浮球已恢复到默认位置')
                    }}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    恢复默认位置
                  </Button>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 客户端与版本 */}
        <section className="sample-settings-card" aria-label="客户端与版本">
          <header>
            <h2 className="inline-flex items-center gap-1.5">
              <Laptop className="size-4 text-muted-foreground" aria-hidden="true" />
              客户端与版本
            </h2>
            <span className="sample-settings-count tabular-nums">v{CURRENT_ERP_WEB_VERSION}</span>
          </header>
          <div className="sample-settings-fields divide-y divide-border">
            <div className="sample-setting-row">
              <div>
                <p className="text-sm font-medium text-foreground">当前运行环境</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {isDesktop ? '极序 Flow 桌面客户端（支持本机打印与自动更新）' : 'Web 浏览器端'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-muted px-2.5 py-1 font-mono text-xs font-medium text-foreground tabular-nums">
                  v{CURRENT_ERP_WEB_VERSION}
                </span>
                {isDesktop && typeof getElectronBridge()?.triggerUpdateCheck === 'function' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    loading={checkingUpdate}
                    onClick={() => void handleCheckDesktopUpdate()}
                  >
                    {!checkingUpdate && <RefreshCw className="size-3.5" aria-hidden="true" />}
                    {checkingUpdate ? '检查中…' : '检查更新'}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* 企业资料快捷跳转（有权限者可见） */}
        {canViewCompany && (
          <section className="sample-settings-card" aria-label="公司信息与业务参数">
            <header>
              <h2 className="inline-flex items-center gap-1.5">
                <Building2 className="size-4 text-muted-foreground" aria-hidden="true" />
                公司信息与业务参数
              </h2>
              <span className="sample-settings-count">独立专用页</span>
            </header>
            <div className="flex flex-col gap-3 py-5 sm:flex-row sm:items-center sm:justify-between">
              <p className="max-w-2xl text-sm text-muted-foreground">
                企业工商信息、开票资料、公司 Logo、默认仓库与商品加价比例已迁至独立的「公司信息」页面统一维护。
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 self-start sm:self-center"
                onClick={handleOpenCompanyInfo}
              >
                前往公司信息
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
