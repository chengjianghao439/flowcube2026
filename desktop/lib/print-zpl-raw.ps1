# FlowCube：将 ZPL/TSPL 字节以 RAW 作业提交到本机已安装的打印机（WinSpool）
# 打印机名由 Node 进程环境变量 FC_PRINTER_NAME 传入（UTF-16 环境块，避免命令行中文损坏）
param(
  [Parameter(Mandatory = $true)][string]$ZplPath,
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
if (-not (Test-Path -LiteralPath $ZplPath)) {
  Write-Error "ZPL file not found"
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
$bytes = [System.IO.File]::ReadAllBytes($ZplPath)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FlowCubeRawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDatatype;
  }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
  [DllImport("winspool.drv", EntryPoint = "ClosePrinter", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool StartDocPrinter(IntPtr hPrinter, int Level, [In] DOCINFO pDocInfo);
  [DllImport("winspool.drv", EntryPoint = "EndDocPrinter", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "StartPagePrinter", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "EndPagePrinter", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "WritePrinter", SetLastError = true)]
  static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);
  static System.ComponentModel.Win32Exception PrintError(string operation, int code) {
    string detail = code == 0 ? "驱动未返回错误码" : new System.ComponentModel.Win32Exception(code).Message;
    return new System.ComponentModel.Win32Exception(code, operation + "失败：" + detail);
  }
  public static void Send(string printerName, byte[] bytes) {
    IntPtr h = IntPtr.Zero;
    if (!OpenPrinter(printerName, out h, IntPtr.Zero))
      throw PrintError("打开打印机", Marshal.GetLastWin32Error());
    bool documentStarted = false;
    bool pageStarted = false;
    Exception failure = null;
    try {
      var di = new DOCINFO {
        pDocName = "FlowCube RAW",
        pOutputFile = null,
        pDatatype = "RAW"
      };
      if (!StartDocPrinter(h, 1, di))
        throw PrintError("启动打印作业", Marshal.GetLastWin32Error());
      documentStarted = true;
      if (!StartPagePrinter(h))
        throw PrintError("启动打印页", Marshal.GetLastWin32Error());
      pageStarted = true;
      IntPtr p = Marshal.AllocCoTaskMem(bytes.Length);
      try {
        Marshal.Copy(bytes, 0, p, bytes.Length);
        int written;
        if (!WritePrinter(h, p, bytes.Length, out written))
          throw PrintError("写入打印内容", Marshal.GetLastWin32Error());
        if (written != bytes.Length)
          throw new System.InvalidOperationException("WritePrinter 写入字节数不完整: " + written + "/" + bytes.Length);
      } finally {
        Marshal.FreeCoTaskMem(p);
      }
    } catch (Exception error) {
      failure = error;
    } finally {
      // 每个已启动的阶段都要结束。先调用驱动，再判断是否需要记录这个错误，保留首因。
      if (pageStarted) {
        try {
          if (!EndPagePrinter(h) && failure == null)
            failure = PrintError("结束打印页", Marshal.GetLastWin32Error());
        } catch (Exception error) {
          if (failure == null) failure = error;
        }
      }
      if (documentStarted) {
        try {
          if (!EndDocPrinter(h) && failure == null)
            failure = PrintError("结束打印作业", Marshal.GetLastWin32Error());
        } catch (Exception error) {
          if (failure == null) failure = error;
        }
      }
      try {
        ClosePrinter(h);
      } catch (Exception error) {
        if (failure == null) failure = error;
      }
    }
    if (failure != null) throw failure;
  }
}
'@

for ($i = 0; $i -lt $Copies; $i++) {
  try {
    if ($CheckBeforeSend) {
      [Console]::Out.WriteLine('FC_CHECK')
      [Console]::Out.Flush()
      if ([Console]::In.ReadLine() -ne '1') {
        [Console]::Error.WriteLine("送印确认失效，已提交 $i 份，剩余份数未送印，请人工核对后再补打")
        exit 6
      }
    }
    [FlowCubeRawPrint]::Send($PrinterName, $bytes)
  } catch {
    $msg = $_.Exception.GetBaseException().Message
    if ($Copies -gt 1) {
      [Console]::Error.WriteLine("$msg；已提交 $i 份，当前份结果需核对，请人工核对后再补打")
    } else {
      [Console]::Error.WriteLine("$msg；当前份结果需核对，请人工核对后再补打")
    }
    exit 5
  }
}
