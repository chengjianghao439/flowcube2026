/**
 * 浏览器 / Capacitor WebView 端出库照片压缩：
 * - 长边缩放到 <= maxEdge（默认 1600px），JPEG 质量 0.78，单张通常在 150-300KB；
 * - 若当前运行环境不支持 Canvas 或解码失败（如测试环境 jsdom），安全回退为原文件。
 */
export async function compressPhotoFile(
  file: File,
  { maxEdge = 1600, quality = 0.78 }: { maxEdge?: number; quality?: number } = {},
): Promise<File> {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return file
  }
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '')) {
    return file
  }
  if (!file.type || !/^image\/(jpeg|jpg|png|webp)$/i.test(file.type)) {
    return file
  }

  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('image decode timeout')), 4000)
      const el = new Image()
      el.onload = () => { window.clearTimeout(timer); resolve(el) }
      el.onerror = () => { window.clearTimeout(timer); reject(new Error('image decode failed')) }
      el.src = objectUrl
    })

    const srcW = img.naturalWidth || img.width
    const srcH = img.naturalHeight || img.height
    if (!srcW || !srcH) return file

    const scale = Math.min(1, maxEdge / Math.max(srcW, srcH))
    const dstW = Math.max(1, Math.round(srcW * scale))
    const dstH = Math.max(1, Math.round(srcH * scale))

    const canvas = document.createElement('canvas')
    canvas.width = dstW
    canvas.height = dstH
    const ctx = canvas.getContext('2d')
    if (!ctx) return file

    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, dstW, dstH)
    ctx.drawImage(img, 0, 0, dstW, dstH)

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), 'image/jpeg', quality)
    })
    if (!blob || blob.size === 0) return file
    // 如果压缩后反而比原图更大（例如原本就是很小的图），直接保留原图
    if (blob.size >= file.size && file.type === 'image/jpeg') return file

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'ship-photo'
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg', lastModified: Date.now() })
  } catch {
    return file
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
