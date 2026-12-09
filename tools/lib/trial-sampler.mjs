// tools/lib/trial-sampler.mjs — échantillonneur de ressources pour les essais réels (scénarios B, C, D).
// Lit toutes les SAMPLE_MS l'arbre des processus qui descend du programme appelant (Chromium, runners Claude, serveurs MCP, pilote Playwright).
// Mémoire Windows = working set (pages partagées comptées plusieurs fois : borne haute). CPU = cœurs occupés (1,0 = un cœur plein).
import { spawn } from 'node:child_process';
import { cpus } from 'node:os';

export const CORES = cpus().length;
export function startSampler(sampleMs = 500) {
  const ps = `$root=${process.pid};$me=$PID;while($true){$p=Get-CimInstance Win32_Process;$by=@{};foreach($x in $p){$by[[int]$x.ParentProcessId]+=,$x};$seenp=@{};$q=New-Object System.Collections.Queue;$q.Enqueue($root);$out=@();` +
    `while($q.Count){$c=$q.Dequeue();foreach($k in $by[[int]$c]){if($k.ProcessId -ne $me -and -not $seenp[$k.ProcessId]){$seenp[$k.ProcessId]=1;$q.Enqueue($k.ProcessId);$out+=[pscustomobject]@{i=[int]$k.ProcessId;pp=[int]$k.ParentProcessId;n=$k.Name;w=[int64]$k.WorkingSetSize;c=([int64]$k.KernelModeTime+[int64]$k.UserModeTime)}}}};` +
    `[Console]::Out.WriteLine((@{t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();p=@($out)}|ConvertTo-Json -Compress -Depth 4));Start-Sleep -Milliseconds ${sampleMs}}`;
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const samples = [];
  let carry = '';
  child.stdout.on('data', d => {
    carry += d; const lines = carry.split('\n'); carry = lines.pop();
    for (const line of lines) { try { const s = JSON.parse(line); s.p = [].concat(s.p ?? []); samples.push({ ...s, studio: process.memoryUsage(), cpuStudio: process.cpuUsage() }); } catch { /* ligne partielle */ } }
  });
  return { samples, stop: () => child.kill() };
}

const classify = (proc, byId) => {
  let top = proc; while (byId.has(top.pp) && top.pp !== process.pid) top = byId.get(top.pp);
  if (/claude/i.test(top.n)) return /^node/i.test(proc.n) && proc !== top ? 'mcp' : 'runner';
  if (/chrome|chromium|headless|msedge/i.test(proc.n) || /chrome|chromium|headless|msedge/i.test(top.n)) return 'chromium';
  return 'driver';
};
export const summarize = sample => {
  const byId = new Map(sample.p.map(x => [x.i, x]));
  const out = { chromium: 0, runner: 0, mcp: 0, driver: 0, count: { chromium: 0, runner: 0, mcp: 0, driver: 0 }, cpu: { chromium: 0, runner: 0, mcp: 0, driver: 0 } };
  for (const proc of sample.p) { const k = classify(proc, byId); out[k] += proc.w; out.count[k]++; out.cpu[k] += proc.c; }
  out.studio = sample.studio.rss; out.heapUsed = sample.studio.heapUsed; out.total = out.chromium + out.runner + out.mcp + out.driver + out.studio; return out;
};
const mb = n => Math.round(n / 1048576);
// Résumé chiffré d'une fenêtre [from, +∞[ : pics de mémoire, CPU en cœurs occupés, processus, état après fermeture.
export function consumption(samples, from, afterClose) {
  const rows = samples.filter(s => s.t >= from).map(s => ({ t: s.t, ...summarize(s) }));
  const peak = key => Math.max(0, ...rows.map(s => s[key]));
  const cpu = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i], dt = (b.t - a.t) / 1000; if (dt <= 0 || b.t < from) continue;
    const sa = summarize(a), sb = summarize(b), row = {};
    for (const k of ['chromium', 'runner', 'mcp', 'driver']) row[k] = Math.max(0, (sb.cpu[k] - sa.cpu[k]) / 1e7 / dt);
    row.studio = (b.cpuStudio.user + b.cpuStudio.system - a.cpuStudio.user - a.cpuStudio.system) / 1e6 / dt; cpu.push(row);
  }
  const sum = r => r.chromium + r.runner + r.mcp + r.driver + r.studio;
  const peakCpu = k => +Math.max(0, ...cpu.map(r => r[k])).toFixed(2);
  return {
    pic_Mo: { studio: mb(peak('studio')), chromium: mb(peak('chromium')), runners: mb(peak('runner')), mcp: mb(peak('mcp')), pilotePlaywright: mb(peak('driver')), total: mb(peak('total')), heapStudio: mb(peak('heapUsed')) },
    processusAuPic: { chromium: Math.max(0, ...rows.map(s => s.count.chromium)), runners: Math.max(0, ...rows.map(s => s.count.runner)), mcp: Math.max(0, ...rows.map(s => s.count.mcp)) },
    cpuPic_coeurs: { studio: peakCpu('studio'), chromium: peakCpu('chromium'), runners: peakCpu('runner'), mcp: peakCpu('mcp'), total: +Math.max(0, ...cpu.map(sum)).toFixed(2), coeursMachine: CORES },
    cpuMoyen_coeurs: +(cpu.length ? cpu.reduce((s, r) => s + sum(r), 0) / cpu.length : 0).toFixed(2),
    apresFermetureMo: afterClose && { studio: mb(afterClose.studio), chromium: mb(afterClose.chromium), runners: mb(afterClose.runner), total: mb(afterClose.total), processus: afterClose.count },
    note: 'Mémoire Windows = working set (pages partagées comptées plusieurs fois : borne haute). CPU = cœurs occupés (1,0 = un cœur plein).'
  };
}
