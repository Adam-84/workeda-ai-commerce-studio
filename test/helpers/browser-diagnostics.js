// Instrumentation des tests Chromium (phase 13.8 ter) : enregistre une chronologie légère pendant le test, et produit un rapport COMPLET si — et seulement si — il échoue.
// Elle n'ajoute aucun délai, ne relance rien, ne modifie aucune assertion et n'attrape rien : l'erreur d'origine est toujours relancée telle quelle.
// Sur un test qui réussit, seules deux lignes t.diagnostic sont émises (durée, marge avant l'expiration d'inactivité de chaque session).
// Le rapport d'échec est écrit hors du dépôt (ARCHIPEL_TEST_DIAG_DIR, sinon <tmp>/archipel-test-diagnostics) : il contient des chemins locaux, il ne se commite pas.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, freemem, hostname, loadavg, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const clip = (value, max = 400) => (typeof value === 'string' && value.length > max ? value.slice(0, max) + '…' : value);

function cpuSnapshot() {
  const total = cpus().reduce((acc, c) => { for (const [k, v] of Object.entries(c.times)) acc[k] = (acc[k] ?? 0) + v; return acc; }, {});
  return { cores: cpus().length, times: total, loadavg: loadavg() };
}

// Processus Chromium et Node vivants au moment de l'échec : permet de voir des Chromium orphelins ou d'autres fichiers de test qui tournent en même temps.
async function processes() {
  try {
    if (process.platform === 'win32') {
      const script = "Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'chrome.exe','chromium.exe','node.exe','msedge.exe' } | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,CreationDate,CommandLine | ConvertTo-Json -Compress";
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      const rows = [].concat(stdout.trim() ? JSON.parse(stdout) : []);
      return rows.map(r => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name, rssMb: Math.round((r.WorkingSetSize ?? 0) / 1048576), created: r.CreationDate, role: /--type=(\w[\w-]*)/.exec(r.CommandLine ?? '')?.[1] ?? (r.Name === 'node.exe' ? (/--test|\.test\.js/.test(r.CommandLine ?? '') ? 'node-test' : 'node') : 'browser'), cmd: clip(r.CommandLine ?? '', 260) }));
    }
    const { stdout } = await run('ps', ['-eo', 'pid,ppid,rss,etimes,comm,args', '--no-headers'], { timeout: 5000 });
    return stdout.split('\n').filter(line => /chrom|node/.test(line)).map(line => clip(line.trim(), 300));
  } catch (error) { return { unavailable: String(error.message ?? error) }; }
}

