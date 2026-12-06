'use strict';

const os = require('node:os');
const { spawn } = require('node:child_process');

const AVAIL_LIMIT_BYTES = 0.8 * 1024 ** 3;
const COMMIT_LIMIT_BYTES = 2.0 * 1024 ** 3;
const SUSTAINED_STREAK = 3;

function createRamMonitor() {
  let latest = {
    availableBytes: os.freemem(),
    freeCommitBytes: os.freemem(),
    freePhysicalBytes: os.freemem(),
    source: 'os.freemem',
  };
  let closed = false;
  let child = null;

  if (process.platform === 'win32') {
    const ps = [
      '$c = New-Object System.Diagnostics.PerformanceCounter("Memory", "Available Bytes")',
      'while ($true) {',
      '  $avail = [int64]$c.NextValue()',
      '  $os = Get-CimInstance Win32_OperatingSystem',
      '  $commit = [int64]$os.FreeVirtualMemory * 1024',
      '  $phys = [int64]$os.FreePhysicalMemory * 1024',
      '  Write-Output ("{`"availableBytes`":$avail,`"freeCommitBytes`":$commit,`"freePhysicalBytes`":$phys}")',
      '  [Console]::Out.Flush()',
      '  Start-Sleep -Milliseconds 1000',
      '}',
    ].join('; ');
    child = spawn('powershell.exe', ['-NoProfile', '-Command', ps], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (Number.isFinite(parsed.availableBytes) && Number.isFinite(parsed.freeCommitBytes)) {
            latest = { ...parsed, source: 'win32_counters' };
          }
        } catch {}
      }
    });
    child.on('error', () => { child = null; });
  }

  return {
    sample() {
      if (latest.source === 'os.freemem') {
        const free = os.freemem();
        latest = { availableBytes: free, freeCommitBytes: free, freePhysicalBytes: free, source: 'os.freemem' };
      }
      return { ...latest };
    },
    stop() {
      if (closed) return;
      closed = true;
      try { child?.kill(); } catch {}
    },
  };
}

async function runWithRamGuard(monitor, fn, onLimitAbort) {
  const controller = new AbortController();
  const s0 = monitor.sample();
  let minAvailableBytes = s0.availableBytes;
  let minFreeCommitBytes = s0.freeCommitBytes;
  let minFreePhysicalBytes = s0.freePhysicalBytes;
  let lowAvailStreak = 0;

  const check = () => {
    const s = monitor.sample();
    if (s.availableBytes < minAvailableBytes) minAvailableBytes = s.availableBytes;
    if (s.freeCommitBytes < minFreeCommitBytes) minFreeCommitBytes = s.freeCommitBytes;
    if (s.freePhysicalBytes < minFreePhysicalBytes) minFreePhysicalBytes = s.freePhysicalBytes;

    if (s.source === 'win32_counters' && s.freeCommitBytes < COMMIT_LIMIT_BYTES) {
      if (!controller.signal.aborted) {
        controller.abort(Object.assign(
          new Error(`Stopped below 2.0 GiB free commit (${(s.freeCommitBytes / 1024 ** 3).toFixed(2)} GiB)`),
          { code: 'BENCH_MEMORY_LIMIT' },
        ));
      }
      return;
    }

    if (s.availableBytes < AVAIL_LIMIT_BYTES) lowAvailStreak += 1;
    else lowAvailStreak = 0;

    if (lowAvailStreak >= SUSTAINED_STREAK && !controller.signal.aborted) {
      controller.abort(Object.assign(
        new Error(`Stopped below 0.80 GiB available RAM for ${SUSTAINED_STREAK}s (${(s.availableBytes / 1024 ** 3).toFixed(2)} GiB)`),
        { code: 'BENCH_MEMORY_LIMIT' },
      ));
    }
  };

  check();
  const timer = setInterval(check, 1000);
  try {
    controller.signal.throwIfAborted();
    const res = await fn(controller.signal);
    return {
      ok: true,
      res,
      minAvailableBytes,
      minFreeCommitBytes,
      minFreePhysicalBytes,
      minFreeRamBytes: minAvailableBytes,
    };
  } catch (err) {
    const abortedByRam = controller.signal.aborted && controller.signal.reason?.code === 'BENCH_MEMORY_LIMIT';
    if (abortedByRam && typeof onLimitAbort === 'function') await onLimitAbort();
    return {
      ok: false,
      error: String((abortedByRam ? controller.signal.reason : err)?.message || err),
      stopReason: abortedByRam ? 'memory' : 'error',
      minAvailableBytes,
      minFreeCommitBytes,
      minFreePhysicalBytes,
      minFreeRamBytes: minAvailableBytes,
    };
  } finally {
    clearInterval(timer);
  }
}

module.exports = {
  AVAIL_LIMIT_BYTES,
  COMMIT_LIMIT_BYTES,
  SUSTAINED_STREAK,
  createRamMonitor,
  runWithRamGuard,
};
