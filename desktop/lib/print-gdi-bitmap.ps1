# FlowCube：通过 Windows 系统打印驱动（GDI PrintDocument）静默打印 1-bit 标签位图
# 兼容任意已安装 Windows 官方驱动的打印机（斑马 / 佳博 / 芯烨 / 汉印 / 得力 / 快麦 / TSC / 激光等）
# 打印机名由 Node 进程环境变量 FC_PRINTER_NAME 传入（UTF-16 环境块，避免命令行中文损坏）
param(
  [Parameter(Mandatory = $true)][string]$BmpPath,
  [Parameter(Mandatory = $true)][double]$WidthMm,
  [Parameter(Mandatory = $true)][double]$HeightMm,
  [int]$Copies = 1,
  [switch]$CheckBeforeSend
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

if ($Copies -lt 1 -or $Copies -gt 100) {
  Write-Error "Invalid copies count: $Copies"
  exit 4
}
if ($WidthMm -lt 10 -or $WidthMm -gt 300 -or $HeightMm -lt 10 -or $HeightMm -gt 500) {
  Write-Error "Invalid label paper size: ${WidthMm}x${HeightMm}mm"
  exit 6
}
if (-not (Test-Path -LiteralPath $BmpPath)) {
  Write-Error "Label bitmap file not found"
  exit 2
}
if ([string]::IsNullOrEmpty($env:FC_PRINTER_NAME)) {
  $PrinterName = ''
} else {
  $PrinterName = $env:FC_PRINTER_NAME.Trim()
}
if ([string]::IsNullOrWhiteSpace($PrinterName)) {
  Write-Error "FC_PRINTER_NAME missing or empty"
  exit 3
}

Add-Type -AssemblyName System.Drawing

$paperW = [int][Math]::Max(50, [Math]::Round($WidthMm / 25.4 * 100.0))
$paperH = [int][Math]::Max(50, [Math]::Round($HeightMm / 25.4 * 100.0))

$bitmap = [System.Drawing.Bitmap]::FromFile($BmpPath)
try {
  for ($i = 0; $i -lt $Copies; $i++) {
    $doc = New-Object System.Drawing.Printing.PrintDocument
    try {
      $doc.DocumentName = "FlowCube Label"
      $doc.PrinterSettings.PrinterName = $PrinterName
      if (-not $doc.PrinterSettings.IsValid) {
        throw "系统驱动无法识别打印机「$PrinterName」，请检查打印机驱动与名称"
      }
      $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController
      $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
      $doc.DefaultPageSettings.Landscape = $false
      $doc.DefaultPageSettings.PaperSize = New-Object System.Drawing.Printing.PaperSize("FlowCubeLabel", $paperW, $paperH)
      $doc.OriginAtMargins = $false

      $targetW = $paperW
      $targetH = $paperH
      $bmpRef = $bitmap
      $handler = [System.Drawing.Printing.PrintPageEventHandler]{
        param($sender, $e)
        $g = $e.Graphics
        $g.PageUnit = [System.Drawing.GraphicsUnit]::Display
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::None
        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighSpeed

        $destW = [float]$targetW
        $destH = [float]$targetH
        $bounds = $e.PageBounds
        if ($bounds.Width -gt 0 -and $bounds.Height -gt 0) {
          # 若驱动纸张大于标签尺寸则保持原始物理尺寸；若驱动强制纸张偏小则等比收缩防截断。
          $scale = [Math]::Min(1.0, [Math]::Min($bounds.Width / $destW, $bounds.Height / $destH))
          $destW = [float]($destW * $scale)
          $destH = [float]($destH * $scale)
        }
        $destRect = New-Object System.Drawing.RectangleF(0, 0, $destW, $destH)
        $srcRect = New-Object System.Drawing.RectangleF(0, 0, [float]$bmpRef.Width, [float]$bmpRef.Height)
        $g.DrawImage($bmpRef, $destRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
        $e.HasMorePages = $false
      }
      $doc.add_PrintPage($handler)
      if ($CheckBeforeSend) {
        [Console]::Out.WriteLine('FC_CHECK')
        [Console]::Out.Flush()
        if ([Console]::In.ReadLine() -ne '1') {
          [Console]::Error.WriteLine("送印确认失效，已提交 $i 份，剩余份数未送印，请人工核对后再补打")
          exit 7
        }
      }
      $doc.Print()
    } catch {
      $msg = $_.Exception.GetBaseException().Message
      if ($Copies -gt 1) {
        [Console]::Error.WriteLine("$msg；已提交 $i 份，当前份结果需核对，请人工核对后再补打")
      } else {
        [Console]::Error.WriteLine("$msg；当前份结果需核对，请人工核对后再补打")
      }
      exit 5
    } finally {
      $doc.Dispose()
    }
  }
} finally {
  $bitmap.Dispose()
}
