/**
 * ERP 出库留证照片查看画廊（用于销售单装箱/发货详情等页面）
 *
 * - 通过鉴权接口获取照片清单与二进制流，自动管理 ObjectURL 生命周期；
 * - 点击缩略图打开大图预览弹窗，支持原图下载与查看拍摄人/拍摄时间。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Camera, Download, ZoomIn } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  fetchTaskShipPhotoBlobApi,
  getTaskShipPhotosApi,
  type WarehouseTaskShipPhoto,
} from '@/api/warehouse-tasks'
import { formatDisplayDateTime } from '@/lib/dateTime'

function formatKb(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export interface ShipPhotosGalleryProps {
  taskId: number
  taskNo?: string | null
  warehouseName?: string | null
}

export default function ShipPhotosGallery({ taskId, taskNo, warehouseName }: ShipPhotosGalleryProps) {
  const photosQuery = useQuery({
    queryKey: ['warehouse-task-ship-photos', taskId],
    queryFn: () => getTaskShipPhotosApi(taskId),
    enabled: taskId > 0,
    staleTime: 30_000,
  })
  const photos = useMemo(() => photosQuery.data ?? [], [photosQuery.data])
  const [blobUrls, setBlobUrls] = useState<Record<number, string>>({})
  const blobUrlsRef = useRef<Record<number, string>>({})
  const [activePhoto, setActivePhoto] = useState<WarehouseTaskShipPhoto | null>(null)

  useEffect(() => {
    if (photos.length === 0 || typeof URL.createObjectURL !== 'function') return
    const controller = new AbortController()
    const needed = photos.filter((p) => !blobUrlsRef.current[p.id])
    if (needed.length === 0) return () => { controller.abort() }

    void Promise.all(
      needed.map(async (photo) => {
        try {
          const blob = await fetchTaskShipPhotoBlobApi(taskId, photo.id, controller.signal)
          if (controller.signal.aborted || !(blob instanceof Blob)) return
          const url = URL.createObjectURL(blob)
          blobUrlsRef.current[photo.id] = url
          setBlobUrls((prev) => ({ ...prev, [photo.id]: url }))
        } catch { /* ignore */ }
      }),
    )

    return () => { controller.abort() }
  }, [photos, taskId])

  useEffect(() => () => {
    for (const url of Object.values(blobUrlsRef.current)) {
      URL.revokeObjectURL(url)
    }
    blobUrlsRef.current = {}
  }, [])

  if (photosQuery.isLoading) {
    return (
      <div className="rounded-lg border border-border/70 bg-card px-4 py-3 text-xs text-muted-foreground">
        正在加载出库留证照片…
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-border/70 bg-card px-4 py-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <Camera className="size-4 text-muted-foreground" aria-hidden="true" />
          <span>出库留证照片</span>
          {taskNo && <span className="font-mono text-xs text-muted-foreground">{taskNo}</span>}
          {warehouseName && <span className="text-xs text-muted-foreground">· {warehouseName}</span>}
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          共 {photos.length} 张
        </span>
      </div>

      {photos.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          暂无出库留证照片（出库前在 PDA 拍摄上传后会在此自动归档）。
        </p>
      ) : (
        <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-6">
          {photos.map((photo, idx) => {
            const url = blobUrls[photo.id]
            return (
              <button
                key={photo.id}
                type="button"
                onClick={() => setActivePhoto(photo)}
                className="group relative aspect-square overflow-hidden rounded-lg border border-border bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {url ? (
                  <img
                    src={url}
                    alt={`出库留证照片 ${idx + 1}`}
                    className="h-full w-full object-cover transition-transform group-hover:scale-105"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
                    <ZoomIn className="size-4" aria-hidden="true" />
                  </div>
                )}
              </button>
            )
          })}
        </div>
      )}

      <Dialog open={Boolean(activePhoto)} onOpenChange={(open) => { if (!open) setActivePhoto(null) }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>出库留证照片{taskNo ? ` · ${taskNo}` : ''}</DialogTitle>
            <DialogDescription>
              {activePhoto ? [
                activePhoto.uploadedByName ? `拍摄人：${activePhoto.uploadedByName}` : null,
                activePhoto.createdAt ? `时间：${formatDisplayDateTime(activePhoto.createdAt)}` : null,
                formatKb(activePhoto.byteSize),
              ].filter(Boolean).join(' · ') : ''}
            </DialogDescription>
          </DialogHeader>
          {activePhoto && (
            <div className="space-y-3">
              <div className="flex max-h-[65vh] items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/30">
                {blobUrls[activePhoto.id] ? (
                  <img
                    src={blobUrls[activePhoto.id]}
                    alt="出库留证原图"
                    className="max-h-[65vh] w-auto object-contain"
                  />
                ) : (
                  <span className="py-12 text-xs text-muted-foreground">加载中…</span>
                )}
              </div>
              {blobUrls[activePhoto.id] && (
                <div className="flex justify-end">
                  <Button asChild size="sm" variant="outline">
                    <a
                      href={blobUrls[activePhoto.id]}
                      download={`${taskNo || `task-${taskId}`}-photo-${activePhoto.id}.jpg`}
                    >
                      <Download className="size-3.5" aria-hidden="true" />
                      下载原图
                    </a>
                  </Button>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
