/**
 * PDA 出库留证拍照组件
 *
 * - 支持「现场拍照」（capture="environment"）与「相册选图」双入口；
 * - 客户端自动压缩至长边 1600px JPEG 后上传，服务端按任务落库并强制至少 1 张、最多 6 张；
 * - 缩略图走鉴权 Blob 加载并自动回收 ObjectURL，不暴露免鉴权图片链接；
 * - 不使用 autoFocus / .focus()，避免抢占扫码枪焦点。
 */
import { useEffect, useRef, useState } from 'react'
import { Camera, ImagePlus, Trash2, ZoomIn, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import PdaDialog from '@/components/pda/PdaDialog'
import {
  deleteTaskShipPhotoApi,
  fetchTaskShipPhotoBlobApi,
  getTaskShipPhotosApi,
  uploadTaskShipPhotoApi,
  type WarehouseTaskShipPhoto,
} from '@/api/warehouse-tasks'
import { compressPhotoFile } from '@/lib/compressPhoto'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { formatPdaActionError } from '@/utils/displayFormatters'

const MAX_PHOTOS = 6

export interface PdaShipPhotoCaptureProps {
  taskId: number
  photos: WarehouseTaskShipPhoto[]
  disabled?: boolean
  locked?: boolean
  compact?: boolean
  onPhotosChange: (next: WarehouseTaskShipPhoto[]) => void
  onUploaded?: (photo: WarehouseTaskShipPhoto) => void
  onDeleted?: (photoId: number) => void
  onError?: (msg: string) => void
}

function formatKb(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export default function PdaShipPhotoCapture({
  taskId,
  photos,
  disabled = false,
  locked = false,
  compact = false,
  onPhotosChange,
  onUploaded,
  onDeleted,
  onError,
}: PdaShipPhotoCaptureProps) {
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const galleryInputRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [previewPhoto, setPreviewPhoto] = useState<WarehouseTaskShipPhoto | null>(null)
  const [blobUrls, setBlobUrls] = useState<Record<number, string>>({})
  const blobUrlsRef = useRef<Record<number, string>>({})

  // 加载缩略图 Blob（带鉴权头，卸载或列表变更时回收 ObjectURL）
  useEffect(() => {
    if (typeof fetchTaskShipPhotoBlobApi !== 'function' || typeof URL.createObjectURL !== 'function') return
    const controller = new AbortController()
    const needed = photos.filter((p) => !blobUrlsRef.current[p.id])
    const activeIds = new Set(photos.map((p) => p.id))

    // 清理已删除照片的 ObjectURL
    let removedAny = false
    const kept: Record<number, string> = {}
    for (const [idStr, url] of Object.entries(blobUrlsRef.current)) {
      if (activeIds.has(Number(idStr))) {
        kept[Number(idStr)] = url
      } else {
        URL.revokeObjectURL(url)
        removedAny = true
      }
    }
    if (removedAny) {
      blobUrlsRef.current = kept
      setBlobUrls({ ...kept })
    }

    if (needed.length === 0) return () => { controller.abort() }

    void Promise.all(
      needed.map(async (photo) => {
        try {
          const blob = await fetchTaskShipPhotoBlobApi(taskId, photo.id, controller.signal)
          if (controller.signal.aborted || !(blob instanceof Blob)) return
          const url = URL.createObjectURL(blob)
          blobUrlsRef.current[photo.id] = url
          setBlobUrls((prev) => ({ ...prev, [photo.id]: url }))
        } catch {
          // 忽略取消或单张预览加载失败
        }
      }),
    )

    return () => {
      controller.abort()
    }
  }, [photos, taskId])

  useEffect(() => () => {
    for (const url of Object.values(blobUrlsRef.current)) {
      URL.revokeObjectURL(url)
    }
    blobUrlsRef.current = {}
  }, [])

  const handleFilePicked = async (file: File | null | undefined) => {
    if (!file || uploading || disabled || locked) return
    if (photos.length >= MAX_PHOTOS) {
      onError?.(`每笔出库任务最多上传 ${MAX_PHOTOS} 张留证照片`)
      return
    }
    setUploading(true)
    try {
      const prepared = await compressPhotoFile(file)
      const uploaded = await uploadTaskShipPhotoApi(taskId, prepared)
      const next = photos.some((p) => p.id === uploaded.id)
        ? photos
        : [...photos, uploaded]
      onPhotosChange(next)
      onUploaded?.(uploaded)
    } catch (e: unknown) {
      onError?.(formatPdaActionError(e, '上传出库照片失败，请重拍或检查网络'))
      // 同步一次服务端真实列表，避免前端与后端不一致
      try {
        if (typeof getTaskShipPhotosApi === 'function') {
          const latest = await getTaskShipPhotosApi(taskId)
          if (Array.isArray(latest)) onPhotosChange(latest)
        }
      } catch { /* ignore */ }
    } finally {
      setUploading(false)
      if (cameraInputRef.current) cameraInputRef.current.value = ''
      if (galleryInputRef.current) galleryInputRef.current.value = ''
    }
  }

  const handleDelete = async (photo: WarehouseTaskShipPhoto) => {
    if (locked || disabled || deletingId != null) return
    setDeletingId(photo.id)
    try {
      await deleteTaskShipPhotoApi(taskId, photo.id)
      const next = photos.filter((p) => p.id !== photo.id)
      onPhotosChange(next)
      onDeleted?.(photo.id)
      if (previewPhoto?.id === photo.id) setPreviewPhoto(null)
    } catch (e: unknown) {
      onError?.(formatPdaActionError(e, '删除照片失败，请刷新后重试'))
    } finally {
      setDeletingId(null)
    }
  }

  const canUploadMore = !locked && !disabled && !uploading && photos.length < MAX_PHOTOS
  const hasEnough = photos.length > 0

  return (
    <div
      className={`rounded-2xl border ${compact ? 'p-3' : 'p-4'} space-y-3 ${
        hasEnough
          ? 'border-success/40 bg-success/5'
          : 'border-warning/40 bg-warning/10'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Camera className="h-4 w-4 shrink-0 text-foreground" aria-hidden="true" />
          <span className="text-sm font-semibold text-foreground">出库留证拍照</span>
        </div>
        <SoftStatusLabel
          label={hasEnough ? `已拍 ${photos.length} / ${MAX_PHOTOS} 张` : '必拍 · 至少 1 张'}
          tone={hasEnough ? 'success' : 'warning'}
        />
      </div>

      <p className="text-xs leading-5 text-muted-foreground">
        {hasEnough
          ? '已满足出库拍照留证要求，可继续补拍（最多 6 张），出库后照片将永久锁定留档。'
          : '每笔订单出库前必须至少拍摄 1 张货物/封箱现场照片上传留证，未上传前不能确认出库。'}
      </p>

      {/* 隐藏文件选择控件：拍照 + 相册 */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        data-testid="ship-photo-camera-input"
        onChange={(e) => { void handleFilePicked(e.target.files?.[0]) }}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        data-testid="ship-photo-gallery-input"
        onChange={(e) => { void handleFilePicked(e.target.files?.[0]) }}
      />

      {!locked && (
        <div className="grid grid-cols-2 gap-2">
          <Button
            type="button"
            size={compact ? 'sm' : 'pda'}
            variant={hasEnough ? 'outline' : 'default'}
            className={compact ? 'min-h-11 w-full text-xs' : 'w-full'}
            disabled={!canUploadMore}
            onClick={() => cameraInputRef.current?.click()}
          >
            {uploading
              ? <><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />上传中…</>
              : <><Camera className="h-4 w-4" aria-hidden="true" />现场拍照</>}
          </Button>
          <Button
            type="button"
            size={compact ? 'sm' : 'pda'}
            variant="outline"
            className={compact ? 'min-h-11 w-full text-xs' : 'w-full'}
            disabled={!canUploadMore}
            onClick={() => galleryInputRef.current?.click()}
          >
            <ImagePlus className="h-4 w-4" aria-hidden="true" />
            相册选图
          </Button>
        </div>
      )}

      {photos.length > 0 && (
        <div className="grid grid-cols-3 gap-2">
          {photos.map((photo, index) => {
            const url = blobUrls[photo.id]
            return (
              <div
                key={photo.id}
                className="relative overflow-hidden rounded-xl border border-border bg-card aspect-square"
              >
                <button
                  type="button"
                  className="flex h-full w-full items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setPreviewPhoto(photo)}
                  aria-label={`预览第 ${index + 1} 张出库照片`}
                >
                  {url ? (
                    <img
                      src={url}
                      alt={`出库留证照片 ${index + 1}`}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex flex-col items-center justify-center gap-1 text-xs text-muted-foreground">
                      <ZoomIn className="h-4 w-4" aria-hidden="true" />
                      <span>图 {index + 1}</span>
                    </div>
                  )}
                </button>
                {!locked && (
                  <button
                    type="button"
                    disabled={deletingId === photo.id || disabled}
                    onClick={() => { void handleDelete(photo) }}
                    aria-label={`删除第 ${index + 1} 张出库照片`}
                    className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full bg-black/65 text-white hover:bg-black/80"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      {previewPhoto && (
        <PdaDialog
          title="出库留证照片预览"
          description={[
            previewPhoto.uploadedByName ? `上传人：${previewPhoto.uploadedByName}` : null,
            previewPhoto.createdAt ? formatDisplayDateTime(previewPhoto.createdAt) : null,
            formatKb(previewPhoto.byteSize),
          ].filter(Boolean).join(' · ')}
          onDismiss={() => setPreviewPhoto(null)}
          footer={
            <div className="flex gap-2">
              {!locked && (
                <Button
                  type="button"
                  variant="outline"
                  size="pda"
                  className="flex-1 text-destructive"
                  disabled={deletingId === previewPhoto.id || disabled}
                  onClick={() => { void handleDelete(previewPhoto) }}
                >
                  {deletingId === previewPhoto.id ? '删除中…' : '删除此张'}
                </Button>
              )}
              <Button
                type="button"
                size="pda"
                className="flex-1"
                onClick={() => setPreviewPhoto(null)}
              >
                关闭
              </Button>
            </div>
          }
        >
          <div className="flex items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/40 min-h-[12rem]">
            {blobUrls[previewPhoto.id] ? (
              <img
                src={blobUrls[previewPhoto.id]}
                alt="出库留证照片大图"
                className="max-h-[60vh] w-full object-contain"
              />
            ) : (
              <span className="text-xs text-muted-foreground">正在加载照片…</span>
            )}
          </div>
        </PdaDialog>
      )}
    </div>
  )
}
