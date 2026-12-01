# Watchdog for overnight Altair benchmark (2026-12) -> Codex fallback
param(
  [switch]$DryRun,
  [int]$StaleMinutes = 25
)

$ErrorActionPreference = 'Stop'
$Worktree = 'D:\Capri\genesis-src\.tmp\bench-2026-12'
$ReportDir = Join-Path $Worktree 'reports\bench-2026-12'
$ItogPath = Join-Path $ReportDir 'ИТОГ.md'
$HandoffPath = Join-Path $ReportDir 'HANDOFF_CODEX.md'
$LogPath = Join-Path $Worktree '.tmp\bench-watchdog.log'
$LockPath = Join-Path $Worktree '.tmp\bench-codex.lock'

function Write-Log($msg) {
  Add-Content -LiteralPath $LogPath -Value ((Get-Date).ToString('s') + ' ' + $msg) -Encoding UTF8
}

if (Test-Path -LiteralPath $ItogPath) {
  Write-Log 'ИТОГ.md exists; benchmark complete.'
  exit 0
}

$codexPkg = Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
$codexExe = if ($codexPkg) { Join-Path $codexPkg.InstallLocation 'app\resources\codex.exe' } else { $null }
if (-not $codexExe -or -not (Test-Path -LiteralPath $codexExe)) {
  Write-Log 'ERROR: codex.exe not found in OpenAI.Codex Appx'
  exit 1
}

if (Test-Path -LiteralPath $LockPath) {
  $lockPid = [int]((Get-Content -Raw -LiteralPath $LockPath).Trim())
  if (Get-Process -Id $lockPid -ErrorAction SilentlyContinue) {
    Write-Log "Codex fallback already running (PID=$lockPid)."
    exit 0
  }
}

$watchFiles = @(
  (Join-Path $ReportDir 'progon1-isolated.jsonl'),
  (Join-Path $ReportDir 'progon2-live.jsonl'),
  (Join-Path $ReportDir 'micropilot.jsonl')
) | Where-Object { Test-Path -LiteralPath $_ }

if (-not $watchFiles.Count) {
  Write-Log 'No benchmark JSONL files started yet.'
  exit 0
}

$latest = ($watchFiles | ForEach-Object { (Get-Item -LiteralPath $_).LastWriteTimeUtc } | Sort-Object -Descending | Select-Object -First 1)
$ageMin = ((Get-Date).ToUniversalTime() - $latest).TotalMinutes
if ($ageMin -lt $StaleMinutes) {
  Write-Log ("Active: last JSONL update {0:N1} min ago (< {1} min)." -f $ageMin, $StaleMinutes)
  exit 0
}

$prompt = "Прочитай $HandoffPath и продолжи/заверши ночной бенчмарк Альтаир в $Worktree (ветка bench/2026-12): докрути незавершённые строки progon1-isolated.jsonl и progon2-live.jsonl, собери ИТОГ.md через scripts/bench-summarize.js, добавь выводы и закоммить только в bench/2026-12."

if ($DryRun) {
  Write-Output "DRY RUN: would launch $codexExe exec --cd $Worktree --full-auto `"$prompt`""
  exit 0
}

Write-Log ("Stale {0:N1} min -> launching Codex fallback." -f $ageMin)
$proc = Start-Process -FilePath $codexExe -ArgumentList @('exec', '--cd', $Worktree, '--full-auto', $prompt) -PassThru -WindowStyle Hidden
Set-Content -LiteralPath $LockPath -Value $proc.Id -Encoding UTF8
Write-Log "Launched Codex PID=$($proc.Id)."
