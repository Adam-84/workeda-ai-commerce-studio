// Arrêt progressif puis forcé de l'arbre de processus d'UNE exécution Archipel (le processus « claude » et ses descendants : serveur MCP, etc.).
// Garanties :
//  - seuls le processus enfant donné et ses descendants relevés AU MOMENT de l'arrêt sont visés ; aucun autre processus (sessions personnelles Claude Code
//    ou Codex, Studio lui-même, son parent) n'est jamais signalé ;
//  - étape 1 « progressive » (SIGTERM ; sous Windows, Node ne peut pas envoyer de signal doux : le processus racine est terminé, les descendants reçoivent
//    « taskkill » sans /F), attente bornée ; étape 2 « forcée » (SIGKILL ; « taskkill /F /T »), attente bornée ;
//  - les processus encore vivants après les deux étapes sont rapportés (« residual »), jamais passés sous silence.
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

export const STOP_TIMINGS = Object.freeze({ graceMs: 3000, forceMs: 5000, pollMs: 100 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Un processus « zombie » (déjà terminé, pas encore récolté) est considéré comme mort.
export function isAlive(pid, { platform = process.platform, read = (path) => readFileSync(path, 'utf8') } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'linux') {
    try { const stat = read(`/proc/${pid}/stat`); return stat.slice(stat.lastIndexOf(')') + 2).charAt(0) !== 'Z'; } catch { /* repli ci-dessous */ }
  }
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 10_000, maxBuffer: 4_000_000 }, (error, stdout) => resolve({ error, stdout: String(stdout ?? '') }));
});

// Descendants (enfants, petits-enfants…) d'un processus, d'après la table des processus du système. Échec → liste vide (l'appelant le signale).
export async function listDescendants(rootPid, { platform = process.platform, exec = run } = {}) {
  if (platform === 'linux') {
    const snapshot = await processTable({ platform });
    return snapshot.ok ? { pids: descendantsIn(snapshot.table, rootPid, 200), error: null } : { pids: [], error: snapshot.error };
  }
  const table = platform === 'win32'
    ? await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" }'])
    : await exec('ps', ['-Ao', 'pid=,ppid=']);
  if (table.error && !table.stdout) return { pids: [], error: String(table.error.message ?? table.error).slice(0, 200) };
  const children = new Map(), started = new Map(), links = [];
  for (const line of table.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/.exec(line);
    if (!m) continue;
    const [pid, parent] = [Number(m[1]), Number(m[2])];
    if (m[3]) started.set(pid, BigInt(m[3]));
    links.push([pid, parent]);
  }
  // Windows ne met pas à jour le parent d'un processus orphelin et réutilise les numéros : un « enfant » plus ancien que son parent n'en est pas un.
  for (const [pid, parent] of links) {
    if (started.has(pid) && started.has(parent) && started.get(pid) < started.get(parent)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const out = [], queue = [rootPid], seen = new Set([rootPid]);
  while (queue.length && out.length < 200) {
    for (const pid of children.get(queue.shift()) ?? []) if (!seen.has(pid)) { seen.add(pid); out.push(pid); queue.push(pid); }
  }
  return { pids: out, error: null };
}

// Jamais le Studio, son parent (le shell ou l'application qui l'a lancé), ni un identifiant système.
export const protectedPid = (pid, extra = []) => !Number.isInteger(pid) || pid <= 4 || pid === process.pid || pid === process.ppid || extra.includes(pid);

// Signal vers un processus dont Archipel a PROUVÉ l'identité (registre durable, voir process-registry.js) mais dont il n'a plus l'objet « child ».
// Sous Windows, « tree: false » (défaut) n'emploie pas « /T » : les liens de parenté ne sont pas mis à jour par le système et un numéro réutilisé pourrait
// désigner des enfants étrangers ; chaque processus de la liste vérifiée est visé individuellement.
export function signalPid(pid, level, { platform = process.platform, tree = false, run: exec = execFile, extraProtected = [] } = {}) {
  if (protectedPid(pid, extraProtected)) throw Object.assign(new Error('processus protégé'), { code: 'EPROTECTED' });
  if (platform === 'win32') {
    exec('taskkill', level === 'KILL' ? ['/PID', String(pid), '/F', ...(tree ? ['/T'] : [])] : ['/PID', String(pid)], { windowsHide: true }, () => {});
    return;
  }
  process.kill(pid, level === 'KILL' ? 'SIGKILL' : 'SIGTERM');
}

// Table des processus : numéro → { ppid, start, name }. « start » est l'heure RÉELLE de départ du processus (FileTime sous Windows, « starttime » de /proc sous Linux,
// date de départ de « ps » ailleurs) : deux processus qui ont successivement porté le même numéro ont deux heures de départ différentes.
const normalName = (value) => String(value ?? '').trim().replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
export async function processTable({ platform = process.platform, exec = run, readdir = (dir) => readdirSync(dir), read = (path) => readFileSync(path, 'utf8') } = {}) {
  const table = new Map();
  if (platform === 'win32') {
    const out = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CreationDate.ToFileTimeUtc())|$($_.Name)" } }']);
    if (out.error && !out.stdout) return { ok: false, error: String(out.error.message ?? out.error).slice(0, 200) };
    for (const line of out.stdout.split(/\r?\n/)) {
      const m = /^(\d+)\|(\d+)\|(\d+)\|(.+)$/.exec(line.trim());
      if (m) table.set(Number(m[1]), { ppid: Number(m[2]), start: m[3], name: normalName(m[4]) });
    }
  } else if (platform === 'linux') {
    let names;
    try { names = readdir('/proc'); } catch (error) { return { ok: false, error: String(error.message ?? error).slice(0, 200) }; }
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      let stat; try { stat = read(`/proc/${name}/stat`); } catch { continue; } // processus disparu entre-temps
      const open = stat.indexOf('('), close = stat.lastIndexOf(')');
      if (open < 0 || close < open) continue;
      const rest = stat.slice(close + 2).split(' ');
      if (rest[0] === 'Z' || rest[0] === 'X') continue; // zombie : déjà mort
      const ppid = Number(rest[1]), start = rest[19];
      if (Number.isInteger(ppid) && /^\d+$/.test(start ?? '')) table.set(Number(name), { ppid, start, name: normalName(stat.slice(open + 1, close)) });
    }
  } else {
    const out = await exec('ps', ['-Ao', 'pid=,ppid=,lstart=,comm=']);
    if (out.error && !out.stdout) return { ok: false, error: String(out.error.message ?? out.error).slice(0, 200) };
    for (const line of out.stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/.exec(line);
      if (m) table.set(Number(m[1]), { ppid: Number(m[2]), start: m[3].replace(/\s+/g, ' '), name: normalName(m[4]) });
    }
  }
  return { ok: true, table };
}

