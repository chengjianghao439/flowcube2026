import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  LogOut,
  KeyRound,
  UserCircle2,
  Building2,
  Warehouse,
  ShieldCheck,
  ChevronDown,
  Loader2,
  Sun,
  Moon,
  Monitor,
  Camera,
  Trash2,
  Pencil,
  SlidersHorizontal,
  Phone,
  Mail,
  Briefcase,
  Calendar,
  Package,
  RefreshCw,
  Download,
} from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { useThemeStore, type ThemePreference } from '@/store/themeStore'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { LimitedTextarea } from '@/components/shared/LimitedTextarea'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { UserAvatar } from '@/components/shared/UserAvatar'
import { clearUserAvatarCache } from '@/lib/userAvatarCache'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { payloadClient as client } from '@/api/client'
import { getAppUpdateLatestApi } from '@/api/appUpdate'
import {
  getMyInfoApi,
  getMyWarehouseScopeApi,
  updateMyProfileApi,
  uploadMyAvatarApi,
  removeMyAvatarApi,
} from '@/api/users'
import { CURRENT_ERP_WEB_VERSION } from '@/constants/appVersion'
import { isRemoteNewer, normalizeVersion } from '@/lib/appVersionCompare'
import { toast } from '@/lib/toast'
import { performSessionLogout } from '@/lib/authSession'
import { confirmDirtyLeave } from '@/lib/unsavedChanges'
import { getElectronBridge, openDesktopUpdateCenter } from '@/lib/platform'
import { visibleAccountIdentity } from '@/lib/visibleAccountIdentity'
import { formatDisplayDate } from '@/lib/dateTime'

const THEME_OPTIONS: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '系统', icon: Monitor },
]

const AVATAR_MAX_BYTES = 2 * 1024 * 1024
const AVATAR_ACCEPT = ['image/png', 'image/jpeg', 'image/webp']

interface ProfileDraft {
  realName: string
  phone: string
  email: string
  jobTitle: string
  bio: string
}

const EMPTY_DRAFT: ProfileDraft = {
  realName: '',
  phone: '',
  email: '',
  jobTitle: '',
  bio: '',
}

type DiscardAction = 'exit-edit' | 'close-dialog' | 'open-password'

