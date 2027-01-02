param(
  [Parameter(Mandatory = $true)][string]$OldExe,
  [Parameter(Mandatory = $true)][string]$UserData,
  [string]$NewVersion = '2.4.0',
  [string]$WorkDir = 'D:/mylike-acceptance/update-install-test'
)
# Real update-install closed loop: launches an older portable build, drives
# 设置 → 检查更新 → 下载并更新 through UI Automation, then checks that the
# download lands, the portable copy is placed next to the old exe, the process
# exits, the new build starts, and the old portable exe is cleaned up.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MyLikeUpdateSmoke {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}
'@

$oldName = [System.IO.Path]::GetFileName($OldExe)
$newName = "MyLike-$NewVersion-win-x64-portable.exe"
if (-not (Test-Path $OldExe)) { throw "Old exe not found: $OldExe" }
if (-not (Test-Path (Join-Path $UserData 'mylike.sqlite'))) { throw "UserData has no mylike.sqlite: $UserData" }

$work = Join-Path $WorkDir ("run-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
New-Item -ItemType Directory -Force -Path $work | Out-Null
$oldPortable = Join-Path $work $oldName
Copy-Item $OldExe $oldPortable
$testUserData = "$UserData/../mylike-update-install-user-data-" + $PID
New-Item -ItemType Directory -Force -Path $testUserData | Out-Null
Get-ChildItem $UserData -Filter 'mylike.sqlite*' | Copy-Item -Destination $testUserData
Write-Output "workdir=$work userData=$testUserData"

function Get-MainWindow([int]$pidValue, [int]$timeoutSec = 60) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  while ((Get-Date) -lt $deadline) {
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $pidValue)
    foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
      if ($w.Current.Name -match 'MyLike') { return $w }
    }
    Start-Sleep -Milliseconds 400
  }
  return $null
}
function Wait-Element($root, [string]$name, [int]$timeoutSec = 60) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $name)
  while ((Get-Date) -lt $deadline) {
    $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
    if ($el -ne $null) { return $el }
    Start-Sleep -Milliseconds 400
  }
  return $null
}
function Invoke-Element($el) {
  try {
    $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    return 'invoke'
  } catch {
    $rect = $el.Current.BoundingRectangle
    $cx = [int]($rect.Left + $rect.Width / 2); $cy = [int]($rect.Top + $rect.Height / 2)
    [MyLikeUpdateSmoke]::SetCursorPos($cx, $cy) | Out-Null
    Start-Sleep -Milliseconds 150
    [MyLikeUpdateSmoke]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [MyLikeUpdateSmoke]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    return "click($cx,$cy)"
  }
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $oldPortable
$psi.UseShellExecute = $false
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.EnvironmentVariables['MYLIKE_USER_DATA'] = $testUserData
$psi.EnvironmentVariables.Remove('MYLIKE_HEADLESS') | Out-Null
$psi.EnvironmentVariables.Remove('MYLIKE_SMOKE') | Out-Null
$psi.EnvironmentVariables['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = '--force-renderer-accessibility'
# Sandbox default proxy (7395) can reach api.github.com but blocks github.com
# release assets; local 7890 reaches both for this real-network update test.
$psi.EnvironmentVariables['HTTPS_PROXY'] = 'http://127.0.0.1:7890'
$psi.EnvironmentVariables['HTTP_PROXY'] = 'http://127.0.0.1:7890'
$p = [System.Diagnostics.Process]::Start($psi)
$stderrTask = $p.StandardError.ReadToEndAsync()
try {
  $win = Get-MainWindow $p.Id 90
  if (-not $win) { throw 'main window not found' }
  Write-Output "window found: [$($win.Current.Name)]"

  $settings = Wait-Element $win '设置' 60
  if (-not $settings) { throw 'sidebar settings entry not found' }
  Write-Output ("click 设置 via " + (Invoke-Element $settings))
  Start-Sleep -Milliseconds 800

  $about = Wait-Element $win '关于' 30
  if ($about) {
    Write-Output ("click 关于 via " + (Invoke-Element $about))
    Start-Sleep -Milliseconds 600
  }
  $check = Wait-Element $win '检查更新' 30
  if (-not $check) { throw '检查更新 button not found' }
  Write-Output ("click 检查更新 via " + (Invoke-Element $check))

  $download = Wait-Element $win '下载并更新' 90
  if (-not $download) {
    $found = Wait-Element $win '发现新版本' 2
    throw '下载并更新 button not found'
  }
  Write-Output ("click 下载并更新 via " + (Invoke-Element $download))

  if (-not $p.WaitForExit(240000)) { throw 'old app did not exit after update' }
  Write-Output 'old process exited'

  # New build should be started from the work dir after a short ping delay.
  $newProc = $null
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline -and -not $newProc) {
    foreach ($cand in (Get-Process -Name 'MyLike-*-portable' -ErrorAction SilentlyContinue)) {
      if ($cand.Id -ne $p.Id) { $newProc = $cand; break }
    }
    if (-not $newProc) { Start-Sleep -Milliseconds 500 }
  }
  if (-not $newProc) { throw 'new portable process did not start' }
  $newPath = $newProc.Path
  Write-Output "new process pid=$($newProc.Id) path=$newPath"

  # Wait for startup cleanup of old portable executables.
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline -and (Test-Path $oldPortable)) { Start-Sleep -Milliseconds 500 }

  $newPortable = Join-Path $work $newName
  $checks = [ordered]@{
    'new portable copied beside old exe' = (Test-Path $newPortable)
    'old portable removed'               = -not (Test-Path $oldPortable)
    'new process runs from work dir'     = ($newPath -ieq $newPortable)
    'downloaded copy removed'            = -not (Test-Path (Join-Path $testUserData "updates/$newName"))
  }
  foreach ($k in $checks.Keys) { Write-Output ("{0}: {1}" -f $k, $(if ($checks[$k]) { 'PASS' } else { 'FAIL' })) }
  if ($checks.Values -contains $false) { throw 'update install checks failed' }
  Write-Output 'PASS update install (portable)'
}
finally {
  foreach ($cand in (Get-Process -Name 'MyLike*' -ErrorAction SilentlyContinue)) {
    if ($cand.Id -eq $p.Id -or $cand.Path -like "$work*") { try { $cand.Kill() } catch {} }
  }
  if (-not $p.HasExited) { try { $p.Kill() } catch {} }
}