// Descendants d'un processus d'après une table (un processus plus ancien que son « parent » n'en est pas un : numéro de parent réutilisé).
export function descendantsIn(table, rootPid, limit = 500) {
  const older = (child, parent) => /^\d+$/.test(child.start) && /^\d+$/.test(parent.start) && BigInt(child.start) < BigInt(parent.start);
  const children = new Map();
  for (const [pid, info] of table) {
    const parent = table.get(info.ppid);
    if (!parent || pid === info.ppid || older(info, parent)) continue;
    if (!children.has(info.ppid)) children.set(info.ppid, []);
    children.get(info.ppid).push(pid);
  }
  const out = [], queue = [rootPid], seen = new Set([rootPid]);
  while (queue.length && out.length < limit) for (const pid of children.get(queue.shift()) ?? []) if (!seen.has(pid)) { seen.add(pid); out.push(pid); queue.push(pid); }
  return out;
}

function defaultSignal(pid, level, { platform = process.platform, child = null } = {}) {
  const own = child && pid === child.pid && typeof child.kill === 'function';
  if (platform === 'win32') {
    if (own && level === 'TERM') { child.kill(); return; }
    execFile('taskkill', level === 'KILL' ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid)], { windowsHide: true }, () => {});
    return;
  }
  if (own) { child.kill(level === 'KILL' ? 'SIGKILL' : 'SIGTERM'); return; }
  process.kill(pid, level === 'KILL' ? 'SIGKILL' : 'SIGTERM');
}

// child : processus enfant lancé par Archipel (objet de child_process, ou équivalent simulé dans les tests).
export async function terminateTree(child, options = {}) {
  const { graceMs, forceMs, pollMs } = { ...STOP_TIMINGS, ...options };
  const alive = options.alive ?? ((pid) => isAlive(pid));
  const describe = options.listDescendants ?? ((pid) => listDescendants(pid));
  const send = options.signal ?? ((pid, level) => defaultSignal(pid, level, { child }));
  const rootPid = Number.isInteger(child?.pid) ? child.pid : null;
  const report = { pid: rootPid, pids: [], graceful: false, forced: [], residual: [], errors: [], stopped: false };
  let closed = child?.exitCode != null || child?.signalCode != null;
  child?.once?.('close', () => { closed = true; });
  const guard = (fn, label) => { try { fn(); } catch (error) { if (error?.code !== 'ESRCH') report.errors.push(`${label} : ${String(error?.message ?? error).slice(0, 120)}`); } };

  const known = new Set();
  const refresh = async () => {
    if (rootPid === null) return;
    const listed = await describe(rootPid);
    if (listed.error) report.errors.push(`liste des processus enfants : ${listed.error}`);
    for (const pid of listed.pids) if (!protectedPid(pid)) known.add(pid);
  };
  if (rootPid !== null && !protectedPid(rootPid)) known.add(rootPid);
  await refresh();
  report.pids = [...known];

  const down = () => closed && [...known].every((pid) => !alive(pid));
  const wait = async (ms) => { const end = Date.now() + ms; while (!down() && Date.now() < end) await sleep(pollMs); return down(); };

  // Étape 1 : progressive.
  for (const pid of [...known].reverse()) guard(() => send(pid, 'TERM'), `arrêt de ${pid}`);
  if (rootPid === null) guard(() => child?.kill?.('SIGTERM'), 'arrêt du processus');
  if (await wait(graceMs)) { report.graceful = true; report.stopped = true; return report; }

  // Étape 2 : forcée (processus apparus entre-temps inclus, s'ils descendent encore du processus racine).
  if (alive(rootPid ?? -1)) { await refresh(); report.pids = [...known]; }
  for (const pid of [...known].filter((p) => alive(p)).reverse()) { report.forced.push(pid); guard(() => send(pid, 'KILL'), `arrêt forcé de ${pid}`); }
  if (rootPid === null) { report.forced.push(null); guard(() => child?.kill?.('SIGKILL'), 'arrêt forcé du processus'); }
  const ok = await wait(forceMs);
  report.stopped = ok;
  report.residual = ok ? [] : [...known].filter((pid) => alive(pid));
  if (!ok && rootPid === null && !closed) report.residual.push(null); // processus simulé ou sans identifiant : aucune confirmation de fin
  if (!ok && rootPid !== null && !closed && !report.residual.includes(rootPid)) report.residual.push(rootPid);
  return report;
}