export function instrumentEngine(t, engine, { name = 'test', idleMs: initialIdleMs = null } = {}) {
  let idleMs = initialIdleMs; // suit un éventuel engine.configure({ idleMs })
  const started = Date.now();
  const steps = [];                 // chronologie : { t, op, action, id, ms, ok, status, message }
  const lastTouch = new Map();      // id de session → dernier instant où une commande lui a été envoyée
  const marks = [];
  const at = () => Date.now() - started;
  const names = new Map();          // id de session → profil
  // Le moteur ne prolonge l'inactivité que pour une commande qui AGIT : une lecture (inspect, tabs, metrics…) ne remet pas le compteur à zéro (browser-engine.js, « touched »).
  // On suit donc, par session, la fin de la dernière commande qui agit ; la marge d'une commande = idleMs − (son début − cette fin). Négative : le moteur avait déjà fermé la session.
  const reads = new Set(['tabs', 'inspect', 'screenshot', 'metrics', 'observe', 'wait', 'focus', 'status']);
  const lastAct = new Map(), minMargin = {};
  const record = (op, args, begun, error) => {
    const profile = args.id ? names.get(args.id) ?? null : null;
    if (args.id && idleMs !== null && lastAct.has(args.id) && op === 'command' && args.action !== 'status') {
      const margin = idleMs - (begun - lastAct.get(args.id));
      minMargin[profile ?? args.id] = Math.min(minMargin[profile ?? args.id] ?? Infinity, margin);
    }
    if (args.id && !reads.has(args.action) && !error) lastAct.set(args.id, Date.now());
    const entry = { t: begun - started, ms: Date.now() - begun, op, action: args.action ?? null, id: args.id ?? null, profile, ok: !error };
    if (error) { entry.status = error.status ?? null; entry.name = error.name; entry.message = clip(String(error.message ?? error), 500); }
    steps.push(entry);
    if (args.id) lastTouch.set(args.id, Date.now());
  };
  const wrap = (op, fn, pick = (a) => a[0] ?? {}) => (...args) => {
    const begun = Date.now(), info = pick(args);
    if (info.id) lastTouch.set(info.id, begun);
    let out;
    try { out = fn(...args); } catch (error) { record(op, info, begun, error); throw error; }
    return out && typeof out.then === 'function' ? out.then(v => { record(op, info, begun); return v; }, error => { record(op, info, begun, error); throw error; }) : (record(op, info, begun), out);
  };
  const watched = {
    request: (input) => { const begun = Date.now(); let out; try { out = engine.request(input); } catch (error) { record('request', { action: input?.profile }, begun, error); throw error; } names.set(out.id, input.profile); lastTouch.set(out.id, Date.now()); record('request', { action: input.profile, id: out.id }, begun); return out; },
    command: wrap('command', (data, ...rest) => engine.command(data, ...rest)),
    ownerCommand: wrap('ownerCommand', (data, ...rest) => engine.ownerCommand(data, ...rest)),
    overview: () => engine.overview(),
    configure: (input) => { marks.push({ t: Date.now() - started, label: 'configure ' + JSON.stringify(input) }); if (input?.idleMs) idleMs = input.idleMs; return engine.configure(input); },
    close: () => engine.close(),
    get raw() { return engine; }
  };
  const mark = (label) => { marks.push({ t: at(), label }); };

  // Marge d'inactivité : temps restant avant que le moteur ferme la session faute de commande (idleMs). Une marge proche de zéro, ou négative, désigne la course.
  const margins = () => Object.fromEntries([...lastTouch].map(([id, last]) => [names.get(id) ?? id, idleMs === null ? null : idleMs - (Date.now() - last)]));

  // Plus longue période sans commande pour chaque session, mesurée entre la fin d'une commande et le début de la suivante (la session est « au repos » entre les deux).
  // Une valeur proche de idleMs signale que le test frôle l'expiration d'inactivité du moteur.
  const silence = () => {
    const worst = {}, endOf = {};
    for (const s of steps) {
      if (!s.id) continue;
      const key = s.profile ?? s.id;
      if (endOf[key] !== undefined) worst[key] = Math.max(worst[key] ?? 0, s.t - endOf[key]);
      endOf[key] = s.t + s.ms;
    }
    return worst;
  };

  async function report(error) {
    const view = (() => { try { return engine.overview(); } catch (e) { return { unavailable: String(e.message) }; } })();
    const sessions = view.sessions ?? [];
    return {
      test: name, failedAt: at(), host: hostname(), node: process.version, platform: process.platform,
      error: { name: error?.name, message: String(error?.message ?? error), code: error?.code ?? null, status: error?.status ?? null, stack: String(error?.stack ?? ''), actual: clip(JSON.stringify(error?.actual ?? null) ?? '', 300), expected: clip(JSON.stringify(error?.expected ?? null) ?? '', 300) },
      lastSteps: steps.slice(-12), marks,
      idleMs, idleMarginsMs: margins(), maxSilenceMsBySession: silence(), minIdleMarginMsAtUse: minMargin,
      sessions: sessions.map(s => ({ profile: s.profile, id: s.id, state: s.state, control: s.control, mode: s.mode, waiting: s.waiting, tabs: s.tabs.length, events: s.events.slice(0, 12).map(e => ({ ago: Date.now() - e.at, action: e.action, actor: e.actor })) })),
      queue: sessions.filter(s => s.state === 'queued').map(s => ({ profile: s.profile, waiting: s.waiting, priority: s.priority })),
      engine: view.engine ?? null, quarantined: view.quarantined ?? null,
      closedSessions: (view.history ?? []).slice(0, 10).map(h => ({ profile: h.profile, state: h.state, mode: h.mode, livedMs: h.ended - h.started, endedAgoMs: Date.now() - h.ended, lastEvents: h.events.slice(0, 8).map(e => ({ action: e.action, actor: e.actor })) })),
      resources: { freeMb: Math.round(freemem() / 1048576), totalMb: Math.round(totalmem() / 1048576), cpu: cpuSnapshot(), nodeMemoryMb: Object.fromEntries(Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 1048576)])), cpuUsageMs: { user: Math.round(process.cpuUsage().user / 1000), system: Math.round(process.cpuUsage().system / 1000) }, uptimeS: Math.round(process.uptime()) },
      processes: await processes(),
      timeline: steps
    };
  }

  // Enveloppe le corps du test : écrit le rapport en cas d'échec, puis relance l'erreur INCHANGÉE.
  async function guard(body) {
    try {
      const out = await body(watched, mark);
      t.diagnostic(JSON.stringify({ test: name, totalMs: at(), commands: steps.length, maxSilenceMsBySession: silence(), minIdleMarginMsAtUse: minMargin, slowestCommandMs: steps.reduce((m, s) => Math.max(m, s.ms), 0) }));
      return out;
    } catch (error) {
      let file = null;
      try {
        const dir = process.env.ARCHIPEL_TEST_DIAG_DIR || join(tmpdir(), 'archipel-test-diagnostics');
        mkdirSync(dir, { recursive: true });
        file = join(dir, `${name.replace(/\W+/g, '-')}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.json`);
        writeFileSync(file, JSON.stringify(await report(error), null, 2));
        t.diagnostic('rapport d’échec : ' + file);
        console.error('[diagnostic] rapport d’échec écrit : ' + file);
      } catch (writeError) { console.error('[diagnostic] rapport impossible : ' + writeError.message); }
      throw error;
    }
  }
  return { engine: watched, mark, guard, margins };
}
