/**
 * PDA 设备管理
 * 路由：/settings/pda-devices
 *
 * 每台 PDA 在这里登记后拿到「设备码 + 密钥」，现场用 PDA 扫二维码完成绑定。
 * 绑定之后，这台机器的每次作业都会带上设备身份：系统不只知道是谁在操作，
 * 还知道用的是哪台机器、这台机器属于哪个仓——绑了仓库的设备扫别仓的单据会被直接拒绝。
 *
 * 密钥只在「新增」和「重置密钥」之后显示这一次，关掉就再也拿不到（库里只存哈希）。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { QRCodeSVG } from 'qrcode.react'
import {
  listPdaDevicesApi,
  createPdaDeviceApi,
  updatePdaDeviceApi,
  setPdaDeviceStatusApi,
  resetPdaDeviceSecretApi,
  buildBindingPayload,
  type PdaDevice,
  type PdaDeviceWithSecret,
  type PdaDeviceStatus,
} from '@/api/pda-devices'
import { getWarehousesActiveApi } from '@/api/warehouses'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import DataTable from '@/components/shared/DataTable'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import ListSummary from '@/components/shared/ListSummary'
import PageHeader from '@/components/shared/PageHeader'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { EditModeBadge } from '@/components/shared/EditModeBadge'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { TableColumn } from '@/types'

const STATUS_LABEL: Record<PdaDeviceStatus, string> = {
  active: '启用中',
  disabled: '已停用',
  retired: '已报废',
}

const NO_WAREHOUSE = '__none__'
const EMPTY_FORM = { deviceName: '', warehouseId: NO_WAREHOUSE }
const UNRESTRICTED_DEVICE_LABEL = '不限仓（按账号权限作业）'
const DEVICE_SCOPE_HELP = '选择仓库后，设备仅限本仓作业。设备不限仓时，作业仍受登录账号的权限和仓库范围约束。'

export default function PdaDevicesPage() {
  const qc = useQueryClient(), inputId = useId()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.PDA_DEVICE_MANAGE)
  const managePermission = useRef(canManage)
  managePermission.current = canManage
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState(EMPTY_FORM)
  const [secretView, setSecretView] = useState<PdaDeviceWithSecret | null>(null)
  const [editing, setEditing] = useState<PdaDevice | null>(null)
  const [resetTarget, setResetTarget] = useState<PdaDevice | null>(null)

  useEffect(() => {
    if (canManage) return
    setCreateOpen(false)
    setForm(EMPTY_FORM)
    setSecretView(null)
    setEditing(null)
    setResetTarget(null)
  }, [canManage])

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['pda-devices', keyword],
    queryFn: () => listPdaDevicesApi({ page: 1, pageSize: 20, keyword }),
  })
  const warehouses = useQuery({
    queryKey: ['warehouse-options'],
    queryFn: () => getWarehousesActiveApi(),
    enabled: canManage,
  })

  const warehouseError = warehouses.isError && <div role="alert"><QueryErrorState
    title={warehouses.data ? '仓库选项刷新失败，当前显示上次读取的仓库' : '仓库选项加载失败'}
    error={warehouses.error} onRetry={() => void warehouses.refetch()} compact
  /></div>
  const refresh = () => qc.invalidateQueries({ queryKey: ['pda-devices'] })

  const createMut = useMutation({
    mutationFn: () => createPdaDeviceApi({
      deviceName: form.deviceName.trim(),
      warehouseId: form.warehouseId === NO_WAREHOUSE ? null : Number(form.warehouseId),
    }),
    onSuccess: (device) => {
      setCreateOpen(false)
      setForm(EMPTY_FORM)
      if (managePermission.current) setSecretView(device!)
      void refresh()
    },
  })

  const updateMut = useMutation({
    mutationFn: (payload: { id: number; deviceName: string; warehouseId: number | null }) =>
      updatePdaDeviceApi(payload.id, { deviceName: payload.deviceName, warehouseId: payload.warehouseId }),
    onSuccess: () => {
      toast.success('已保存')
      setEditing(null)
      void refresh()
    },
  })

  const statusMut = useMutation({
    mutationFn: (payload: { id: number; status: PdaDeviceStatus }) => setPdaDeviceStatusApi(payload.id, payload.status),
    onSuccess: () => { void refresh() },
  })

  const resetMut = useMutation({
    mutationFn: (id: number) => resetPdaDeviceSecretApi(id),
    onSuccess: (device) => {
      setResetTarget(null)
      if (managePermission.current) setSecretView(device!)
      void refresh()
    },
  })

  const columns: TableColumn<PdaDevice>[] = [
    { key: 'deviceName', title: '设备名称', width: 16, render: v => (v as string) || '—' },
    { key: 'deviceCode', title: '设备码', width: 16, render: v => <span className="font-mono text-xs">{v as string}</span> },
    { key: 'warehouseName', title: '所属仓库', width: 14, render: (v, row) => (v as string) || <span className="text-muted-foreground">{row.warehouseId == null ? UNRESTRICTED_DEVICE_LABEL : `仓库 #${row.warehouseId}`}</span> },
    {
      key: 'status', title: '状态', width: 10,
      render: (v) => {
        const status = v as PdaDeviceStatus
        return <SoftStatusLabel label={STATUS_LABEL[status]} tone={status === 'active' ? 'success' : 'draft'} />
      },
    },
    {
      key: 'activeSessions', title: '在线登录', width: 10,
      render: v => Number(v) > 0 ? <span className="tabular-nums text-success-ink">{v as number}</span> : <span className="tabular-nums text-muted-foreground">0</span>,
    },
    { key: 'lastSeenAt', title: '最后在线', width: 14, render: v => <span className="tabular-nums">{v ? formatDisplayDateTime(v as string) : '从未连接'}</span> },
  ]
  if (canManage) {
    columns.push({
      key: 'id', title: '操作', width: 20,
      render: (_, row) => {
        const items: TableActionItem[] = [
          { label: row.status === 'active' ? '停用' : '启用', disabled: statusMut.isPending, onClick: () => statusMut.mutate({ id: row.id, status: row.status === 'active' ? 'disabled' : 'active' }) },
          { label: '重置密钥', destructive: true, separatorBefore: true, afterMenuClose: true, onClick: () => setResetTarget(row) },
        ]
        return <TableActionsMenu primaryLabel="编辑" primaryVariant="outline" onPrimaryClick={() => setEditing(row)} items={items} />
      },
    })
  }

  return (
    <div className="desktop-record-page space-y-4">
      <PageHeader
        title="PDA 设备"
        description={canManage ? '登记设备并指定作业范围。停用设备或重置密钥会让设备立即退出登录。' : '查看设备、所属仓库及在线登录情况。'}
        actions={<>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {canManage && <Button onClick={() => setCreateOpen(true)}>登记新设备</Button>}
        </>}
      />
      <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
      <KeywordQueryDialog open={queryOpen} dialogId="pda-devices-query" title="查询 PDA 设备"
        label="设备名称或设备码" placeholder="搜索设备名称或设备码" initial={keyword}
        onClose={() => setQueryOpen(false)} onApply={setKeyword} />
      <section className="min-w-0" aria-label="PDA设备列表">
        {isError ? <div role="alert"><QueryErrorState title="设备列表加载失败" error={error} onRetry={() => void refetch()} /></div> : <DataTable
          columns={columns}
          data={data?.list ?? []}
          loading={isLoading}
          isFetching={isFetching}
          rowKey="id"
          fluid
          virtualized
          scrollLabel="PDA 设备表格"
          columnStorageKey="pda-devices:v1"
        />}
      </section>

      {!isError && !isLoading && data && (
        <ListSummary total={data?.pagination?.total ?? 0} unit="台" />
      )}

      {/* 登记新设备 */}
      <Dialog open={canManage && createOpen} onOpenChange={open => { if (!open && createMut.isPending) return; setCreateOpen(open) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description="登记后会生成设备码与密钥，密钥只显示一次，请立刻拿 PDA 扫码绑定。">
            <DialogTitle>登记新 PDA 设备</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-3">
            <div>
              <Label htmlFor={`${inputId}-create-deviceName`} className="mb-1 block">设备名称</Label>
              <Input
                id={`${inputId}-create-deviceName`}
                placeholder="例如：一号仓收货机"
                value={form.deviceName}
                onChange={e => setForm(f => ({ ...f, deviceName: e.target.value }))}
              />
            </div>
            <div>
              <Label htmlFor={`${inputId}-create-warehouseId`} className="mb-1 block">所属仓库</Label>
              <Select value={form.warehouseId} onValueChange={v => setForm(f => ({ ...f, warehouseId: v }))}>
                <SelectTrigger id={`${inputId}-create-warehouseId`} aria-describedby={`${inputId}-create-warehouse-help`}><SelectValue placeholder="选择仓库" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_WAREHOUSE}>{UNRESTRICTED_DEVICE_LABEL}</SelectItem>
                  {warehouses.data?.map(w => (
                    <SelectItem key={w.id} value={String(w.id)}>{w.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id={`${inputId}-create-warehouse-help`} className="mt-1 text-xs text-muted-foreground">
                {DEVICE_SCOPE_HELP} 不限仓的设备仅由不限仓账号登记。
              </p>
              {warehouseError}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={createMut.isPending} onClick={() => setCreateOpen(false)}>取消</Button>
            <Button
              disabled={!form.deviceName.trim() || createMut.isPending}
              onClick={() => createMut.mutate()}
            >
              {createMut.isPending ? '登记中…' : '登记并生成密钥'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 密钥与绑定二维码：仅此一次 */}
      <Dialog open={canManage && !!secretView} onOpenChange={open => { if (!open) setSecretView(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description="密钥仅显示一次，关闭后不可再查看；如遗失，需重置密钥后重新绑定。">
            <DialogTitle>用 PDA 扫这个码完成绑定</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            {secretView && (
              <div className="space-y-3">
                <div className="flex justify-center rounded-lg bg-card p-4">
                  <QRCodeSVG value={buildBindingPayload(secretView)} size={200} marginSize={4} />
                </div>
                <div className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">设备名称</span>
                    <span>{secretView.deviceName}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">设备码</span>
                    <span className="font-mono">{secretView.deviceCode}</span>
                  </div>
                  <div>
                    <div className="text-muted-foreground">密钥（扫码失败时可手动输入）</div>
                    <div className="mt-1 break-all rounded-lg bg-background p-2 font-mono text-xs">{secretView.deviceSecret}</div>
                  </div>
                </div>
                {typeof secretView.revokedSessions === 'number' && secretView.revokedSessions > 0 && (
                  <p role="status" className="text-xs text-destructive-ink">
                    已退出该设备原有的 {secretView.revokedSessions} 个登录，这台机器需要重新绑定才能继续作业。
                  </p>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button onClick={() => setSecretView(null)}>我已完成绑定</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 编辑 */}
      <Dialog open={canManage && !!editing} onOpenChange={open => { if (!open && !updateMut.isPending) setEditing(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description={<>{editing && (<>
                正在编辑：<span className="font-medium text-foreground">{editing.deviceName || editing.deviceCode}</span>{' '}
              </>)}改绑仓库会让这台设备退出登录，需要重新登录。</>}>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              编辑设备
              <EditModeBadge />
            </DialogTitle>
          </DialogHeader>
          {editing && (
            <div className="fc-form-dialog-body space-y-3">
              <div>
                <Label htmlFor={`${inputId}-edit-deviceName`} className="mb-1 block">设备名称</Label>
                <Input
                  id={`${inputId}-edit-deviceName`}
                  value={editing.deviceName ?? ''}
                  onChange={e => setEditing(d => d && ({ ...d, deviceName: e.target.value }))}
                />
              </div>
              <div>
                <Label htmlFor={`${inputId}-edit-warehouseId`} className="mb-1 block">所属仓库</Label>
                <Select
                  value={editing.warehouseId == null ? NO_WAREHOUSE : String(editing.warehouseId)}
                  onValueChange={v => setEditing(d => d && ({ ...d, warehouseId: v === NO_WAREHOUSE ? null : Number(v) }))}
                >
                  <SelectTrigger id={`${inputId}-edit-warehouseId`} aria-describedby={`${inputId}-edit-warehouse-help`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_WAREHOUSE}>{UNRESTRICTED_DEVICE_LABEL}</SelectItem>
                    {warehouses.data?.map(w => (
                      <SelectItem key={w.id} value={String(w.id)}>{w.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p id={`${inputId}-edit-warehouse-help`} className="mt-1 text-xs text-muted-foreground">{DEVICE_SCOPE_HELP}</p>
                {warehouseError}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={updateMut.isPending} onClick={() => setEditing(null)}>取消</Button>
            <Button
              disabled={!editing?.deviceName?.trim() || updateMut.isPending}
              onClick={() => editing && updateMut.mutate({
                id: editing.id,
                deviceName: editing.deviceName ?? '',
                warehouseId: editing.warehouseId,
              })}
            >
              {updateMut.isPending ? '保存中…' : '保存修改'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={canManage && !!resetTarget}
        title="重置设备密钥"
        description={`「${resetTarget?.deviceName ?? ''}」的旧密钥将立即作废，这台设备会退出登录、必须重新扫码绑定才能继续作业。确定要重置吗？`}
        confirmText="重置密钥"
        variant="destructive"
        loading={resetMut.isPending}
        onConfirm={() => { if (managePermission.current && resetTarget) resetMut.mutate(resetTarget.id) }}
        onCancel={() => { if (!resetMut.isPending) setResetTarget(null) }}
      />
    </div>
  )
}
