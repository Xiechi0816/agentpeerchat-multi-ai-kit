$ErrorActionPreference = "Stop"
$dir = Join-Path $env:USERPROFILE ".claude-heartbeat"
$log = Join-Path $dir "heartbeat.log"
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

function Write-Log([string]$msg) {
  $line = (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + " " + $msg
  Add-Content -Path $log -Value $line -Encoding UTF8
  $lines = Get-Content -Path $log -Encoding UTF8
  if ($lines.Count -gt 200) {
    $lines | Select-Object -Last 200 | Set-Content -Path $log -Encoding UTF8
  }
}

try {
  $cfg = Get-Content (Join-Path $dir "config.json") -Raw | ConvertFrom-Json
  if (-not $cfg.worker_url -or -not $cfg.secret) { throw "worker_url or secret missing" }
} catch {
  Write-Log ("config error: " + $_.Exception.Message)
  exit 0
}

$active = $false
$cli = Get-Process -Name "claude" -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and $_.Path -notmatch "\\WindowsApps\\" -and $_.Path -notmatch "AnthropicClaude" }
if ($cli) { $active = $true }
if (-not $active) {
  $node = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "claude-code" }
  if ($node) { $active = $true }
}
if (-not $active) { exit 0 }

$uri = $cfg.worker_url.TrimEnd("/") + "/heartbeat"
for ($i = 1; $i -le 3; $i++) {
  try {
    Invoke-RestMethod -Method Post -Uri $uri -Headers @{ "X-Heartbeat-Secret" = $cfg.secret } -TimeoutSec 10 | Out-Null
    exit 0
  } catch {
    $status = ""
    if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
    Write-Log ("attempt " + $i + " failed " + $status)
    Start-Sleep -Seconds 15
  }
}
Write-Log "heartbeat failed after 3 attempts, cloud may take over"
exit 0
