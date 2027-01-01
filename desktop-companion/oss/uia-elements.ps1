# NOVA AI — Windows UI Automation Tree Inspector (Ported from OpenUltron `desktop_control.py`)
# Apache License 2.0 — Adapted from OpenUltron (codeWithNitish01/OpenUltron).
# Reads all visible interactive controls of a target Windows app (or active foreground window)
# using built-in .NET UIAutomationClient + Win32 AttachThreadInput focus.

param(
  [string]$App = '',
  [int]$MaxElements = 90
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NovaUiaWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
"@ -ErrorAction SilentlyContinue

try { [void][NovaUiaWin]::SetProcessDPIAware() } catch {}

$blocked = @('powershell','pwsh','cmd','regedit','taskmgr','mmc','msiexec','conhost','windowsterminal','wt','secpol','gpedit')

function Focus-Win([IntPtr]$hwnd) {
  if ([NovaUiaWin]::IsIconic($hwnd)) {
    [void][NovaUiaWin]::ShowWindow($hwnd, 9)
    Start-Sleep -Milliseconds 150
  }
  $fg = [NovaUiaWin]::GetForegroundWindow()
  if ($fg -eq $hwnd) { return }
  $me = [NovaUiaWin]::GetCurrentThreadId()
  [uint32]$p1 = 0; [uint32]$p2 = 0
  $tFg = [NovaUiaWin]::GetWindowThreadProcessId($fg, [ref]$p1)
  $tTarget = [NovaUiaWin]::GetWindowThreadProcessId($hwnd, [ref]$p2)
  if ($tFg -ne $me -and $tFg -ne 0) { [void][NovaUiaWin]::AttachThreadInput($me, $tFg, $true) }
  if ($tTarget -ne $me -and $tTarget -ne 0) { [void][NovaUiaWin]::AttachThreadInput($me, $tTarget, $true) }
  try {
    [void][NovaUiaWin]::BringWindowToTop($hwnd)
    [void][NovaUiaWin]::SetForegroundWindow($hwnd)
  } finally {
    if ($tFg -ne $me -and $tFg -ne 0) { [void][NovaUiaWin]::AttachThreadInput($me, $tFg, $false) }
    if ($tTarget -ne $me -and $tTarget -ne 0) { [void][NovaUiaWin]::AttachThreadInput($me, $tTarget, $false) }
  }
  Start-Sleep -Milliseconds 150
}

$targetHwnd = [IntPtr]::Zero
$targetPid = 0
$targetProc = ''
$targetTitle = ''

$appNorm = $App.Trim().ToLower()
$aliasMap = @{
  'google chrome' = 'chrome'; 'microsoft edge' = 'msedge'; 'edge' = 'msedge';
  'kalkulator' = 'calculator'; 'calculator' = 'calculatorapp';
  'word' = 'winword'; 'microsoft word' = 'winword';
  'powerpoint' = 'powerpnt'; 'ppt' = 'powerpnt';
  'file explorer' = 'explorer'; 'vscode' = 'code'; 'vs code' = 'code';
  'adobe photoshop' = 'photoshop'; 'adobe illustrator' = 'illustrator'
}
if ($aliasMap.ContainsKey($appNorm)) { $appNorm = $aliasMap[$appNorm] }

if ($appNorm) {
  $procs = Get-Process | Where-Object {
    $_.MainWindowHandle -ne 0 -and
    $_.MainWindowTitle -ne '' -and
    $_.MainWindowTitle -notlike '*Nova AI*' -and
    ($_.ProcessName.ToLower() -like "*$appNorm*" -or $_.MainWindowTitle.ToLower() -like "*$appNorm*")
  }
  $picked = $procs | Select-Object -First 1
  if ($picked) {
    $targetHwnd = $picked.MainWindowHandle
    $targetPid = [int]$picked.Id
    $targetProc = $picked.ProcessName
    $targetTitle = $picked.MainWindowTitle
    Focus-Win $targetHwnd
  }
} else {
  $fg = [NovaUiaWin]::GetForegroundWindow()
  [uint32]$fgPid = 0
  [void][NovaUiaWin]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  $sb = New-Object System.Text.StringBuilder 512
  [void][NovaUiaWin]::GetWindowText($fg, $sb, 512)
  $fgTitle = $sb.ToString()
  $fgProcObj = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
  $fgProcName = if ($fgProcObj) { $fgProcObj.ProcessName } else { '' }
  # If NOVA AI itself is in front, pick the most recent non-NOVA non-blocked app window
  if ($fgTitle -like '*Nova AI*' -or $fgHwnd -eq [IntPtr]::Zero -or $blocked -contains $fgProcName.ToLower()) {
    $fallback = Get-Process | Where-Object {
      $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' -and
      $_.MainWindowTitle -notlike '*Nova AI*' -and
      $blocked -notcontains $_.ProcessName.ToLower()
    } | Select-Object -First 1
    if ($fallback) {
      $targetHwnd = $fallback.MainWindowHandle
      $targetPid = [int]$fallback.Id
      $targetProc = $fallback.ProcessName
      $targetTitle = $fallback.MainWindowTitle
    }
  } else {
    $targetHwnd = $fg
    $targetPid = [int]$fgPid
    $targetProc = $fgProcName
    $targetTitle = $fgTitle
  }
}

if ($targetHwnd -eq [IntPtr]::Zero) {
  @{ ok = $false; error = 'Tidak ada jendela aplikasi target yang ditemukan.' } | ConvertTo-Json -Compress
  exit 0
}
if ($blocked -contains $targetProc.ToLower()) {
  @{ ok = $false; error = "Proses sistem diblokir keamanan: $targetProc" } | ConvertTo-Json -Compress
  exit 0
}

$root = [System.Windows.Automation.AutomationElement]::FromHandle($targetHwnd)
if (-not $root) {
  @{ ok = $false; error = 'UI Automation gagal membaca jendela target.' } | ConvertTo-Json -Compress
  exit 0
}

$keepTypes = @(
  'Button','Edit','Document','Hyperlink','MenuItem','TabItem','ComboBox',
  'CheckBox','RadioButton','ListItem','TreeItem','Text','Slider','SplitButton'
)

$rawList = New-Object System.Collections.Generic.List[object]
$allEls = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$seenKeys = New-Object 'System.Collections.Generic.HashSet[string]'
$visited = 0

for ($k = 0; $k -lt $allEls.Count -and $rawList.Count -lt $MaxElements -and $visited -lt 900; $k++) {
  $el = $allEls.Item($k)
  $visited++
  try {
    $ct = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    if ($keepTypes -notcontains $ct) { continue }
    $offscreen = [bool]$el.Current.IsOffscreen
    if ($offscreen) { continue }
    $rect = $el.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -lt 4 -or $rect.Height -lt 4 -or [double]::IsInfinity($rect.Left) -or [double]::IsNaN($rect.Left)) { continue }
    $name = [string]$el.Current.Name
    if ($name) { $name = ($name -replace '\s+', ' ').Trim() }
    if (-not $name -and $ct -notin @('Edit','Document','ComboBox')) { continue }
    $lbl = if ($name) { $name.Substring(0, [Math]::Min(80, $name.Length)) } else { $ct }
    $cx = [int][Math]::Round($rect.Left + ($rect.Width / 2.0))
    $cy = [int][Math]::Round($rect.Top + ($rect.Height / 2.0))
    $dedupKey = "$ct|$lbl|$cx|$cy"
    if (-not $seenKeys.Add($dedupKey)) { continue }
    $rawList.Add([PSCustomObject]@{
      type = $ct
      name = $lbl
      x = [int][Math]::Round($rect.Left)
      y = [int][Math]::Round($rect.Top)
      w = [int][Math]::Round($rect.Width)
      h = [int][Math]::Round($rect.Height)
      cx = $cx
      cy = $cy
      isPassword = [bool]$el.Current.IsPassword
    })
  } catch {}
}

