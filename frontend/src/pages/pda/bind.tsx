/**
 * PDA 设备绑定
 * 路由：/pda/bind
 *
 * 管理员在 ERP「系统 → PDA 设备」里登记这台机器，屏幕上会出现一个绑定二维码。
 * 在这个页面扫那个码（或手动输入设备码+密钥）即可完成绑定，一台机器只需做一次。
 *
 * 绑定后这台机器的每次作业都会带上设备身份：绑了仓库的设备扫别仓的单据会被直接拒绝，
 * 机器丢了也能在 ERP 里一键停用、立即吊销它手上的票据。
 */
import { useState, useId, useRef, useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Camera } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCameraScanner } from '@/hooks/useCameraScanner'
import { Capacitor } from '@capacitor/core'
import {
  getDeviceBindingGeneration,
  getDeviceCredential,
  getDeviceSession,
  saveDeviceCredential,
  clearDeviceBinding,
  parseBindingPayload,
} from '@/lib/pdaDeviceBinding'
import { ensureDeviceSession } from '@/api/pda-session'

/**
 * 相机扫码引导浮层（扫描期间主内容整体让位，见 handleCameraScan）：
 * 浮层本身不画任何大块背景——相机画面由「WebView 背景透明」透出的原生视图呈现，
 * 悬浮 UI 只负责引导文案与取消按钮。
 */
