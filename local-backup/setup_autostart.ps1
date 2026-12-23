param(
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$startupDir = [Environment]::GetFolderPath("Startup")
$shortcutPath = Join-Path $startupDir "GATE2028LocalBackup.lnk"
$scriptPath = Join-Path $PSScriptRoot "backup_server.py"

if ($Uninstall) {
    if (Test-Path $shortcutPath) {
        Remove-Item -Path $shortcutPath -Force
        Write-Host "Removed startup shortcut: $shortcutPath"
    } else {
        Write-Host "Startup shortcut not present: $shortcutPath"
    }
    exit 0
}

$pythonw = (Get-Command pythonw.exe -ErrorAction SilentlyContinue).Source
$python = (Get-Command python.exe -ErrorAction SilentlyContinue).Source
$targetExe = if ($pythonw) { $pythonw } else { $python }
if (-not $targetExe) {
    throw "Python 3 not found on PATH."
}

$wsh = New-Object -ComObject WScript.Shell
$lnk = $wsh.CreateShortcut($shortcutPath)
$lnk.TargetPath = $targetExe
$lnk.Arguments = "`"$scriptPath`""
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.WindowStyle = 7  # Minimized
$lnk.Description = "GATE 2028 Hub Local PC Hybrid Backup Server (127.0.0.1:8787)"
$lnk.Save()

Write-Host "Installed per-user auto-start shortcut:"
Write-Host "  $shortcutPath"
Write-Host "  Target: $targetExe `"$scriptPath`""
Write-Host "To uninstall later:"
Write-Host "  powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Uninstall"
