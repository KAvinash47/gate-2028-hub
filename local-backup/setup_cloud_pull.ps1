param(
    [string]$BackupDir = "C:\Users\AVINASH KUMAR\GATE_2028_Backups",
    [string]$ApiBase = "https://gate-2028-hub-api.onrender.com",
    [int]$PullIntervalSeconds = 1800,
    [switch]$Remove,
    [switch]$SkipHealthCheck
)

$ErrorActionPreference = "Stop"

$repoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$resolvedBackupDir = [System.IO.Path]::GetFullPath($BackupDir).TrimEnd('\')
$configPath = [System.IO.Path]::GetFullPath((Join-Path $resolvedBackupDir "cloud_config.json"))

# Refuse to store secrets inside the git repository
if ($configPath.StartsWith("$repoRoot\", [System.StringComparison]::OrdinalIgnoreCase) -or
    $configPath.Equals($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to write cloud_config.json inside the git repository. Choose a folder outside '$repoRoot'."
}

if ($Remove) {
    if (Test-Path -LiteralPath $configPath) {
        Remove-Item -LiteralPath $configPath -Force
        Write-Host "Removed cloud pull config: $configPath"
    } else {
        Write-Host "Cloud pull config not present: $configPath"
    }
    exit 0
}

# Validate HTTPS API base URL
$trimmedBase = $ApiBase.Trim().TrimEnd('/')
$parsedUri = $null
if (-not [System.Uri]::TryCreate($trimmedBase, [System.UriKind]::Absolute, [ref]$parsedUri) -or
    $parsedUri.Scheme -ne "https") {
    throw "Invalid ApiBase '$ApiBase'. Must be a valid https:// URL."
}

if ($PullIntervalSeconds -lt 300) {
    throw "PullIntervalSeconds must be at least 300 seconds (5 minutes)."
}

# Optional health check (handles Render Free cold starts gracefully)
if (-not $SkipHealthCheck) {
    $healthUrl = "$trimmedBase/api/health"
    Write-Host "Checking API reachability: $healthUrl ..."
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 20 -ErrorAction Stop
        Write-Host "API reachable (status: $($resp.status))."
    } catch {
        Write-Warning "Could not reach $healthUrl right now (Render Free may be waking up): $($_.Exception.Message)"
        $cont = Read-Host "Continue creating cloud_config.json anyway? (y/N)"
        if ($cont -notmatch '^[Yy]') {
            Write-Host "Aborted without writing cloud_config.json."
            exit 1
        }
    }
}

# Prompt securely for SYNC_ACCESS_KEY (never echoed, never in shell history)
$secureKey = Read-Host -Prompt "Enter your Render SYNC_ACCESS_KEY (input hidden)" -AsSecureString
$bstr = [System.IntPtr]::Zero
$plainKey = ""
try {
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
    $plainKey = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
    if ($bstr -ne [System.IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

if ([string]::IsNullOrWhiteSpace($plainKey)) {
    throw "SYNC_ACCESS_KEY cannot be empty."
}

if (-not (Test-Path -LiteralPath $resolvedBackupDir)) {
    New-Item -ItemType Directory -Path $resolvedBackupDir -Force | Out-Null
}

$cfgObj = [ordered]@{
    enabled             = $true
    apiBase             = $trimmedBase
    syncKey             = $plainKey.Trim()
    pullIntervalSeconds = $PullIntervalSeconds
}
$plainKey = ""
$jsonText = $cfgObj | ConvertTo-Json -Depth 4
$cfgObj.syncKey = ""

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($configPath, $jsonText, $utf8NoBom)
$jsonText = ""

# Restrict ACL to current user where supported
try {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $null = & icacls.exe $configPath /inheritance:r /grant:r "${currentUser}:(R,W)" 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Host "Applied user-only ACL ($currentUser) to cloud_config.json."
    } else {
        Write-Warning "Could not tighten ACL automatically (exit $LASTEXITCODE). Ensure '$configPath' is readable only by your user account."
    }
} catch {
    Write-Warning "Could not tighten ACL automatically: $($_.Exception.Message)"
}

Write-Host "Saved cloud pull config outside repo:"
Write-Host "  Path:     $configPath"
Write-Host "  API Base: $trimmedBase"
Write-Host "  Interval: ${PullIntervalSeconds}s"
Write-Host "Run a one-time pull anytime: python .\local-backup\backup_server.py --pull-cloud"
Write-Host "Remove config anytime:       powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Remove"