function CameraOverlay({ onCancel, scanning }: { onCancel: () => void; scanning: boolean }) {
  useEffect(() => {
    const onHardwareBack = (event: Event) => {
      event.preventDefault()
      onCancel()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('pda:hardware-back', onHardwareBack)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pda:hardware-back', onHardwareBack)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onCancel])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="相机扫码"
      className="fixed inset-0 z-[60] flex flex-col items-center justify-between px-4 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(16vh,calc(2rem+env(safe-area-inset-bottom)))] pointer-events-none"
    >
      <div aria-hidden="true" className="flex flex-1 items-center justify-center w-full">
        <div className="relative h-56 w-56 max-h-[42vh] max-w-[70vw]">
          <span className="absolute left-0 top-0 h-7 w-7 rounded-tl-xl border-l-[3px] border-t-[3px] border-white" />
          <span className="absolute right-0 top-0 h-7 w-7 rounded-tr-xl border-r-[3px] border-t-[3px] border-white" />
          <span className="absolute bottom-0 left-0 h-7 w-7 rounded-bl-xl border-b-[3px] border-l-[3px] border-white" />
          <span className="absolute bottom-0 right-0 h-7 w-7 rounded-br-xl border-b-[3px] border-r-[3px] border-white" />
        </div>
      </div>

      <div className="flex flex-col items-center">
        <div className="pointer-events-auto rounded-2xl border border-white/20 bg-black/60 px-5 py-3 text-center text-white backdrop-blur-sm">
          <div role="status" className="text-sm">
            {scanning ? (
              <>
                <span aria-hidden="true" className="mr-2 inline-block h-3 w-3 motion-safe:animate-spin rounded-full border-2 border-white/30 border-t-white align-middle" />
                正在识别…
              </>
            ) : (
              '将二维码对准取景框'
            )}
          </div>
          <p className="mt-1 text-xs text-white/70">若相机已打开但没有画面，请检查系统相机权限</p>
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="pointer-events-auto mt-4 min-h-11 rounded-xl bg-background/90 px-8 py-2.5 text-sm font-medium text-foreground shadow-lg motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          取消
        </button>
      </div>
    </div>
  )
}

export default function PdaBindPage() {
  const fieldId = useId()
  const nav = useNavigate()
  const location = useLocation()
  const fromSettings =
    new URLSearchParams(location.search).get('from') === 'settings' ||
    (location.state as { from?: string } | null)?.from === '/pda/settings'
  const { flash, ok, err, warn } = usePdaFeedback()
  const { scan, close, scanning, open } = useCameraScanner()
  const [credential, setCredential] = useState(() => getDeviceCredential())
  const [session, setSession] = useState(() => getDeviceSession())
  const [manual, setManual] = useState({ code: '', secret: '' })
  const [manualOpen, setManualOpen] = useState(false)
  const [binding, setBinding] = useState(false)
  const [unbindConfirmOpen, setUnbindConfirmOpen] = useState(false)

  // 从系统设置进入设备绑定时，按 PDA 实体返回键回到系统设置（相机浮层或弹窗打开时让位给它们）
  useEffect(() => {
    if (!fromSettings || open || unbindConfirmOpen) return
    const onHardwareBack = (event: Event) => {
      event.preventDefault()
      nav('/pda/settings', { state: { pdaTransition: 'back' } })
    }
    window.addEventListener('pda:hardware-back', onHardwareBack)
    return () => window.removeEventListener('pda:hardware-back', onHardwareBack)
  }, [fromSettings, open, unbindConfirmOpen, nav])

  const bindingInProgress = useRef(false)

  async function bind(deviceCode: string, deviceSecret: string): Promise<boolean> {
    if (bindingInProgress.current) return false
    bindingInProgress.current = true
    setBinding(true)
    const saving = saveDeviceCredential(deviceCode, deviceSecret)
    const generation = getDeviceBindingGeneration()
    setCredential(getDeviceCredential())
    setSession(null)
    try {
      const persisted = await saving
      if (generation !== getDeviceBindingGeneration()) return false
      const created = await ensureDeviceSession()
      const currentCredential = getDeviceCredential()
      setCredential(currentCredential)
      setSession(getDeviceSession())
      if (!created) {
        if (currentCredential) {
          err('连不上服务器，无需重新扫码；请检查网络后重试')
        } else {
          err('绑定失败：设备码或密钥无效，也可能该设备已被停用，请让管理员确认后重新生成二维码')
        }
        return false
      }
      // 已使用的设备密钥无需继续显示。
      setManual({ code: '', secret: '' })
      setManualOpen(false)
      if (!persisted) {
        warn('设备已临时生效，但本机加密存储写入失败，重启后可能需要重新扫码')
      } else {
        ok('设备绑定成功')
      }
      return true
    } finally {
      bindingInProgress.current = false
      setBinding(false)
    }
  }

  async function handleRefreshSession() {
    if (bindingInProgress.current || !credential) return
    bindingInProgress.current = true
    setBinding(true)
    try {
      const created = await ensureDeviceSession()
      setCredential(getDeviceCredential())
      setSession(getDeviceSession())
      if (created) {
        ok('设备票据已刷新')
      } else if (getDeviceCredential()) {
        err('连不上服务器，请检查网络后重试')
      } else {
        err('设备凭据已失效或设备已被停用，请重新扫描绑定二维码')
      }
    } finally {
      bindingInProgress.current = false
      setBinding(false)
    }
  }

  async function handleScan(raw: string): Promise<PdaScanOutcome> {
    const parsed = parseBindingPayload(raw)
    if (!parsed) {
      err('这不是设备绑定二维码，请在 ERP「系统 → PDA 设备」里登记设备后扫那个码')
      return 'rejected'
    }
    const success = await bind(parsed.deviceCode, parsed.deviceSecret)
    return success ? 'accepted' : 'rejected'
  }

  async function handleCameraScan() {
    await scan(
      raw => {
        // 相机取景在原生层，一个扫码结果回调即完成本次绑定；关闭取景后 toast 提示
        close()
        void handleScan(raw)
      },
      reason => err(reason || '无法打开相机，请检查系统相机权限或确认相机未被其他应用占用'),
    )
  }

  async function handleUnbind() {
    await clearDeviceBinding()
    setCredential(null)
    setSession(null)
    warn('已解除绑定，这台机器需要重新扫码才能继续作业')
  }

  // —— 相机取景模式（startScan 的原生预览从 WebView 底层透出）—————
  // 页面主内容全部让位：只渲染透明根 + 引导浮层，否则 header/卡片/底栏的
  // 不透明背景会盖住预览，页面文字也会叠在相机画面上。
  if (open) {
    return (
      <div className="flex min-h-screen flex-col">
        <CameraOverlay onCancel={close} scanning={scanning} />
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="设备绑定"
        backLabel={fromSettings ? '← 系统设置' : '← 工作台'}
        onBack={() => nav(fromSettings ? '/pda/settings' : '/pda', { state: { pdaTransition: 'back' } })}
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto px-4 py-4 max-w-md mx-auto w-full space-y-3">
        {credential ? (
          <PdaCard active className="space-y-2">
            <div className="text-base font-semibold">{session ? '本机已绑定' : '本机已保存设备信息'}</div>
            <div className="space-y-1 text-sm">
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0 text-muted-foreground">设备码</span>
                <span className="min-w-0 text-right font-mono [overflow-wrap:anywhere]">{credential.deviceCode}</span>
              </div>
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0 text-muted-foreground">所属仓库</span>
                {/* 2026-09-17 验收修复：此前只显示原始仓库 ID（#1），仓库主管无法核对绑到哪个仓 */}
                <span className="min-w-0 text-right [overflow-wrap:anywhere]">
                  {session?.warehouseName
                    ? session.warehouseName
                    : session?.warehouseId
                      ? `#${session.warehouseId}`
                      : session
                        ? '设备不限仓，按账号权限作业'
                        : '重新登录后查看'}
                </span>
              </div>
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0 text-muted-foreground">票据状态</span>
                <span className="min-w-0 text-right [overflow-wrap:anywhere]">
                  <SoftStatusLabel label={session ? '有效' : '需重新登录以获取'} tone={session ? 'success' : 'danger'} />
                </span>
              </div>
            </div>
            <div className="space-y-2">
              {!session && (
                <Button type="button" size="lg" className="px-3 w-full" onClick={() => void handleRefreshSession()} disabled={binding}>
                  {binding ? '获取中…' : '重新获取设备票据'}
                </Button>
              )}
              <Button type="button" size="lg" variant="outline" className="px-3 w-full text-destructive-ink" onClick={() => setUnbindConfirmOpen(true)} disabled={binding}>解除绑定</Button>
            </div>
          </PdaCard>
        ) : (
          <PdaCard className="space-y-2">
            <div className="text-base font-semibold">本机尚未绑定设备</div>
            <p className="text-sm text-muted-foreground">
              请管理员在 ERP 端「系统 → PDA 设备」登记这台机器，然后用下方扫码框扫描屏幕上的二维码。
            </p>
          </PdaCard>
        )}

        <PdaCard className="space-y-2">
          <button
            type="button"
            className="min-h-11 w-full rounded-md text-left text-sm text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={manualOpen}
            aria-controls={`${fieldId}-manual`}
            onClick={() => setManualOpen(v => !v)}
          >
            {manualOpen ? '收起设备码与密钥' : '输入设备码与密钥'}
          </button>
          {manualOpen && (
            <div id={`${fieldId}-manual`} className="space-y-2">
              <label htmlFor={`${fieldId}-code`} className="block text-sm font-medium">设备码</label>
              <Input
                id={`${fieldId}-code`} className="min-h-11" data-scanner-manual="true"
                placeholder="设备码，例如 PDA-260726-4DE8"
                value={manual.code}
                onChange={e => setManual(m => ({ ...m, code: e.target.value }))}
              />
              <label htmlFor={`${fieldId}-secret`} className="block text-sm font-medium">设备密钥</label>
              <Input
                id={`${fieldId}-secret`} className="min-h-11" type="password" autoComplete="off" data-scanner-manual="true"
                placeholder="密钥（64 位）"
                value={manual.secret}
                onChange={e => setManual(m => ({ ...m, secret: e.target.value }))}
              />
              <Button
                type="button"
                size="lg" className="px-3 w-full"
                disabled={!manual.code.trim() || !manual.secret.trim() || binding}
                onClick={() => void bind(manual.code, manual.secret)}
              >
                {binding ? '绑定中…' : '确认绑定'}
              </Button>
            </div>
          )}
        </PdaCard>
      </div>

      <PdaBottomBar>
        {Capacitor.isNativePlatform() && (
          <Button
            type="button"
            variant="outline"
            size="pda"
            onClick={() => void handleCameraScan()}
            disabled={scanning || binding}
            className="w-full gap-2"
            aria-label="相机扫码"
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
            <span>{scanning ? '正在打开相机识别…' : '使用相机扫描绑定二维码'}</span>
          </Button>
        )}
        <PdaScanner onScan={handleScan} placeholder="扫描绑定二维码" manualEntryLabel="输入二维码内容" busy={binding} disabled={binding} />
      </PdaBottomBar>

      {unbindConfirmOpen && (
        <PdaDialog
          title="确认解除设备绑定"
          description="解除后这台 PDA 将无法执行任何作业，需要重新扫描管理员提供的设备绑定二维码。"
          onDismiss={() => setUnbindConfirmOpen(false)}
          footer={
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="pda" className="flex-1 px-3" onClick={() => setUnbindConfirmOpen(false)}>
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="pda"
                className="flex-1 px-3"
                disabled={binding}
                onClick={() => {
                  setUnbindConfirmOpen(false)
                  void handleUnbind()
                }}
              >
                确认解除
              </Button>
            </div>
          }
        >
          <p className="text-sm text-foreground">
            当前设备码：<span className="font-mono font-semibold">{credential?.deviceCode ?? '—'}</span>
          </p>
        </PdaDialog>
      )}
    </div>
  )
}
