import { useState, useEffect, useId, useMemo, useRef } from 'react'
import { Check, Copy, Lock, Plus, Search, Trash2, X } from 'lucide-react'
import xiaomanLogo from '@/assets/brand/xiaoman-logo.svg'
import { toast } from '@/lib/toast'
import PageHeader from '@/components/shared/PageHeader'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { usePermission } from '@/hooks/usePermission'
import { useOperatorReadScope, type OperatorReadScope } from '@/hooks/useOperatorReadScope'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import {
  useRoles, useRolePermissions, useSaveRolePermissions, useDuplicateRole, useCreateRole, useDeleteRole,
  type Role,
} from '@/hooks/usePermissions'
import { PERMISSIONS, PERMISSION_GROUPS } from '@/lib/permission-codes'
import { useQuery } from '@tanstack/react-query'
import { payloadClient } from '@/api/client'
import { coverage, permissionHint } from '@/components/agent/capabilities'
import type { AgentCapabilitiesResponse } from '@/components/agent/types'
import { allowsWarehouseDuty, REVIEWER_ROLE } from '@/lib/warehouseDuties'
import { visibleRoles } from '@/lib/visibleRoles'

const permissionNames = new Map<string, string>(PERMISSION_GROUPS.flatMap(group => group.items.map(item => [item.code, item.label] as const)))

function changes(from: Set<string>, to: Set<string>) {
  const diff = (left: Set<string>, right: Set<string>) => Array.from(left)
    .filter(code => !right.has(code)).map(code => permissionNames.get(code) ?? code).join('、')
  const added = diff(to, from)
  const removed = diff(from, to)
  return [added && `新增 ${added}`, removed && `移除 ${removed}`].filter(Boolean).join('。') || '无可见变化'
}

