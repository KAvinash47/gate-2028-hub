<#
.SYNOPSIS
  Registers or removes the per-user gateproctor:// Windows URL protocol handler (no Admin required).
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install_protocol.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install_protocol.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RegBase = "HKCU:\Software\Classes\gateproctor"
$RegCmd  = "$RegBase\shell\open\command"

if ($Uninstall) {
    if (Test-Path -LiteralPath $RegBase) {
        Remove-Item -LiteralPath $RegBase -Recurse -Force
        Write-Host "Removed per-user protocol handler: $RegBase"
    } else {
        Write-Host "Protocol handler not installed ($RegBase)."
    }
    exit 0
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LauncherPath = Join-Path $ScriptDir "launch_protocol.py"
if (-not (Test-Path -LiteralPath $LauncherPath)) {
    throw "launch_protocol.py not found at: $LauncherPath"
}

function Find-PythonW {
    # Prefer the real Python installation backing `python` (avoid Microsoft Store stub)
    $resolved = & python -c "import sys; from pathlib import Path; p = Path(sys.executable); w = p.with_name('pythonw.exe'); print(w if w.is_file() else '')" 2>$null
    if ($LASTEXITCODE -eq 0 -and $resolved) {
        $cand = ($resolved | Select-Object -First 1).Trim()
        if ($cand -and (Test-Path -LiteralPath $cand) -and ($cand -notmatch "\\WindowsApps\\")) {
            return $cand
        }
    }
    $cmds = Get-Command pythonw.exe -All -ErrorAction SilentlyContinue
    foreach ($c in $cmds) {
        if ($c.Source -and ($c.Source -notmatch "\\WindowsApps\\") -and (Test-Path -LiteralPath $c.Source)) {
            return $c.Source
        }
    }
    throw "Could not locate a non-Store pythonw.exe. Ensure Python 3 is installed and on PATH."
}

$PythonW = Find-PythonW
$CommandValue = '"' + $PythonW + '" "' + $LauncherPath + '" "%1"'

New-Item -Path $RegBase -Force | Out-Null
Set-ItemProperty -LiteralPath $RegBase -Name "(default)" -Value "URL:GATE 2028 Study Proctor Protocol"
Set-ItemProperty -LiteralPath $RegBase -Name "URL Protocol" -Value ""

New-Item -Path $RegCmd -Force | Out-Null
Set-ItemProperty -LiteralPath $RegCmd -Name "(default)" -Value $CommandValue

Write-Host "Installed per-user gateproctor:// protocol handler (HKCU only, no Admin)."
Write-Host "  Key    : $RegBase"
Write-Host "  Command: $CommandValue"
Write-Host "To uninstall: powershell -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`" -Uninstall"
