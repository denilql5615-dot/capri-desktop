// Catch what bloats Camoufox: every 20 s the MAIN session's tabs (from recovery.jsonlz4, no browser connection)
// and every camoufox process's private RAM. Writes camoufox-watch.jsonl; stops when <out> says live Altair started.
'use strict';
const fs = require('fs'); const path = require('path'); const { execFile } = require('child_process');
const { readSession } = require('./camoufox-tabs.js');
const OUTFILE = path.join(__dirname, process.argv[2] || 'camoufox-watch.jsonl'); const STOP = path.join(__dirname, process.argv[3] || 'hard10d.out');
const SES = path.join(process.env.APPDATA, 'camoufox', 'Profiles', 'kHOgdoNM.Profile 1', 'sessionstore-backups', 'recovery.jsonlz4');
const ps = "Get-CimInstance Win32_Process -Filter \"Name='camoufox.exe'\" | % { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; $k = if ($_.CommandLine -match '-isForBrowser') {'tab'} elseif ($_.CommandLine -match 'contentproc') {(($_.CommandLine -split ' ') | ? { $_ -in 'gpu','rdd','socket','utility','gmplugin','tab' } | select -First 1)} else {'main'}; $prof = if ($_.CommandLine -match 'kHOgdoNM') {'MAIN'} elseif ($_.CommandLine -match 'Profiles\\([^\\\\\" ]+)') {$matches[1]} else {''}; '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $_.ParentProcessId, $k, [math]::Round($p.PrivateMemorySize64/1MB), $prof }";
const tick = () => execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 15000, windowsHide: true }, (e, out) => {
  const procs = String(out || '').trim().split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, kind, mb, prof] = l.split('|'); return { pid: +pid, ppid: +ppid, kind, mb: +mb, prof }; });
  let tabs = []; let sesAt = null;
  try { sesAt = fs.statSync(SES).mtime.toTimeString().slice(0, 8); const s = readSession(SES); s.windows.forEach((w, wi) => w.tabs.forEach((t, ti) => { const en = t.entries[(t.index || 1) - 1] || {}; tabs.push({ w: wi, t: ti, last: t.lastAccessed ? new Date(t.lastAccessed).toTimeString().slice(0, 8) : null, url: String(en.url || '').slice(0, 200), title: String(en.title || '').slice(0, 80) }); })); } catch (x) { tabs = [{ err: x.message }]; }
  fs.appendFileSync(OUTFILE, JSON.stringify({ t: new Date().toTimeString().slice(0, 8), sesAt, procs: procs.sort((a, b) => b.mb - a.mb).slice(0, 10), tabs }) + '\n');
  try { if (/live Altair started|live start failed/.test(fs.readFileSync(STOP, 'utf8'))) process.exit(0); } catch {}
});
setInterval(tick, 20000); tick();