/** 复制角色弹窗：输入新角色编码/名称/备注，成功后角色列表自动刷新 */
function DuplicateRoleDialog({ role, onClose }: { role: Role | null; onClose: () => void }) {
  const idPrefix = useId()
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [remark, setRemark] = useState('')
  const dup = useDuplicateRole()

  useEffect(() => {
    if (role) {
      setCode(`${role.code}_copy`)
      setName(`${role.name}（副本）`)
      setRemark('')
    }
  }, [role])

  const submit = () => {
    if (!role) return
    dup.mutate(
      { roleId: role.id, code: code.trim(), name: name.trim(), remark: remark.trim() || undefined },
      {
        onSuccess: () => {
          toast.success(`已复制为「${name.trim()}」`)
          onClose()
        },
        onError: (e: unknown) =>
          toast.error((e as Error).message || '复制失败'),
      },
    )
  }

  return (
    <Dialog open={!!role} onOpenChange={(open) => { if (!open && !dup.isPending) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-md">
        <DialogHeader description="复制会连同该角色的全部权限一起带入新角色，之后可在本页单独调整。">
          <DialogTitle>复制角色</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3 py-2">
          <div>
            <Label htmlFor={`${idPrefix}-source`}>源角色</Label>
            <Input id={`${idPrefix}-source`} value={role?.name ?? ''} disabled className="mt-1 bg-muted/50" />
          </div>
          <div>
            <Label htmlFor={`${idPrefix}-code`}>角色编码 *</Label>
            <Input id={`${idPrefix}-code`} className="mt-1" value={code} onChange={e => setCode(e.target.value)} placeholder="如 warehouse_manager_copy" maxLength={50} />
          </div>
          <div>
            <Label htmlFor={`${idPrefix}-name`}>角色名称 *</Label>
            <Input id={`${idPrefix}-name`} className="mt-1" value={name} onChange={e => setName(e.target.value)} placeholder="如 仓库管理员（副本）" maxLength={50} />
          </div>
          <div>
            <Label htmlFor={`${idPrefix}-remark`}>备注</Label>
            <Input id={`${idPrefix}-remark`} className="mt-1" value={remark} onChange={e => setRemark(e.target.value)} maxLength={255} />
          </div>

        </div>
        <DialogFooter>
          <Button variant="outline" disabled={dup.isPending} onClick={onClose}>取消</Button>
          <Button onClick={submit} disabled={dup.isPending || !code.trim() || !name.trim()}>
            {dup.isPending ? '复制中…' : '确认复制'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 新增角色弹窗：编码/名称/备注 */
function CreateRoleDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const idPrefix = useId()
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [remark, setRemark] = useState('')
  const createRole = useCreateRole()

  useEffect(() => { if (!open) { setCode(''); setName(''); setRemark('') } }, [open])

  const submit = () => {
    createRole.mutate(
      { code: code.trim(), name: name.trim(), remark: remark.trim() || undefined },
      { onSuccess: () => { onClose(); toast.success('角色已创建') }, onError: (e) => toast.error((e as Error).message) },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !createRole.isPending) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle>新增角色</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3 py-2">
          <div>
            <Label htmlFor={`${idPrefix}-code`}>角色编码 *</Label>
            <Input id={`${idPrefix}-code`} className="mt-1" value={code} onChange={e => setCode(e.target.value)} placeholder="如 warehouse_manager" maxLength={50} />
          </div>
          <div>
            <Label htmlFor={`${idPrefix}-name`}>角色名称 *</Label>
            <Input id={`${idPrefix}-name`} className="mt-1" value={name} onChange={e => setName(e.target.value)} placeholder="如 仓库管理员" maxLength={50} />
          </div>
          <div>
            <Label htmlFor={`${idPrefix}-remark`}>备注</Label>
            <Input id={`${idPrefix}-remark`} className="mt-1" value={remark} onChange={e => setRemark(e.target.value)} maxLength={255} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={createRole.isPending} onClick={onClose}>取消</Button>
          <Button onClick={submit} disabled={createRole.isPending || !code.trim() || !name.trim()}>
            {createRole.isPending ? '保存中…' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default function PermissionsPage() {
  const scope = useOperatorReadScope()
  const { can } = usePermission()
  return can(PERMISSIONS.ROLE_VIEW) ? <RoleEditor key={scope.key} scope={scope} /> : <EmptyState title="暂无角色查看权限" />
}

function RoleEditor({ scope }: { scope: OperatorReadScope }) {
  const { can, roleId } = usePermission()
  const isSuperAdmin = can(PERMISSIONS.ROLE_ASSIGN) && roleId === 1
  const [selectedRole, setSelectedRole] = useState<number>(2)
  const [dupTarget, setDupTarget] = useState<Role | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [delTarget, setDelTarget] = useState<Role | null>(null)
  const [draft, setPerms] = useState<Set<string>>(new Set())
  const [permSearch, setPermSearch] = useState('')
  /** 默认态=只读查看权限；点「编辑」才可勾选，保存成功后自动回到默认态 */
  const [editing, setEditing] = useState(false)
  const sending = useRef(false)

  const { data: roles, isLoading: rolesLoading, isError: rolesFailed, error: rolesError, refetch: refetchRoles } = useRoles()
  const roleList = visibleRoles(roles ?? [])
  const currentRole = roleList.find(r => r.id === selectedRole)
  const {
    data: rolePerms, reviewVersion, isLoading, isFetching, isPaused, isError, error, refetch,
  } = useRolePermissions(currentRole ? selectedRole : 0)
  const { mutate: deleteRole, isPending: deletePending = false } = useDeleteRole()

  /** 当前角色的权限基线：用于「是否改过」判断与「取消编辑」回滚 */
  const [editBaseline, setEditBaseline] = useState<Set<string>>(() => new Set())
  const [editVersion, setEditVersion] = useState<string>()
  const [saveError, setSaveError] = useState<{ message: string; submitted: string[] }>()
  const changedElsewhere = editing && Array.isArray(rolePerms) && (
    (!!editVersion && reviewVersion !== editVersion)
    || rolePerms.length !== editBaseline.size || rolePerms.some(code => !editBaseline.has(code))
  )
  const ready = !changedElsewhere && isSuperAdmin && !rolesFailed && !!currentRole && selectedRole !== 1 && currentRole.code !== 'admin'
    && !isLoading && !isError && !isPaused && Array.isArray(rolePerms) && !!reviewVersion
  const roleAtSave = useRef(selectedRole)
  roleAtSave.current = selectedRole
  const baseline = useMemo(() => selectedRole === 1
    ? new Set([...permissionNames.keys(), ...(rolePerms ?? [])])
    : new Set(rolePerms ?? []), [rolePerms, selectedRole])
  const matchesSubmission = !isError && saveError?.submitted.length === baseline.size && saveError.submitted.every(code => baseline.has(code))

  // 只读时直接取当前角色数据。切换时不将上一角色的勾选绘制到新角色。
  const perms = editing ? draft : baseline
  const permsRef = useRef(perms)
  permsRef.current = perms

  const save = useSaveRolePermissions()

  const assignable = (code: string) => selectedRole === 1 || allowsWarehouseDuty(currentRole?.code, code)
  const toggle = (code: string) => {
    if (!ready || !editing || !assignable(code)) return
    setPerms(p => { const n = new Set(p); if (n.has(code)) n.delete(code); else n.add(code); return n })
  }

  const toggleGroup = (codes: string[], selectAll: boolean) => {
    if (!ready || !editing) return
    setPerms(p => {
      const n = new Set(p)
      for (const code of codes) {
        if (!assignable(code)) continue
        if (selectAll) n.add(code)
        else n.delete(code)
      }
      return n
    })
  }

  const normalizedPermQuery = permSearch.trim().toLowerCase()
  const retainedPermissions = Array.from(perms).filter(code => !permissionNames.has(code) && code.toLowerCase().includes(normalizedPermQuery))
  const filteredGroups = useMemo(() => {
    if (!normalizedPermQuery) {
      if (editing) return PERMISSION_GROUPS
      return PERMISSION_GROUPS.filter(group => group.items.some(item => perms.has(item.code)))
    }
    return PERMISSION_GROUPS
      .map(group => {
        if (group.group.toLowerCase().includes(normalizedPermQuery)) return group
        const matchedItems = group.items.filter(
          item => item.label.toLowerCase().includes(normalizedPermQuery) || item.code.toLowerCase().includes(normalizedPermQuery),
        )
        return { ...group, items: matchedItems }
      })
      .filter(group => group.items.length > 0)
  }, [editing, normalizedPermQuery, perms])

  const isDirty = editing && (
    perms.size !== editBaseline.size || Array.from(perms).some(c => !editBaseline.has(c))
  )

  /** 进入编辑态：以基线为起点，避免残留上次未保存的勾选 */
  const startEdit = () => {
    if (!ready || isFetching) return
    setSaveError(undefined)
    setEditBaseline(baseline)
    setEditVersion(reviewVersion)
    setPerms(new Set(baseline))
    setEditing(true)
  }
  /** 取消编辑：丢弃改动回到默认（只读）态 */
  const cancelEdit = () => { if (!sending.current) setEditing(false) }

  /** 切换角色：编辑态有未保存改动时先确认，避免静默丢失 */
  function selectRole(id: number) {
    if (id === selectedRole || sending.current || save.isPending) return
    if (editing && isDirty) {
      useDirtyGuardStore.getState().showConfirm('切换角色将丢弃当前未保存的权限修改，确定切换吗？', () => {
        setEditing(false)
        setSelectedRole(id)
      })
      return
    }
    setEditing(false)
    setSelectedRole(id)
  }

  const handleSave = () => {
    if (!editing || !ready || isFetching || !reviewVersion || sending.current || save.isPending) return
    sending.current = true
    setSaveError(undefined)
    save.mutate({ roleId: selectedRole, permissions: Array.from(perms), reviewVersion }, {
      onError: (e, submitted) => {
        sending.current = false
        if (roleAtSave.current === selectedRole) {
          setSaveError({ message: e.message || '未收到保存结果，请重新核对权限', submitted: submitted.permissions })
        }
      },
      onSuccess: (latestRead, submitted) => {
        sending.current = false
        if (roleAtSave.current === submitted.roleId) {
          setEditBaseline(new Set(submitted.permissions))
          setEditVersion(latestRead?.reviewVersion)
          const latest = permsRef.current
          if (latest.size === submitted.permissions.length && submitted.permissions.every(code => latest.has(code))) setEditing(false)
        }
        toast.success('权限已更新，请通知用户重新登录以刷新菜单')
      },
    })
  }

  useEffect(() => {
    if (roleList.length > 0 && !roleList.some(r => r.id === selectedRole)) {
      setEditing(false)
      setSelectedRole(roleList[0].id)
    }
  }, [roleList, selectedRole])
  const permissions = [...perms].sort()
  const isSuper = currentRole?.code === 'admin'
  const preview = useQuery({
    queryKey: ['role-assistant-preview', scope.key, selectedRole, reviewVersion, isSuper, permissions],
    enabled: ready,
    queryFn: ({ signal }) => payloadClient.post<AgentCapabilitiesResponse>('/roles/assistant-preview', { permissions, isSuper }, { ...scope.config, signal }),
    staleTime: 30_000,
    retry: false,
  })
  const xiaomanPreview = {
    entryEnabled: isSuper || perms.has(PERMISSIONS.ASSISTANT_USE),
    items: (preview.data?.items || []).map(item => ({
      id: item.name, label: item.label + (coverage(item).startsWith('部分') ? ' · ' + coverage(item) : ''),
      enabled: item.allowed, description: permissionHint(item),
    })),
  }
  const enabledXiaomanCount = xiaomanPreview.items.filter(item => item.enabled).length

  return (
    <div className="space-y-6">
      <PageHeader
        title="权限管理"
        description="权限保存后，系统会在下次请求时核对。请通知相关用户重新登录以刷新菜单。"
        status={editing ? <><EditModeBadge /><UnsavedBadge show={isDirty} /><span className="text-sm text-muted-foreground">{roleList.find(r => r.id === selectedRole)?.name ?? ''}</span></> : undefined}
        actions={isSuperAdmin ? (
          editing ? (
            <>
              <Button variant="outline" onClick={cancelEdit} disabled={save.isPending}>取消编辑</Button>
              <Button onClick={handleSave} disabled={!ready || isFetching || save.isPending}>{save.isPending ? '保存中…' : '保存修改'}</Button>
            </>
          ) : (
            <Button variant="outline" onClick={startEdit} disabled={!ready || isFetching}>编辑</Button>
          )
        ) : null}
      />

      {changedElsewhere ? (
        <div role="alert" className="space-y-1 break-words rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-ink">
          <p className="font-medium">{matchesSubmission
            ? '最新权限与本次提交一致，无需重复保存。可取消编辑查看最新权限。'
            : '角色权限已更新。请先核对差异，取消编辑后按最新权限重新勾选。'}</p>
          <p>最新权限与原授权相比，{changes(editBaseline, baseline)}。</p>
          <p>我的草稿与原授权相比，{changes(editBaseline, perms)}。</p>
        </div>
      ) : editing && saveError ? (
        <p role="alert" className="text-sm text-destructive">{saveError.message}</p>
      ) : isSuperAdmin && Array.isArray(rolePerms) && !reviewVersion && !isError ? (
        <p role="status" className="text-sm text-muted-foreground">缺少原权限版本，仅可查看。请更新系统后重新打开。</p>
      ) : null}
      <div className="grid items-start gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
        {/* 左栏：角色列表（选中高亮，hover 显示复制/删除） */}
        <aside className="w-full shrink-0 rounded-lg border bg-card p-3 lg:sticky lg:top-4">
          <div className="mb-2 flex items-center justify-between px-2">
            <h2 className="text-sm font-semibold text-muted-foreground">角色</h2>
            {isSuperAdmin && (
              <button type="button" title="新增角色" aria-label="新增角色" onClick={() => setCreateOpen(true)}
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
          {rolesFailed ? (
            <QueryErrorState compact title="角色列表加载失败" error={rolesError} onRetry={() => void refetchRoles?.()} />
          ) : (
            <div className="space-y-1">
              {roleList.map(r => {
                const active = selectedRole === r.id
                const canDelete = isSuperAdmin && r.is_system !== 1
                return (
                  <div
                    key={r.id}
                    className={`group flex items-center rounded-md transition-colors ${active ? 'bg-accent' : 'hover:bg-accent/50'}`}
                  >
                    <button
                      type="button"
                      disabled={save.isPending}
                      onClick={() => selectRole(r.id)}
                      aria-pressed={active}
                      className="min-w-0 flex-1 rounded-md whitespace-normal [overflow-wrap:anywhere] px-3 py-2 text-left text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className={active ? 'text-foreground' : 'text-muted-foreground'}>{r.name}</span>
                    </button>
                    {isSuperAdmin && r.code !== REVIEWER_ROLE && (
                      <button
                        type="button"
                        title={`复制「${r.name}」`}
                        aria-label={`复制「${r.name}」`}
                        onClick={() => setDupTarget(r)}
                        className="mr-1 shrink-0 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                    {canDelete && (
                      <button
                        type="button"
                        title={`删除「${r.name}」`}
                        aria-label={`删除「${r.name}」`}
                        onClick={() => setDelTarget(r)}
                        className="mr-1.5 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-muted hover:text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </aside>

        {/* 右栏：权限配置 */}
        <section className="min-w-0 flex-1 space-y-4">
          {rolesFailed ? null : rolesLoading || (!currentRole && roleList.length > 0) ? (
            <p role="status" className="text-sm text-muted-foreground">正在加载角色…</p>
          ) : !currentRole ? (
            <EmptyState title="没有可查看的角色" />
          ) : isError ? (
            <QueryErrorState error={error} onRetry={refetch} />
          ) : isLoading ? (
            <div className="space-y-3 py-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-24 motion-safe:animate-pulse rounded-lg bg-muted/40" />
              ))}
            </div>
          ) : (
            <div className="space-y-4">
              {currentRole && currentRole.id !== 1 && (
                <p className="text-xs text-muted-foreground">
                  {currentRole.code === REVIEWER_ROLE
                    ? '复核员负责复核与装箱，不可拣货或管理拣货批次。'
                    : '复核与装箱仅限复核员和系统管理员。请在用户管理中分配复核员岗位。'}
                </p>
              )}
              {/* 权限快速搜索 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="relative w-full sm:w-72">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                  <Input
                    value={permSearch}
                    onChange={e => setPermSearch(e.target.value)}
                    placeholder="搜索操作、权限码或分组…"
                    aria-label="搜索操作、权限码或分组"
                    className="h-9 pl-8 pr-8"
                  />
                  {permSearch && (
                    <button
                      type="button"
                      onClick={() => setPermSearch('')}
                      aria-label="清空权限搜索"
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {selectedRole === 1 ? '系统管理员拥有全部权限' : `已授予 ${perms.size} 项权限`}
                </span>
              </div>

              {/* 小满能力实时联动预览：修改上方/下方任意权限时即时同步，无第二套权限表 */}
              {ready && <details className="group rounded-lg border border-primary/25 bg-primary/[0.03] px-4 py-2.5" data-testid="xiaoman-permission-preview">
                <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <img src={xiaomanLogo} alt="" aria-hidden="true" className="h-5 w-5 shrink-0 object-contain" />
                    <h3 className="text-sm font-semibold text-foreground">小满能力联动预览</h3>
                    <SoftStatusLabel
                      tone={xiaomanPreview.entryEnabled ? 'success' : 'draft'}
                      label={preview.isError ? '预览加载失败' : !preview.data ? '正在核对动作权限' : xiaomanPreview.entryEnabled ? `已开通 ${enabledXiaomanCount}/${xiaomanPreview.items.length} 项能力` : '未开通「使用小满」总开关'}
                    />
                  </div>
                  <span className="text-xs text-primary group-open:hidden">查看详情</span>
                  <span className="hidden text-xs text-primary group-open:inline">收起</span>
                </summary>
                <p className="my-2 text-xs text-foreground/80">
                    小满按本页权限与账号仓库范围生效。{preview.data && (preview.data.purchasePrice ? '进价仅限明确询问指定商品或主动查看采购卡。' : '当前无进价查看权。')}
                    {preview.isError && <button type="button" onClick={() => void preview.refetch()}>重新核对</button>}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {xiaomanPreview.items.map(item => (
                    <span
                      key={item.id}
                      title={item.description}
                      className={`inline-flex items-center gap-1 rounded-label border px-2.5 py-1 text-xs transition-colors ${
                        item.enabled
                          ? 'border-success/30 bg-success/10 font-medium text-success-ink'
                          : 'border-border/70 bg-background/60 text-muted-foreground'
                      }`}
                    >
                      {item.enabled ? <Check className="h-3 w-3 shrink-0" aria-hidden="true" /> : <Lock className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />}
                      {item.label}
                    </span>
                  ))}
                </div>
              </details>}

              {retainedPermissions.length > 0 && (
                <div className="rounded-lg border border-border bg-card p-4 text-sm">
                  <h3 className="font-medium">保留权限码（只读）</h3>
                  <p className="mt-1 text-xs text-muted-foreground">以下记录不在可分配列表中，保存时原样保留。</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {retainedPermissions.map(code => <code key={code} className="break-all rounded-md bg-muted px-2 py-1 text-xs">{code}</code>)}
                  </div>
                </div>
              )}
              {filteredGroups.length === 0 && !retainedPermissions.length ? (
                <div className="rounded-lg border border-dashed border-border bg-card">
                  <EmptyState
                    compact
                    variant="no-result"
                    title={normalizedPermQuery ? `未找到包含「${permSearch.trim()}」的权限项` : '尚未授予权限'}
                    description={normalizedPermQuery ? '可更换关键词或清空搜索后查看已授予的权限。' : '可搜索操作名称查看可用权限。'}
                  />
                </div>
              ) : filteredGroups.map(group => {
                const ungranted = normalizedPermQuery && !editing ? group.items.filter(p => !perms.has(p.code)) : []
                const editableItems = group.items.filter(p => assignable(p.code))
                const grantedCount = editableItems.filter(p => perms.has(p.code)).length
                const allSelected = editableItems.length > 0 && grantedCount === editableItems.length
                return (
                  <div key={group.group} className="rounded-lg border border-border bg-card p-4">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-medium text-foreground">{group.group}</h3>
                        <span className="rounded-label bg-muted px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums">
                          {normalizedPermQuery && '匹配项 '}{grantedCount}/{normalizedPermQuery && !editing ? group.items.length : editableItems.length}
                        </span>
                      </div>
                      {editing && isSuperAdmin && (
                        <button
                          type="button"
                          disabled={!ready || editableItems.length === 0}
                          onClick={() => toggleGroup(editableItems.map(p => p.code), !allSelected)}
                          className="rounded px-2 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        >
                          {allSelected ? '清空' : '全选'}{normalizedPermQuery ? '匹配项' : '本组'}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {editing && isSuperAdmin ? group.items.map(p => {
                        const active = perms.has(p.code)
                        return (
                          <button
                            key={p.code}
                            type="button"
                            onClick={() => toggle(p.code)}
                            disabled={!ready || !assignable(p.code)}
                            title={!assignable(p.code) ? '复核、装箱和拣货必须分岗' : undefined}
                            aria-pressed={active}
                            className={`inline-flex min-h-9 items-center rounded-md border px-3 py-1.5 disabled:cursor-not-allowed disabled:opacity-50 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? 'border-primary bg-accent font-medium text-accent-foreground' : 'border-border text-muted-foreground hover:border-primary/40 hover:text-foreground'} ${!isSuperAdmin ? 'cursor-default' : 'cursor-pointer'}`}
                          >
                            {p.label}
                          </button>
                        )
                      }) : (
                        // 默认态：只读展示已授予项，与编辑态（全部可点选）明显不同
                        grantedCount > 0
                          ? group.items.filter(p => perms.has(p.code)).map(p => (
                            <span key={p.code} className="inline-flex min-h-8 items-center rounded-md border border-primary/30 bg-accent px-2.5 py-1 text-sm font-medium text-accent-foreground">
                              {p.label}
                            </span>
                          ))
                          : !normalizedPermQuery && <span className="text-sm text-muted-foreground">未授予</span>
                      )}
                      {ungranted.map(p => (
                        <span key={p.code} className="inline-flex min-h-8 items-center rounded-md border border-dashed border-border px-2.5 py-1 text-sm text-muted-foreground">
                          {p.label}（{assignable(p.code) ? '未授予' : '岗位互斥'}）
                        </span>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

        </section>
      </div>

      <CreateRoleDialog open={createOpen} onClose={() => setCreateOpen(false)} />
      <DuplicateRoleDialog role={dupTarget} onClose={() => setDupTarget(null)} />

      <ConfirmDialog
        open={!!delTarget}
        title="确认删除"
        description={`确定删除角色「${delTarget?.name}」吗？有用户使用的角色无法删除。`}
        variant="destructive"
        confirmText="删除"
        loading={deletePending}
        onConfirm={() => deleteRole(delTarget!.id, {
          onSuccess: () => { setDelTarget(null); toast.success('角色已删除') },
          onError: (e: unknown) => toast.error((e as Error).message),
        })}
        onCancel={() => { if (!deletePending) setDelTarget(null) }}
      />
    </div>
  )
}