export default function UserMenu() {
  const { user, updateUser } = useAuthStore()
  const addTab = useWorkspaceStore(s => s.addTab)
  const themePreference = useThemeStore(s => s.preference)
  const setThemePreference = useThemeStore(s => s.setPreference)
  const location = useLocation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const fieldId = useId()
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const avatarInputRef = useRef<HTMLInputElement>(null)

  const [menuOpen, setMenuOpen] = useState(false)
  const [pwdOpen, setPwdOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [versionOpen, setVersionOpen] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [logoutOpen, setLogoutOpen] = useState(false)
  const [removeAvatarOpen, setRemoveAvatarOpen] = useState(false)
  const [discardAction, setDiscardAction] = useState<DiscardAction | null>(null)
  const [profileEditing, setProfileEditing] = useState(false)
  const [draft, setDraft] = useState<ProfileDraft>(EMPTY_DRAFT)

  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')

  useEffect(() => setMenuOpen(false), [location])

  const changePwd = useMutation({
    mutationFn: async () => {
      const { sessionGeneration } = useAuthStore.getState()
      await client.put('/auth/change-password', { oldPassword: oldPwd, newPassword: newPwd })
      return sessionGeneration
    },
    onSuccess: sessionGeneration => {
      if (useAuthStore.getState().sessionGeneration !== sessionGeneration) return
      setPwdOpen(false); setOldPwd(''); setNewPwd(''); setConfirmPwd('')
      toast.success('密码修改成功，即将退出登录')
      setTimeout(() => {
        if (useAuthStore.getState().sessionGeneration === sessionGeneration) performSessionLogout()
      }, 1000)
    },
  })

  // 自助资料只查登录者本人，不需要用户管理查看权限。
  const myId = user?.id ?? 0
  const {
    data: myInfo,
    isLoading: myInfoLoading,
    isError: myInfoError,
    error: myInfoErrObj,
    refetch: refetchMyInfo,
  } = useQuery({
    queryKey: ['my-info', myId],
    queryFn: getMyInfoApi,
    enabled: infoOpen && myId > 0,
  })
  const {
    data: myWarehouses,
    isLoading: whLoading,
    isError: whError,
    error: whErrObj,
    refetch: refetchMyWarehouses,
  } = useQuery({
    queryKey: ['my-warehouses', myId],
    queryFn: getMyWarehouseScopeApi,
    enabled: infoOpen && myId > 0,
  })
  const desktop = getElectronBridge()
  const { data: desktopRuntime } = useQuery({
    queryKey: ['desktop-runtime-info'],
    queryFn: async () => {
      if (!desktop?.isPackaged || !desktop.getAppVersion) return { packaged: false as const, version: null as string | null }
      const packaged = await desktop.isPackaged()
      if (!packaged) return { packaged: false as const, version: null as string | null }
      const version = await desktop.getAppVersion()
      return { packaged: true as const, version }
    },
    enabled: versionOpen,
    staleTime: Infinity,
  })
  const {
    data: latestUpdate,
    isLoading: updateLoading,
    isError: updateError,
    refetch: refetchLatestUpdate,
  } = useQuery({
    queryKey: ['app-update-latest'],
    queryFn: async () => {
      const res = await getAppUpdateLatestApi()
      return res?.version ? res : null
    },
    enabled: versionOpen,
    staleTime: 1000 * 60 * 5,
    retry: 1,
  })
  const currentVersion = desktopRuntime?.packaged && desktopRuntime.version
    ? desktopRuntime.version
    : CURRENT_ERP_WEB_VERSION
  const latestVersion = latestUpdate?.version ?? null
  const hasNewerVersion = latestVersion != null && isRemoteNewer(currentVersion, latestVersion)
  const canOpenDesktopUpdater = Boolean(desktopRuntime?.packaged && desktop?.triggerUpdateCheck)

  async function handleCheckVersionUpdate() {
    if (desktop?.triggerUpdateCheck) {
      openDesktopUpdateCenter()
      return
    }
    setCheckingUpdate(true)
    try {
      const res = await refetchLatestUpdate({ throwOnError: true })
      const fresh = res.data?.version
      if (fresh && isRemoteNewer(currentVersion, fresh)) {
        toast.success(`发现新版本 v${normalizeVersion(fresh)}`)
      } else if (fresh) {
        toast.success(`已是最新版本 v${normalizeVersion(currentVersion)}`)
      } else {
        toast.warning('暂无法获取最新版本，请稍后重试')
      }
    } catch {
      toast.error('检查更新失败，请检查网络连接')
    } finally {
      setCheckingUpdate(false)
    }
  }

  const profileBaseline = useMemo<ProfileDraft>(() => ({
    realName: myInfo?.realName ?? user?.realName ?? '',
    phone: myInfo?.phone ?? '',
    email: myInfo?.email ?? '',
    jobTitle: myInfo?.jobTitle ?? '',
    bio: myInfo?.bio ?? '',
  }), [myInfo, user?.realName])

  const profileDirty = useMemo(() => {
    if (!profileEditing) return false
    return (
      draft.realName !== profileBaseline.realName
      || draft.phone !== profileBaseline.phone
      || draft.email !== profileBaseline.email
      || draft.jobTitle !== profileBaseline.jobTitle
      || draft.bio !== profileBaseline.bio
    )
  }, [profileEditing, draft, profileBaseline])

  // 打开弹窗并拿到最新资料后同步本地状态与头像元信息
  useEffect(() => {
    if (!myInfo) return
    if (!profileEditing) {
      setDraft({
        realName: myInfo.realName || '',
        phone: myInfo.phone || '',
        email: myInfo.email || '',
        jobTitle: myInfo.jobTitle || '',
        bio: myInfo.bio || '',
      })
    }
    if (
      user && (
        user.hasAvatar !== myInfo.hasAvatar
        || (user.avatarUpdatedAt ?? null) !== (myInfo.avatarUpdatedAt ?? null)
        || user.realName !== myInfo.realName
      )
    ) {
      updateUser({
        realName: myInfo.realName,
        hasAvatar: myInfo.hasAvatar,
        avatarUpdatedAt: myInfo.avatarUpdatedAt,
      })
    }
  }, [myInfo, profileEditing, updateUser, user])

  const saveProfile = useMutation({
    mutationFn: (payload: ProfileDraft) => updateMyProfileApi(payload),
    onSuccess: (updated) => {
      updateUser({
        realName: updated.realName,
        hasAvatar: updated.hasAvatar,
        avatarUpdatedAt: updated.avatarUpdatedAt,
      })
      qc.setQueryData(['my-info', myId], updated)
      void qc.invalidateQueries({ queryKey: ['user-options'] })
      void qc.invalidateQueries({ queryKey: ['users'] })
      setProfileEditing(false)
      toast.success('个人资料已保存')
    },
    onError: (err: Error) => {
      toast.error(err.message || '保存个人资料失败')
    },
  })

  const uploadAvatar = useMutation({
    mutationFn: (file: File) => uploadMyAvatarApi(file),
    onSuccess: (res) => {
      clearUserAvatarCache()
      updateUser({ hasAvatar: res.hasAvatar, avatarUpdatedAt: res.avatarUpdatedAt })
      void qc.invalidateQueries({ queryKey: ['my-info', myId] })
      toast.success('头像已更新')
    },
    onError: (err: Error) => {
      toast.error(err.message || '头像上传失败')
    },
  })

  const removeAvatar = useMutation({
    mutationFn: () => removeMyAvatarApi(),
    onSuccess: () => {
      setRemoveAvatarOpen(false)
      clearUserAvatarCache()
      updateUser({ hasAvatar: false, avatarUpdatedAt: null })
      void qc.invalidateQueries({ queryKey: ['my-info', myId] })
      toast.success('已恢复默认头像')
    },
    onError: (err: Error) => {
      toast.error(err.message || '移除头像失败')
    },
  })

  const profileBusy = saveProfile.isPending || uploadAvatar.isPending || removeAvatar.isPending

  const applyDiscardAction = (action: DiscardAction) => {
    setDiscardAction(null)
    setDraft(profileBaseline)
    setProfileEditing(false)
    if (action === 'close-dialog') {
      setInfoOpen(false)
    } else if (action === 'open-password') {
      setInfoOpen(false)
      setPwdOpen(true)
    }
  }

  const requestDiscardOrRun = (action: DiscardAction) => {
    if (profileDirty) {
      setDiscardAction(action)
      return
    }
    applyDiscardAction(action)
  }

  const handleProfileDialogChange = (next: boolean) => {
    if (!next) {
      if (profileBusy) return
      requestDiscardOrRun('close-dialog')
      return
    }
    setInfoOpen(true)
  }

  const startProfileEdit = () => {
    setDraft(profileBaseline)
    setProfileEditing(true)
  }

  const handleProfileSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!draft.realName.trim()) {
      toast.warning('姓名不能为空')
      return
    }
    if (draft.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email.trim())) {
      toast.warning('电子邮箱格式不正确')
      return
    }
    saveProfile.mutate({
      realName: draft.realName.trim(),
      phone: draft.phone.trim(),
      email: draft.email.trim(),
      jobTitle: draft.jobTitle.trim(),
      bio: draft.bio.trim(),
    })
  }

  const handleAvatarFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (!AVATAR_ACCEPT.includes(file.type)) {
      toast.error('头像仅支持 PNG / JPEG / WebP 格式')
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      toast.error('头像文件不能超过 2MB')
      return
    }
    uploadAvatar.mutate(file)
  }

  const handlePwdSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (newPwd !== confirmPwd) { toast.warning('两次输入的新密码不一致'); return }
    const { dirtyTabs } = useDirtyGuardStore.getState()
    const { sessionGeneration } = useAuthStore.getState()
    confirmDirtyLeave({
      isDirty: Object.keys(dirtyTabs).length > 0,
      message: '工作区有未保存的修改。修改密码成功后将退出登录，确定放弃这些修改并继续吗？',
      willNavigate: false,
      proceed: () => {
        // 原生确认可能延后返回，不能替新会话或新增的草稿确认。
        if (useAuthStore.getState().sessionGeneration !== sessionGeneration
          || useDirtyGuardStore.getState().dirtyTabs !== dirtyTabs) return
        changePwd.mutate()
      },
    })
  }

  const handleOpenSettings = () => {
    const reg = buildWorkspaceTabRegistrationFromPath('/settings')
    if (addTab({ ...reg, title: '系统设置' })) {
      navigate('/settings')
    }
  }

  function handleLogoutSelect() {
    setLogoutOpen(true)
  }

  function restoreMenuFocus(event: Event) {
    event.preventDefault()
    menuTrigger.current?.focus()
  }

  const identity = visibleAccountIdentity(user ?? {})
  const profileIdentity = visibleAccountIdentity(myInfo ?? user ?? {})
  const isDevMasked = identity.account === '—' && Boolean(user?.username)
  const isUnrestricted = myWarehouses?.length === 0 // 空 = 不限仓
  const hasAvatar = Boolean(myInfo ? myInfo.hasAvatar : user?.hasAvatar)
  const avatarVersion = myInfo ? myInfo.avatarUpdatedAt : (user?.avatarUpdatedAt ?? null)
  const previewJobTitle = profileEditing ? draft.jobTitle.trim() : (myInfo?.jobTitle || '')

  return (
    <div className="relative">
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
        <DropdownMenuTrigger ref={menuTrigger} aria-label={`用户菜单，${identity.name}`} className="flex items-center gap-2 rounded-lg px-2 py-1 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <UserAvatar size="sm" rounded="lg" />
          <span className="hidden text-left sm:block">
            <span className="desktop-user-name block text-xs font-medium leading-tight">{identity.name}</span>
            <span className="desktop-user-role block text-xs text-muted-foreground">{identity.role}</span>
          </span>
          <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-2rem)] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
          onCloseAutoFocus={event => { if (infoOpen || pwdOpen || versionOpen || logoutOpen) event.preventDefault() }}>
          <div className="flex items-center gap-3 border-b bg-muted/30 px-4 py-3">
            <UserAvatar size="md" rounded="xl" />
            <div className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
              <p className="text-sm font-medium">{identity.name}</p>
              <p className="text-xs text-muted-foreground">{identity.account === '—' ? '—' : `@${identity.account}`}</p>
              <p className="text-xs text-muted-foreground">{identity.role}</p>
            </div>
          </div>
          <div className="p-1">
            <DropdownMenuItem onSelect={() => setInfoOpen(true)} className="px-3 py-2">
              <UserCircle2 aria-hidden="true" className="text-muted-foreground" /> 我的信息
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setPwdOpen(true)} className="px-3 py-2">
              <KeyRound aria-hidden="true" className="text-muted-foreground" /> 修改密码
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={handleOpenSettings} className="px-3 py-2">
              <SlidersHorizontal aria-hidden="true" className="text-muted-foreground" /> 系统设置
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setVersionOpen(true)} className="px-3 py-2">
              <Package aria-hidden="true" className="text-muted-foreground" /> 版本与更新
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <div className="px-2 py-1.5" role="group" aria-label="外观主题">
              <div className="mb-1.5 px-1 text-xs font-medium text-muted-foreground">外观主题</div>
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-0.5">
                {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
                  const active = themePreference === value
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setThemePreference(value)}
                      className={`inline-flex h-7 items-center justify-center gap-1 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? 'bg-card text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Icon aria-hidden="true" className="size-3.5" />
                      <span>{label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={handleLogoutSelect} className="px-3 py-2 text-destructive-ink focus:bg-destructive/10 focus:text-destructive-ink">
              <LogOut aria-hidden="true" /> 退出登录
            </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* 个人资料工作区弹窗 */}
      <Dialog open={infoOpen} onOpenChange={handleProfileDialogChange}>
        <DialogContent className="fc-form-dialog max-w-2xl" onCloseAutoFocus={restoreMenuFocus}>
          <DialogHeader>
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <DialogTitle>个人资料</DialogTitle>
              {profileEditing && <EditModeBadge />}
              <UnsavedBadge show={profileEditing && profileDirty} />
            </div>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            {myInfoError && (
              <QueryErrorState
                error={myInfoErrObj}
                onRetry={() => void refetchMyInfo()}
                title="个人资料加载失败"
                description="无法读取您的账号详情，请点击重试。"
                compact
              />
            )}

            {/* 顶部头像与身份概览 */}
            <div className="flex flex-col gap-4 rounded-xl border border-border bg-muted/25 p-4 sm:flex-row sm:items-center">
              {!isDevMasked ? (
                <button
                  type="button"
                  disabled={profileBusy}
                  aria-label={hasAvatar ? '更换头像' : '上传头像'}
                  onClick={() => avatarInputRef.current?.click()}
                  className="group relative shrink-0 self-start rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed sm:self-center"
                >
                  <UserAvatar
                    size="xl"
                    rounded="full"
                    nameOverride={profileEditing ? draft.realName : profileIdentity.name}
                    hasAvatarOverride={hasAvatar}
                    avatarUpdatedAtOverride={avatarVersion}
                    className="ring-2 ring-border"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 flex items-center justify-center rounded-full bg-foreground/45 text-background opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none"
                  >
                    <Camera className="size-5" />
                  </span>
                </button>
              ) : (
                <UserAvatar
                  size="xl"
                  rounded="full"
                  nameOverride={profileIdentity.name}
                  hasAvatarOverride={hasAvatar}
                  avatarUpdatedAtOverride={avatarVersion}
                  className="ring-2 ring-border"
                />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-base font-semibold text-foreground break-words">
                    {profileEditing ? (draft.realName.trim() || profileIdentity.name) : profileIdentity.name}
                  </p>
                  <SoftStatusLabel tone="active" label={profileIdentity.role} />
                  {myInfo?.departmentName && (
                    <Badge variant="outline" className="bg-card font-normal text-muted-foreground">
                      {myInfo.departmentName}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {profileIdentity.account === '—' ? '—' : `@${profileIdentity.account}`}
                  {previewJobTitle ? ` · ${previewJobTitle}` : ''}
                </p>
                {!isDevMasked && (
                  <div className="flex flex-wrap items-center gap-2 pt-1.5">
                    <input
                      ref={avatarInputRef}
                      type="file"
                      accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                      className="hidden"
                      onChange={handleAvatarFile}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      loading={uploadAvatar.isPending}
                      disabled={profileBusy}
                      onClick={() => avatarInputRef.current?.click()}
                    >
                      {!uploadAvatar.isPending && <Camera aria-hidden="true" className="size-3.5" />}
                      {uploadAvatar.isPending ? '上传中…' : (hasAvatar ? '更换头像' : '上传头像')}
                    </Button>
                    {hasAvatar && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        loading={removeAvatar.isPending}
                        disabled={profileBusy}
                        onClick={() => setRemoveAvatarOpen(true)}
                        className="text-muted-foreground hover:text-destructive-ink"
                      >
                        {!removeAvatar.isPending && <Trash2 aria-hidden="true" className="size-3.5" />}
                        {removeAvatar.isPending ? '移除中…' : '移除头像'}
                      </Button>
                    )}
                    <span className="text-xs text-muted-foreground">支持 PNG / JPEG / WebP，≤2MB</span>
                  </div>
                )}
              </div>
            </div>

            {/* 可编辑个人资料卡片 */}
            <div className="rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between border-b border-border bg-muted/30 px-4 py-2.5">
                <span className="text-xs font-semibold text-muted-foreground">基本资料</span>
                {!profileEditing && !isDevMasked && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={myInfoLoading || profileBusy}
                    onClick={startProfileEdit}
                  >
                    <Pencil aria-hidden="true" className="size-3.5" />编辑资料
                  </Button>
                )}
              </div>

              {profileEditing ? (
                <form id={`${fieldId}-profile-form`} onSubmit={handleProfileSubmit} className="space-y-4 p-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-realName`}>真实姓名 *</Label>
                      <Input
                        id={`${fieldId}-realName`}
                        value={draft.realName}
                        onChange={e => setDraft(p => ({ ...p, realName: e.target.value }))}
                        maxLength={50}
                        required
                        placeholder="请输入真实姓名"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-jobTitle`}>岗位 / 职务</Label>
                      <Input
                        id={`${fieldId}-jobTitle`}
                        value={draft.jobTitle}
                        onChange={e => setDraft(p => ({ ...p, jobTitle: e.target.value }))}
                        maxLength={60}
                        placeholder="如：销售主管、仓库管理员"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-phone`}>联系电话</Label>
                      <Input
                        id={`${fieldId}-phone`}
                        type="tel"
                        value={draft.phone}
                        onChange={e => setDraft(p => ({ ...p, phone: e.target.value }))}
                        maxLength={30}
                        placeholder="请输入手机号或分机号"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${fieldId}-email`}>电子邮箱</Label>
                      <Input
                        id={`${fieldId}-email`}
                        type="email"
                        value={draft.email}
                        onChange={e => setDraft(p => ({ ...p, email: e.target.value }))}
                        maxLength={100}
                        placeholder="name@company.com"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-bio`}>个人简介</Label>
                    <LimitedTextarea
                      id={`${fieldId}-bio`}
                      maxLength={200}
                      rows={3}
                      value={draft.bio}
                      onChange={e => setDraft(p => ({ ...p, bio: e.target.value }))}
                      placeholder="写一句工作分工或协作备注…"
                    />
                  </div>
                </form>
              ) : (
                <dl className="divide-y divide-border/60 text-sm">
                  <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                    <dt className="text-muted-foreground">姓名</dt>
                    <dd className="font-medium">{profileIdentity.name}</dd>
                  </div>
                  <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                    <dt className="text-muted-foreground">岗位 / 职务</dt>
                    <dd className="flex items-center gap-1.5">
                      <Briefcase aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span>{myInfo?.jobTitle || <span className="text-muted-foreground">未填写</span>}</span>
                    </dd>
                  </div>
                  <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                    <dt className="text-muted-foreground">联系电话</dt>
                    <dd className="flex items-center gap-1.5 tabular-nums">
                      <Phone aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span>{myInfo?.phone || <span className="text-muted-foreground">未填写</span>}</span>
                    </dd>
                  </div>
                  <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                    <dt className="text-muted-foreground">电子邮箱</dt>
                    <dd className="flex items-center gap-1.5">
                      <Mail aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span>{myInfo?.email || <span className="text-muted-foreground">未填写</span>}</span>
                    </dd>
                  </div>
                  <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                    <dt className="text-muted-foreground">个人简介</dt>
                    <dd className="whitespace-pre-wrap text-foreground/90">
                      {myInfo?.bio || <span className="text-muted-foreground">未填写</span>}
                    </dd>
                  </div>
                </dl>
              )}
            </div>

            {/* 账号与组织信息（只读） */}
            <div className="rounded-xl border border-border bg-card">
              <div className="border-b border-border bg-muted/30 px-4 py-2.5 text-xs font-semibold text-muted-foreground">
                账号与组织信息（由管理员维护）
              </div>
              <dl className="divide-y divide-border/60 text-sm">
                <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                  <dt className="text-muted-foreground">登录账号</dt>
                  <dd className="font-medium font-mono">{profileIdentity.account}</dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                  <dt className="text-muted-foreground">角色</dt>
                  <dd className="flex items-center gap-1.5">
                    <ShieldCheck aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    {profileIdentity.role}
                  </dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                  <dt className="text-muted-foreground">部门</dt>
                  <dd className="flex items-center gap-1.5">
                    <Building2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    {myInfo?.departmentName || '—'}
                  </dd>
                </div>
                {myInfo?.createdAt && (
                  <div className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-4 [&_dd]:break-words">
                    <dt className="text-muted-foreground">创建时间</dt>
                    <dd className="flex items-center gap-1.5 tabular-nums">
                      <Calendar aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      {formatDisplayDate(myInfo.createdAt)}
                    </dd>
                  </div>
                )}
              </dl>
            </div>

            {/* 我的仓库权限 */}
            <div className="rounded-xl border border-border bg-card">
              <div className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-4 py-2.5 text-xs font-semibold text-muted-foreground">
                <Warehouse aria-hidden="true" className="size-3.5" /> 我的仓库权限
              </div>
              <div className="px-4 py-3 text-sm">
                {whError ? (
                  <QueryErrorState
                    error={whErrObj}
                    onRetry={() => void refetchMyWarehouses()}
                    title="仓库权限加载失败"
                    description="无法读取当前账号可见仓库，请点击重试。"
                    compact
                  />
                ) : whLoading ? (
                  <div role="status" className="flex items-center gap-2 py-1 text-muted-foreground">
                    <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" /> 加载中…
                  </div>
                ) : isUnrestricted ? (
                  <SoftStatusLabel tone="success" label="不限仓库（可访问全部仓库）" />
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {myWarehouses?.map(w => (
                      <Badge key={w.warehouseId} variant="secondary" className="font-normal">
                        {w.warehouseName}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={profileBusy}
              onClick={() => requestDiscardOrRun('open-password')}
            >
              <KeyRound aria-hidden="true" className="size-3.5" />修改密码
            </Button>
            <div className="flex items-center gap-2">
              {profileEditing ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={saveProfile.isPending}
                    onClick={() => requestDiscardOrRun('exit-edit')}
                  >
                    取消编辑
                  </Button>
                  <Button
                    type="submit"
                    form={`${fieldId}-profile-form`}
                    loading={saveProfile.isPending}
                  >
                    {saveProfile.isPending ? '保存中…' : '保存修改'}
                  </Button>
                </>
              ) : (
                <Button variant="outline" disabled={profileBusy} onClick={() => handleProfileDialogChange(false)}>
                  关闭
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={discardAction !== null}
        title="放弃未保存的资料修改？"
        description="您对个人资料的修改尚未保存，确定放弃吗？"
        confirmText="放弃修改"
        cancelText="继续编辑"
        variant="destructive"
        onCancel={() => setDiscardAction(null)}
        onConfirm={() => { if (discardAction) applyDiscardAction(discardAction) }}
      />

      <ConfirmDialog
        open={removeAvatarOpen}
        title="移除当前头像？"
        description="移除后将恢复为默认姓名首字母头像，您可以随时重新上传。"
        confirmText="确认移除"
        cancelText="取消"
        variant="destructive"
        loading={removeAvatar.isPending}
        onCancel={() => { if (!removeAvatar.isPending) setRemoveAvatarOpen(false) }}
        onConfirm={() => removeAvatar.mutate()}
      />

      <ConfirmDialog
        open={logoutOpen}
        title="退出登录"
        description="确定退出登录吗？未保存的数据可能会丢失。"
        confirmText="退出登录"
        cancelText="取消"
        variant="destructive"
        onCloseAutoFocus={restoreMenuFocus}
        onCancel={() => setLogoutOpen(false)}
        onConfirm={() => {
          setLogoutOpen(false)
          performSessionLogout()
        }}
      />

      <Dialog open={pwdOpen} onOpenChange={(next) => { if (!next && changePwd.isPending) return; setPwdOpen(next) }}>
        <DialogContent className="fc-form-dialog max-w-lg" onCloseAutoFocus={restoreMenuFocus}>
          <DialogHeader><DialogTitle>修改密码</DialogTitle></DialogHeader>
          <form onSubmit={handlePwdSubmit} className="flex min-h-0 flex-col">
            <div className="fc-form-dialog-body space-y-4">
              <div className="space-y-1"><Label htmlFor="profile-old-password">当前密码 *</Label><Input id="profile-old-password" type="password" value={oldPwd} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setOldPwd(e.target.value)} required autoComplete="current-password" /></div>
              <div className="space-y-1"><Label htmlFor="profile-new-password">新密码 *（至少 6 位）</Label><Input id="profile-new-password" type="password" value={newPwd} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNewPwd(e.target.value)} required minLength={6} autoComplete="new-password" /></div>
              <div className="space-y-1"><Label htmlFor="profile-confirm-password">确认新密码 *</Label><Input id="profile-confirm-password" type="password" value={confirmPwd} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setConfirmPwd(e.target.value)} required autoComplete="new-password" /></div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={changePwd.isPending} onClick={() => setPwdOpen(false)}>取消</Button>
              <Button type="submit" loading={changePwd.isPending}>{changePwd.isPending ? '提交中…' : '确认修改'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 全员可见：本机版本与检查更新（不依赖仪表盘权限） */}
      <Dialog open={versionOpen} onOpenChange={setVersionOpen}>
        <DialogContent className="fc-form-dialog max-w-lg" onCloseAutoFocus={restoreMenuFocus}>
          <DialogHeader description="查看当前客户端版本与服务器最新发布说明。">
            <DialogTitle>版本与更新</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            <dl className="grid grid-cols-2 gap-4 rounded-lg border border-border bg-muted/20 p-4">
              <div>
                <dt className="text-xs text-muted-foreground">当前版本</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums">v{normalizeVersion(currentVersion)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">最新版本</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums">
                  {updateLoading ? '加载中…' : updateError || !latestVersion ? '暂无法获取' : `v${normalizeVersion(latestVersion)}`}
                </dd>
              </div>
            </dl>
            {hasNewerVersion && (
              <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                {canOpenDesktopUpdater
                  ? '检测到新版本，点击下方「查看更新」可在桌面端直接下载安装。'
                  : '检测到新版本，请在极序 Flow 桌面客户端完成自动更新。'}
              </div>
            )}
            <div className="space-y-1.5">
              <h4 className="text-xs font-medium text-muted-foreground">更新说明</h4>
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 text-xs leading-6 text-foreground">
                {updateLoading ? '正在加载更新内容…' : updateError || !latestUpdate?.notes?.trim() ? '暂无更新说明或获取失败，可点击检查更新重试。' : latestUpdate.notes.trim()}
              </div>
            </div>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={() => setVersionOpen(false)}>关闭</Button>
            {canOpenDesktopUpdater ? (
              <Button type="button" onClick={openDesktopUpdateCenter}>
                <Download className="h-3.5 w-3.5" />查看更新
              </Button>
            ) : (
              <Button type="button" disabled={checkingUpdate} onClick={() => void handleCheckVersionUpdate()}>
                <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'motion-safe:animate-spin' : ''}`} />
                {checkingUpdate ? '检查中…' : '检查更新'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
