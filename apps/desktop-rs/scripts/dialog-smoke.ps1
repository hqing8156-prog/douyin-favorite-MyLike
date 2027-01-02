param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$UserData,
  [ValidateSet('close', 'continue', 'quit')][string]$Action = 'close'
)
# Verifies the writeback close prompt (MYLIKE_SMOKE=dialog) against the
# TaskDialog contract: labels 后台继续进行 / 关闭本次同步, default = continue,
# ESC / window close = continue (Electron cancelId 0), 关闭本次同步 = quit.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MyLikeDialogSmoke {
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}
'@
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $Exe
$psi.UseShellExecute = $false
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.EnvironmentVariables['MYLIKE_USER_DATA'] = $UserData
$psi.EnvironmentVariables['MYLIKE_HEADLESS'] = '1'
$psi.EnvironmentVariables['MYLIKE_SMOKE'] = 'dialog'
$p = [System.Diagnostics.Process]::Start($psi)
$stderrTask = $p.StandardError.ReadToEndAsync()
$expected = if ($Action -eq 'quit') { 'false' } else { 'true' }
try {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $deadline = (Get-Date).AddSeconds(90)
  $win = $null
  while ((Get-Date) -lt $deadline -and -not $win) {
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $p.Id)
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
    foreach ($w in $wins) { if ($w.Current.Name -eq '写回仍在进行') { $win = $w } }
    if (-not $win) { Start-Sleep -Milliseconds 400 }
  }
  if (-not $win) { throw 'dialog window not found' }
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $names = @()
  $buttons = @{}
  foreach ($e in $all) {
    if ($e.Current.ClassName -eq 'CCPushButton') {
      $names += $e.Current.Name
      $buttons[$e.Current.Name] = $e
    }
  }
  Write-Output ('buttons: ' + ($names -join ' | '))
  foreach ($label in @('后台继续进行', '关闭本次同步')) {
    if (-not $buttons.ContainsKey($label)) { throw "missing button label: $label" }
  }
  if ($Action -eq 'close') {
    $hwnd = [IntPtr]$win.Current.NativeWindowHandle
    [MyLikeDialogSmoke]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  }
  else {
    $target = if ($Action -eq 'quit') { '关闭本次同步' } else { '后台继续进行' }
    $btn = $buttons[$target]
    $rect = $btn.Current.BoundingRectangle
    $cx = [int]($rect.Left + $rect.Width / 2)
    $cy = [int]($rect.Top + $rect.Height / 2)
    [MyLikeDialogSmoke]::SetCursorPos($cx, $cy) | Out-Null
    Start-Sleep -Milliseconds 150
    [MyLikeDialogSmoke]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [MyLikeDialogSmoke]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
  if (-not $p.WaitForExit(15000)) { throw 'app did not exit after dialog' }
  $err = $stderrTask.Result
  $match = [regex]::Match($err, '\[mylike\] smoke dialog \{"choice":(true|false|null)\}')
  if (-not $match.Success) { throw ("missing smoke dialog result`n" + $err) }
  $choice = $match.Groups[1].Value
  Write-Output ("RESULT action=$Action choice=$choice expected=$expected")
  if ($choice -ne $expected) { throw "choice mismatch: got $choice expected $expected" }
  Write-Output 'PASS dialog'
}
finally {
  if (-not $p.HasExited) { try { $p.Kill() } catch {} }
}
