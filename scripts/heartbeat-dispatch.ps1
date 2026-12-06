<#
  heartbeat-dispatch.ps1 — 宰相心跳每日巡检触发器 [DCOS-HEARTBEAT-CRON-1]

  由 Windows 计划任务每日 08:30 调用：
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File <本脚本>

  行为契约（与 app/api/heartbeat/route.ts 对齐）：
  - server 未运行 → 静默跳过（exit 0），不报错不重试；
  - 先带同一 API key GET 探活，再触发 POST /api/heartbeat；业务闸门（同日幂等、DCOS_ALLOW_JSON_WRITE、
    状态机）全部由服务端负责，本脚本不做任何业务判断；
  - API key 运行时从 .env.local 读入内存，绝不硬编码、绝不写入日志。
#>
param(
  [int]$Port = 3000
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$logFile = Join-Path $root "heartbeat-dispatch.log"

function Write-Log([string]$Message) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -Path $logFile -Value $line
}

# 运行时读取 API key（仅内存使用）
$apiKey = $null
$envFile = Join-Path $root ".env.local"
if (Test-Path $envFile) {
  foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*DCOS_API_KEY\s*=\s*(.+?)\s*$') {
      $apiKey = $Matches[1]
      break
    }
  }
}

$base = "http://localhost:$Port"
$headers = @{}
if ($apiKey) { $headers["X-DCOS-API-Key"] = $apiKey }

# 探活：server 没起就静默跳过
try {
  $null = Invoke-RestMethod -Uri "$base/api/heartbeat" -Method Get -Headers $headers -TimeoutSec 5
} catch {
  if ($_.Exception.Response) {
    Write-Log "error: authenticated heartbeat probe failed"
    exit 1
  }
  Write-Log "skip: server not reachable on port $Port"
  exit 0
}

try {
  $resp = Invoke-RestMethod -Uri "$base/api/heartbeat" -Method Post -Headers $headers -TimeoutSec 15
  if ($resp.wrote) {
    Write-Log ("ok: wrote suggestion to {0}" -f $resp.targetItemId)
  } else {
    Write-Log ("ok: skipped ({0})" -f $resp.skipped)
  }
} catch {
  Write-Log ("error: POST failed - {0}" -f $_.Exception.Message)
  exit 1
}