$winRect = $root.Current.BoundingRectangle

# Ensure standard Windows titlebar buttons (Minimize, Maximize/Restore, Close) & main canvas/editor are always addressable
if (-not $winRect.IsEmpty -and $winRect.Width -ge 160 -and $winRect.Height -ge 80) {
  $hasClose = ($rawList | Where-Object { $_.name -match '^(Close|Tutup)$' }).Count -gt 0
  if (-not $hasClose) {
    $capY = [int][Math]::Round($winRect.Top + 16)
    foreach ($btn in @(
      @{ name = 'Minimize'; dx = 115 },
      @{ name = 'Maximize'; dx = 69 },
      @{ name = 'Close'; dx = 23 }
    )) {
      $bx = [int][Math]::Round($winRect.Right - $btn.dx)
      $rawList.Add([PSCustomObject]@{
        type = 'Button'; name = $btn.name; x = $bx - 16; y = $capY - 12; w = 32; h = 24; cx = $bx; cy = $capY; isPassword = $false
      })
    }
  }
  $hasEditor = ($rawList | Where-Object { $_.type -in @('Edit','Document') }).Count -gt 0
  if (-not $hasEditor -and $targetProc.ToLower() -in @('notepad','excel','winword','code')) {
    $ecX = [int][Math]::Round($winRect.Left + ($winRect.Width / 2.0))
    $ecY = [int][Math]::Round($winRect.Top + ($winRect.Height / 2.0))
    $rawList.Add([PSCustomObject]@{
      type = 'Document'; name = 'Text Editor'; x = [int]$winRect.Left + 8; y = [int]$winRect.Top + 50; w = [int]$winRect.Width - 16; h = [int]$winRect.Height - 70; cx = $ecX; cy = $ecY; isPassword = $false
    })
  }
}

# Sort top-to-bottom, left-to-right (page reading order, matching OpenUltron desktop_elements)
$sorted = $rawList | Sort-Object @{Expression={ [Math]::Floor($_.y / 14) }}, @{Expression={ $_.x }}
$numbered = @()
$summaryLines = @()
$idx = 1
foreach ($e in $sorted) {
  $numbered += [PSCustomObject]@{
    id = $idx
    type = $e.type
    name = $e.name
    x = $e.x
    y = $e.y
    w = $e.w
    h = $e.h
    cx = $e.cx
    cy = $e.cy
    isPassword = $e.isPassword
  }
  $summaryLines += "#$idx $($e.type) $($e.name)"
  $idx++
}

$outObj = [PSCustomObject]@{
  ok = $true
  window = $targetTitle
  pid = $targetPid
  processName = $targetProc
  bounds = @{
    x = [int][Math]::Round($winRect.Left)
    y = [int][Math]::Round($winRect.Top)
    w = [int][Math]::Round($winRect.Width)
    h = [int][Math]::Round($winRect.Height)
  }
  count = $numbered.Count
  elements = $summaryLines
  items = $numbered
}

$outObj | ConvertTo-Json -Depth 5 -Compress
