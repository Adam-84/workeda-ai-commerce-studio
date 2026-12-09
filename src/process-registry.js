// Phase 14.0 — P1 : registre durable des processus lancés par Archipel et récupération après un plantage brutal du Studio.
//
// Problème : les numéros de processus des exécutions (« claude », son serveur MCP, Chromium) n'étaient gardés qu'en mémoire. Si le Studio plante, ces processus
// continuent de tourner, sans maître. Ce module les enregistre sur disque et, au redémarrage suivant, retrouve et arrête UNIQUEMENT ceux dont Archipel PROUVE la propriété.
//
// Preuve de propriété (jamais le numéro seul, que le système réutilise) : numéro + HEURE RÉELLE de départ du processus + nom du programme, relevés par Archipel
// au moment du lancement. Un autre processus qui reprend le même numéro a une autre heure de départ. En cas de doute (heure inconnue, table des processus
// illisible, registre corrompu), le processus est SIGNALÉ « non identifié » et jamais terminé. Sont aussi protégés : le Studio lui-même, son parent, les numéros
// système, un Studio encore vivant (autre instance) et tout enregistrement d'avant un redémarrage de la machine.
//
// Mécanismes étudiés (voir docs/RAPPORT-PHASE-14-0.md) : groupes de processus (inutilisables sous Windows, et ils élargiraient la portée d'un signal), Job Objects
// Windows (aucune API Node : il faudrait un module natif), cgroups Linux (droits et systemd requis, non disponibles dans un Docker non privilégié). Retenu : identité
// (numéro, heure de départ, nom) + relevé périodique des descendants, vérifiée à la récupération ; la preuve dans le conteneur de production reste le prérequis P4.
//
// Rien de secret n'est écrit : ni jeton, ni cookie, ni environnement, ni contenu de prompt, ni ligne de commande. Seuls des champs listés ci-dessous sont recopiés.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { STOP_TIMINGS, descendantsIn, isAlive, processTable, protectedPid, signalPid } from './process-control.js';
import { LAUNCH_ARG, LAUNCH_ENV, hasLaunchEnv, ownPerimeter, proveLaunch, readProofs, startMsOf } from './process-identity.js';

const SCHEMA = 1;
const KINDS = new Set(['task', 'reply', 'chromium', 'proxy', 'sandbox']);
const STATES = new Set(['running', 'residual', 'intent']);
const LAUNCH_ID = /^[0-9a-f]{16,32}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const ARCHIPEL_DIR = /^archipel-(run|mcp)-[A-Za-z0-9_-]{4,16}$/; // dossiers temporaires créés par Archipel (cwd d'une exécution, configuration MCP)
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const text = (value, max = 120) => (typeof value === 'string' && value ? value.slice(0, max) : null);
const pidOf = (value) => (Number.isInteger(value) && value > 0 && value < 2 ** 31 ? value : null);
const checksum = (entry) => { const { checksum: _omit, ...rest } = entry; return createHash('sha256').update(JSON.stringify(rest)).digest('hex'); };
const fileId = (value) => (typeof value === 'string' && SAFE_ID.test(value) ? value : `r-${createHash('sha256').update(String(value)).digest('hex').slice(0, 24)}`);

function readBoot() {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; } // Linux ; ailleurs, les heures de départ absolues suffisent
}

function validProc(p) { return p && typeof p === 'object' && pidOf(p.pid) && (p.start === null || typeof p.start === 'string') && (p.name === null || typeof p.name === 'string') && (p.beacon === undefined || p.beacon === null || LAUNCH_ID.test(String(p.beacon))); }
// Une intention de lancement (état « intent ») et une entrée distante (service dans un autre conteneur) n'ont PAS de numéro de processus local : `root.pid` y est nul, ce qui interdit
// toute confusion avec un processus de cette machine.
const validRoot = (e) => (e.state === 'intent' || e.remote ? Boolean(e.root) && e.root.pid === null : validProc(e.root));
const validIntent = (i) => Boolean(i) && typeof i === 'object' && LAUNCH_ID.test(String(i.launchId)) && Number.isFinite(i.intentAt) && (i.uid === null || typeof i.uid === 'string') && Boolean(i.perimeter) && typeof i.perimeter === 'object';
function validEntry(e, expectedId) {
  return Boolean(e) && typeof e === 'object' && e.v === SCHEMA && e.id === expectedId && SAFE_ID.test(e.id) && KINDS.has(e.kind) && STATES.has(e.state)
    && (e.state !== 'intent' || validIntent(e.intent)) && (!e.remote || (typeof e.remote === 'object' && e.state === 'running'))
    && validRoot(e) && Array.isArray(e.descendants) && e.descendants.length <= 500 && e.descendants.every(validProc)
    && e.studio && pidOf(e.studio.pid) && (e.studio.start === null || typeof e.studio.start === 'string')
    && Array.isArray(e.dirs) && e.dirs.every((d) => typeof d === 'string') && typeof e.checksum === 'string' && e.checksum === checksum(e);
}

export function createProcessRegistry({
  dir, table = processTable, alive = (pid) => isAlive(pid), signal: injectedSignal = null,
  identity = null, boot = undefined, tmpRoot = tmpdir(), refreshMs = 10_000, stop = {}, rename = renameSync, now = () => new Date(), finishWaitMs = 5000,
  // Preuves du noyau (Linux : /proc). Injectable pour les tests ; hors Linux, aucune preuve n'est possible et un lancement non abouti reste « non identifié » (jamais terminé).
  kernel = { supported: process.platform === 'linux', proofs: (pid) => readProofs(pid), envHas: (pid, id) => hasLaunchEnv(pid, id), startMs: (ticks) => startMsOf(ticks), own: () => ownPerimeter() }
} = {}) {
  if (!dir) throw new Error('Dossier du registre requis.');
  const timings = { ...STOP_TIMINGS, ...stop };
  const bootId = boot === undefined ? readBoot() : boot;
  const signal = (pid, level) => (injectedSignal ?? ((p, l) => signalPid(p, l, { extraProtected: [own?.pid] })))(pid, level);
  const live = new Map(); // entrées gérées par CE processus du Studio : id → entrée
  const pending = new Set();
  let own = identity ? { pid: identity.pid, start: identity.start ?? null } : null, writeErrors = 0, lastWriteError = null, lastRecovery = null, timer = null, closed = false;
  const track = (promise) => { pending.add(promise); promise.finally(() => pending.delete(promise)).catch(() => {}); return promise; };
  const ready = (async () => {
    if (own) return;
    own = { pid: process.pid, start: null };
    const t = await table(); // ignore une table indisponible : l'identité du Studio reste « inconnue » (jamais présumée)
    if (t.ok) own.start = t.table.get(process.pid)?.start ?? null;
  })();
  const pathOf = (id) => join(dir, `${id}.json`);

  // ---- écriture atomique : fichier temporaire, fsync, copie de la version précédente valide, renommage ----------------------------------------------
  function write(entry) {
    entry.updatedAt = now().toISOString();
    entry.checksum = checksum(entry);
    const file = pathOf(entry.id), tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const fd = openSync(tmp, 'w', 0o600);
      try { writeSync(fd, JSON.stringify(entry)); fsyncSync(fd); } finally { closeSync(fd); }
      if (existsSync(file)) { const previous = parse(file, entry.id); if (previous.entry) { try { copyFileSync(file, `${file}.bak`); } catch { /* la sauvegarde est facultative */ } } }
      let attempt = 0;
      for (;;) { try { rename(tmp, file); break; } catch (error) { if (++attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt); } }
      if (process.platform === 'linux') {
        const parent = openSync(dir, 'r');
        try { fsyncSync(parent); } finally { closeSync(parent); }
      }
      return true;
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* sans conséquence */ }
      writeErrors += 1; lastWriteError = String(error?.message ?? error).slice(0, 160);
      return false;
    }
  }
  const forget = (id) => { for (const suffix of ['', '.bak']) { try { rmSync(`${pathOf(id)}${suffix}`, { force: true }); } catch { /* déjà absent */ } } live.delete(id); };

  function parse(file, id) {
    let raw;
    try { raw = readFileSync(file, 'utf8'); } catch (error) { return { error: error.code === 'ENOENT' ? 'absent' : 'illisible' }; }
    try {
      const entry = JSON.parse(raw);
      return validEntry(entry, id) ? { entry } : { error: 'invalide (champs ou somme de contrôle)' };
    } catch { return { error: 'illisible (JSON incomplet)' }; }
  }

  // ---- enregistrement ---------------------------------------------------------------------------------------------------------------------------
  const safeDir = (path) => { try { const p = resolve(String(path)); return dirname(p) === resolve(tmpRoot) && ARCHIPEL_DIR.test(basename(p)) ? p : null; } catch { return null; } };
  function open({ id, kind, runId = null, taskId = null, agentId = null, missionId = null, pid, dirs = [], mode = null, launchId = null }) {
    const root = pidOf(pid);
    if (!root || closed) return Promise.resolve(null);
    const entry = live.get(id) ?? {
      v: SCHEMA, id, kind, runId: text(runId), taskId: text(taskId), agentId: text(agentId), missionId: text(missionId), mode: text(mode, 20), state: 'running', boot: bootId,
      studio: { pid: own?.pid ?? process.pid, start: own?.start ?? null }, spawnedAt: now().toISOString(), updatedAt: null,
      root: { pid: root, start: null, name: null, ...(launchId && LAUNCH_ID.test(String(launchId)) ? { beacon: String(launchId) } : {}) }, descendants: [], dirs: [], checksum: ''
    };
    for (const d of dirs) { const ok = safeDir(d); if (ok && !entry.dirs.includes(ok)) entry.dirs.push(ok); }
    live.set(id, entry);
    write(entry);
    ensureTimer();
    return track(identify(entry, launchId));
  }
  async function identify(entry, launchId) {
    await ready;
    if (entry.studio.start === null && own?.start) entry.studio.start = own.start;
    const t = await table();
    if (t.ok) {
      const rec = t.table.get(entry.root.pid);
      if (rec) { entry.root.start = rec.start; entry.root.name = rec.name; entry.descendants = collect(t.table, entry); }
    }
    if (live.get(entry.id) === entry && write(entry) && entry.root.start && entry.root.name && launchId) {
      const confirmed = parse(pathOf(entry.id), entry.id).entry;
      if (confirmed?.root.start === entry.root.start && confirmed.root.pid === entry.root.pid) settleIntent(launchId);
    }
    return entry;
  }
  const register = (input) => open({ ...input, id: fileId(input.runId), kind: input.kind === 'reply' ? 'reply' : 'task' });
  const attach = (input) => open({ ...input, id: fileId(input.id ?? `chromium-${input.pid}`), kind: 'chromium' });

  // Inscription VÉRIFIÉE (Phase 14.2, condition C2) : contrairement à register/attach (au mieux), le résultat dit si le processus est réellement connu du registre.
  // « ok » seulement si l'entrée est écrite, relue et valide, et si l'identité (heure de départ + nom) a été relevée. Sinon { ok:false, reason } : l'appelant DOIT refuser de démarrer.
  async function enroll({ id, kind = 'proxy', pid, mode = null, launchId = null }) {
    if (closed) return { ok: false, reason: 'registre fermé' };
    if (kind !== 'proxy' && kind !== 'chromium') return { ok: false, reason: 'type de processus non pris en charge pour une inscription vérifiée' };
    const key = fileId(id ?? `proxy-${pid}`), before = writeErrors;
    let entry;
    try { entry = await open({ id: key, kind, pid, mode, launchId }); } catch (error) { return { ok: false, reason: `inscription impossible : ${String(error?.message ?? error).slice(0, 120)}` }; }
    if (!entry) return { ok: false, reason: 'numéro de processus invalide' };
    if (writeErrors !== before) return { ok: false, reason: `écriture du registre en échec : ${lastWriteError ?? 'cause inconnue'}` };
    if (entry.root.start === null || !entry.root.name) return { ok: false, reason: 'identité du processus non relevée (heure de départ ou nom manquant)' };
    const back = parse(pathOf(key), key);
    if (!back.entry || back.entry.root.pid !== entry.root.pid || back.entry.root.start !== entry.root.start) return { ok: false, reason: `relecture du registre en échec (${back.error ?? 'entrée différente'})` };
    return { ok: true, id: key, pid: entry.root.pid };
  }


  // ---- intention de lancement (Phase 14.3, C1) ---------------------------------------------------------------------------------------------------------
  // À appeler AVANT la création du processus. Écrit durablement une intention (identifiant unique de lancement + périmètre du Studio : espace de noms PID, cgroup, utilisateur, heure), la relit,
  // et renvoie la balise à porter par le processus (argument de ligne de commande et/ou variable d'environnement). { ok:false } = NE PAS lancer.
  const intents = new Map();   // launchId → id du fichier
  const remotes = new Map();   // id → entrée (services d'autres conteneurs)
  // `supervised` : le navigateur sera créé par le superviseur d'un AUTRE conteneur (aucun processus local ne naît). Son intention en attente ne ferme pas la porte de sortie : un navigateur non inscrit ne
  // peut ni être attesté au proxy, ni être joint, et le superviseur le termine seul au bout du délai d'inscription ; fermer la porte à chaque lancement couperait aussi les autres sessions.
  function intend({ kind = 'chromium', runId = null, agentId = null, missionId = null, mode = null, dirs = [], supervised = false } = {}) {
    if (closed) return { ok: false, reason: 'registre fermé' };
    const launchId = randomBytes(12).toString('hex'), id = `i-${launchId}`, perimeter = kernel.own?.() ?? {};
    const entry = {
      v: SCHEMA, id, kind: KINDS.has(kind) ? kind : 'task', runId: text(runId), taskId: null, agentId: text(agentId), missionId: text(missionId), mode: text(mode, 20), state: 'intent', boot: bootId,
      studio: { pid: own?.pid ?? process.pid, start: own?.start ?? null }, spawnedAt: now().toISOString(), updatedAt: null, root: { pid: null, start: null, name: null }, descendants: [], dirs: [],
      intent: { launchId, intentAt: now().getTime(), uid: typeof perimeter.uid === 'string' ? perimeter.uid : null, perimeter: { pidns: perimeter.pidns ?? null, cgroup: perimeter.cgroup ?? null, supported: Boolean(perimeter.supported) } }, checksum: ''
    };
    for (const d of dirs) { const ok = safeDir(d); if (ok && !entry.dirs.includes(ok)) entry.dirs.push(ok); }
    const before = writeErrors;
    if (!write(entry) || writeErrors !== before) { noteFailure(id, `intention de lancement non écrite : ${lastWriteError ?? 'cause inconnue'}`); return { ok: false, reason: `intention de lancement non écrite : ${lastWriteError ?? 'cause inconnue'}` }; }
    const back = parse(pathOf(id), id);
    if (!back.entry || back.entry.intent?.launchId !== launchId) { noteFailure(id, 'intention de lancement non relue'); return { ok: false, reason: `relecture de l'intention en échec (${back.error ?? 'entrée différente'})` }; }
    intents.set(launchId, { id, kind: entry.kind, supervised: supervised === true });
    return { ok: true, launchId, id, arg: `${LAUNCH_ARG}${launchId}`, env: { [LAUNCH_ENV]: launchId } };
  }
  function settleIntent(launchId) { const id = intents.get(launchId)?.id; if (id) { forget(id); intents.delete(launchId); clearFailure(id); } }
  // Le lancement a échoué AVANT la création d'un processus : l'intention est retirée (rien n'a été lancé).
  const abandonIntent = (launchId) => settleIntent(launchId);

  // Inscription VÉRIFIÉE d'un service qui vit dans un AUTRE conteneur (proxy de sortie, superviseur du navigateur). Aucun numéro de processus local : `root.pid` est nul, donc la
  // récupération ne peut jamais viser un processus de cette machine. La sûreté de ce service ne dépend pas de la mémoire du Studio : il se ferme seul à la perte du bail.
  async function enrollRemote({ id, kind = 'proxy', identity } = {}) {
    if (closed) return { ok: false, reason: 'registre fermé' };
    if (!['proxy', 'sandbox'].includes(kind)) return { ok: false, reason: 'type de service non pris en charge' };
    const inst = identity?.instanceId;
    if (typeof inst !== 'string' || !/^[0-9a-f]{24}$/.test(inst) || !Number.isInteger(identity?.pid) || identity.pid < 1) return { ok: false, reason: 'identité du service invalide' };
    const key = fileId(id ?? `${kind}-remote`), before = writeErrors;
    const entry = {
      v: SCHEMA, id: key, kind, runId: null, taskId: null, agentId: null, missionId: null, mode: null, state: 'running', boot: bootId,
      studio: { pid: own?.pid ?? process.pid, start: own?.start ?? null }, spawnedAt: now().toISOString(), updatedAt: null, root: { pid: null, start: null, name: null }, descendants: [], dirs: [],
      remote: { instanceId: inst, pid: identity.pid, startedAt: text(identity.startedAt, 40), pidns: text(identity.perimeter?.pidns, 80), cgroup: text(identity.perimeter?.cgroup, 200), service: text(identity.service, 40) }, checksum: ''
    };
    await ready;
    if (entry.studio.start === null && own?.start) entry.studio.start = own.start;
    if (!write(entry) || writeErrors !== before) return { ok: false, reason: `écriture du registre en échec : ${lastWriteError ?? 'cause inconnue'}` };
    const back = parse(pathOf(key), key);
    if (!back.entry || back.entry.remote?.instanceId !== inst) return { ok: false, reason: `relecture du registre en échec (${back.error ?? 'entrée différente'})` };
    remotes.set(key, entry);
    return { ok: true, id: key, instanceId: inst };
  }
  const forgetRemote = (id) => { const key = fileId(id); remotes.delete(key); forget(key); };

  // Inscription VÉRIFIÉE d'un NAVIGATEUR qui vit dans le conteneur « Browser Sandbox » (Phase 14.3 bis). Le numéro de processus n'a de sens que dans l'espace de noms de ce conteneur : il est
  // consigné (diagnostic) mais jamais utilisé comme cible locale (root.pid nul). L'intention de lancement n'est retirée qu'APRÈS écriture ET relecture de l'identité complète.
  async function enrollBrowser({ launchId, instanceId, pid, start, mode = null } = {}) {
    if (closed) return { ok: false, reason: 'registre fermé' };
    if (typeof launchId !== 'string' || !LAUNCH_ID.test(launchId)) return { ok: false, reason: 'identifiant de lancement invalide' };
    if (typeof instanceId !== 'string' || !/^[0-9a-f]{24}$/.test(instanceId) || !Number.isInteger(pid) || pid < 1 || typeof start !== 'string' || !start) return { ok: false, reason: 'identité du navigateur incomplète' };
    if (!intents.has(launchId)) return { ok: false, reason: 'aucune intention de lancement durable pour ce navigateur' };
    const key = fileId(`browser-${launchId}`), before = writeErrors;
    const entry = {
      v: SCHEMA, id: key, kind: 'sandbox', runId: null, taskId: null, agentId: null, missionId: null, mode: text(mode, 20), state: 'running', boot: bootId,
      studio: { pid: own?.pid ?? process.pid, start: own?.start ?? null }, spawnedAt: now().toISOString(), updatedAt: null, root: { pid: null, start: null, name: null }, descendants: [], dirs: [],
      remote: { instanceId, pid, startedAt: text(start, 40), service: 'browser', launchId }, checksum: ''
    };
    await ready;
    if (entry.studio.start === null && own?.start) entry.studio.start = own.start;
    if (!write(entry) || writeErrors !== before) return { ok: false, reason: `écriture du registre en échec : ${lastWriteError ?? 'cause inconnue'}` };
    const back = parse(pathOf(key), key);
    if (!back.entry || back.entry.remote?.launchId !== launchId || back.entry.remote?.pid !== pid || back.entry.remote?.startedAt !== text(start, 40)) return { ok: false, reason: `relecture du registre en échec (${back.error ?? 'entrée différente'})` };
    remotes.set(key, entry);
    settleIntent(launchId);
    return { ok: true, id: key, launchId };
  }

  // Lancements dont l'inscription a échoué (Chromium : le moteur ne peut pas lire le numéro, le registre refuse…). Ils ferment la porte de sortie jusqu'à la fin du processus (clearFailure).
  const failures = new Map();
  let lastRegistrationError = null;
  function noteFailure(id, message) {
    lastRegistrationError = String(message ?? 'inscription impossible').slice(0, 160);
    failures.set(String(id).slice(0, 64), lastRegistrationError);
  }
  const clearFailure = (id) => failures.delete(String(id).slice(0, 64));
  function addDir(id, path) {
    const entry = live.get(fileId(id)), ok = safeDir(path);
    if (entry && ok && !entry.dirs.includes(ok)) { entry.dirs.push(ok); write(entry); }
  }

  // Descendants courants d'une racine vérifiée + descendants déjà enregistrés qui existent encore avec la même identité (orphelins dont le parent est mort).
  function collect(tbl, entry) {
    const verified = (p) => { const cur = tbl.get(p.pid); return Boolean(cur) && p.start !== null && cur.start === p.start && (p.name === null || cur.name === p.name); };
    const found = new Map();
    const roots = [entry.root, ...entry.descendants].filter(verified);
    for (const r of roots) for (const pid of descendantsIn(tbl, r.pid)) { const cur = tbl.get(pid); if (cur) found.set(pid, { pid, start: cur.start, name: cur.name }); }
    for (const d of entry.descendants) if (verified(d) && !found.has(d.pid)) found.set(d.pid, d);
    found.delete(entry.root.pid);
    return [...found.values()].filter((p) => !protectedPid(p.pid, [own?.pid])).slice(0, 500);
  }
  async function refresh() {
    if (!live.size) return;
    const t = await table();
    if (!t.ok) return;
    for (const entry of live.values()) {
      const next = collect(t.table, entry), same = JSON.stringify(next) === JSON.stringify(entry.descendants);
      if (!same) { entry.descendants = next; write(entry); }
    }
  }
  function ensureTimer() {
    if (timer || !refreshMs || closed) return;
    timer = setInterval(() => { void track(refresh()).catch(() => {}); }, refreshMs); timer.unref?.();
  }

  // Fin d'exécution : l'entrée n'est retirée que si TOUS les processus enregistrés sont morts ; sinon elle reste (état « residual ») pour la récupération.
  function finish(id, { waitMs = finishWaitMs, pollMs = 100 } = {}) {
    const key = fileId(id), entry = live.get(key);
    if (!entry) return Promise.resolve(false);
    return track((async () => {
      const pids = () => [entry.root.pid, ...entry.descendants.map((d) => d.pid)].filter((p) => alive(p));
      const end = Date.now() + waitMs;
      while (pids().length && Date.now() < end) await sleep(pollMs);
      if (pids().length) { entry.state = 'residual'; write(entry); return false; }
      for (const d of entry.dirs) removeDir(d);
      forget(key);
      return true;
    })());
  }
  function removeDir(path) {
    const ok = safeDir(path);
    if (!ok || !existsSync(ok)) return 0;
    try { rmSync(ok, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); return 1; } catch { return 0; }
  }

  // ---- récupération au démarrage ---------------------------------------------------------------------------------------------------------------
  function loadAll(report) {
    const loaded = [];
    if (!existsSync(dir)) return loaded;
    let names; try { names = readdirSync(dir); } catch (error) { report.errors.push(`Registre illisible : ${String(error.message ?? error).slice(0, 120)}`); return loaded; }
    for (const name of names) if (/\.tmp-[^/\\]*$/.test(name)) { try { rmSync(join(dir, name), { force: true }); } catch { /* sans conséquence */ } } // écritures interrompues : jamais exploitées
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      const id = name.slice(0, -5), file = join(dir, name);
      let result = parse(file, id), restored = false;
      if (!result.entry) {
        const backup = parse(`${file}.bak`, id);
        if (backup.entry) { result = backup; restored = true; report.restoredFromBackup.push(name); }
      }
      if (result.entry) { loaded.push({ entry: result.entry, restored }); continue; }
      report.corrupt.push({ file: name, reason: result.error });
      report.errors.push(`Fichier du registre ${name} illisible ou corrompu : ${result.error}. Mis en quarantaine, aucun processus n'en est déduit.`);
      try { rename(file, `${file}.corrupt-${Date.now()}`); } catch { /* conservé en place */ }
    }
    return loaded;
  }

  async function recover() {
    await ready;
    const started = Date.now();
    const report = { at: now().toISOString(), durationMs: 0, tableOk: true, interrupted: [], terminated: 0, residual: [], unidentified: [], corrupt: [], restoredFromBackup: [], released: { dirs: 0, entries: 0 }, remoteReleased: [], errors: [], complete: true };
    const loaded = loadAll(report).filter(({ entry }) => !(own && entry.studio.pid === own.pid && entry.studio.start === own.start && (live.has(entry.id) || intents.has(entry.intent?.launchId) || remotes.has(entry.id))));
    if (loaded.length) {
      const snap = await table();
      report.tableOk = snap.ok;
      if (!snap.ok) report.errors.push(`Table des processus indisponible : ${snap.error}. Aucun processus n'est terminé (identité invérifiable).`);
      const tbl = snap.ok ? snap.table : new Map();
      const rows = [];
      for (const { entry, restored } of loaded) rows.push(classifyEntry(entry, restored, tbl, snap.ok, report));
      await terminateAll(rows, report);
      for (const row of rows) settleRow(row, report);
    }
    report.durationMs = Date.now() - started;
    report.complete = report.residual.length === 0 && report.errors.length === 0;
    lastRecovery = report;
    return report;
  }

  function classifyEntry(entry, restored, tbl, tableOk, report) {
    const row = { entry, id: entry.id, kind: entry.kind, runId: entry.runId, taskId: entry.taskId, agentId: entry.agentId, missionId: entry.missionId, outcome: 'gone', processes: [], dirsRemoved: 0, targets: [], restored };
    const studioAlive = tableOk && entry.studio.start !== null && tbl.get(entry.studio.pid)?.start === entry.studio.start && !(own && entry.studio.pid === own.pid && entry.studio.start === own.start);
    if (studioAlive) { row.outcome = 'studio_alive'; return row; } // une autre instance du Studio possède ces processus : ce n'est pas un plantage
    if (entry.remote) { row.outcome = 'remote'; return row; } // service d'un autre conteneur : aucun processus local à viser, jamais
    // Heure de départ du Studio inconnue et un processus porte encore son numéro : impossible de prouver qu'il a planté (ce pourrait être une autre instance en marche).
    if (tableOk && entry.studio.start === null && tbl.has(entry.studio.pid) && entry.studio.pid !== own?.pid) {
      row.outcome = 'unverifiable'; row.processes.push({ pid: entry.root.pid, name: entry.root.name, role: 'root', outcome: 'unverifiable', reason: 'identité du Studio d’origine invérifiable (peut-être encore en marche)' });
      return row;
    }
    if (entry.boot && bootId && entry.boot !== bootId) { row.outcome = 'stale_boot'; return row; } // la machine a redémarré : ces numéros ne désignent plus rien
    const roots = entry.state === 'intent' ? [] : [{ ...entry.root, role: 'root' }, ...entry.descendants.map((d) => ({ ...d, role: 'descendant' }))];
    const owned = [];
    for (const rec of roots) {
      const cur = tbl.get(rec.pid), proc = { pid: rec.pid, name: rec.name, role: rec.role, outcome: 'gone' };
      row.processes.push(proc);
      if (!tableOk) { proc.outcome = 'unverifiable'; proc.reason = 'table des processus indisponible'; continue; }
      if (!cur) continue;
      if (protectedPid(rec.pid, [own?.pid])) { proc.outcome = 'protected'; continue; }
      if (rec.start === null) { proc.outcome = 'unverifiable'; proc.reason = 'heure de départ jamais relevée'; continue; }
      if (cur.start !== rec.start) { proc.outcome = 'pid_reused'; continue; }
      // Même numéro ET même heure de départ : c'est le même processus. Un NOM différent (Node renomme son fil principal « node » → « MainThread » après le démarrage) ne suffit pas à l'écarter, MAIS il ne
      // suffit pas non plus à le reconnaître : il faut une SECONDE preuve indépendante, la balise de lancement retrouvée dans sa ligne de commande ou son environnement (Linux). Sans elle : refus.
      if (rec.name !== null && cur.name !== rec.name) {
        const p = rec.role === 'root' && rec.beacon && kernel.supported ? kernel.proofs(rec.pid) : null;
        const beaconSeen = Boolean(p) && ((Array.isArray(p.cmdline) && p.cmdline.some((a) => a.includes(rec.beacon))) || kernel.envHas(rec.pid, rec.beacon) === true);
        if (!beaconSeen) { proc.outcome = 'pid_reused'; continue; }
        proc.renamed = { from: rec.name, to: cur.name };
      }
      proc.outcome = 'owned'; owned.push(rec.pid);
    }
    if (entry.state === 'intent') classifyIntent(entry, tbl, tableOk, row, owned);
    if (tableOk && owned.length) {
      // descendants actuels d'un processus dont la propriété est démontrée : ils lui appartiennent aussi, même s'ils sont apparus après le dernier relevé
      const known = new Set(row.processes.map((p) => p.pid));
      for (const pid of owned.slice()) for (const d of descendantsIn(tbl, pid)) {
        if (known.has(d) || protectedPid(d, [own?.pid])) continue;
        known.add(d); owned.push(d);
        row.processes.push({ pid: d, name: tbl.get(d).name, role: 'descendant', outcome: 'owned', discovered: true });
      }
    }
    row.targets = row.processes.filter((p) => p.outcome === 'owned').map((p) => ({ pid: p.pid, start: tbl.get(p.pid).start, name: tbl.get(p.pid).name, proc: p }));
    return row;
  }

  // Lancement interrompu (le Studio a planté entre l'intention et l'inscription du numéro) : on cherche les processus qui portent la balise, puis on exige TOUS les critères
  // de proveLaunch (balise, fenêtre, utilisateur, espace de noms PID, cgroup). Sans preuve ils sont « non identifiés » et jamais terminés ; sans /proc, rien n'est exclu : « non identifié ».
  function classifyIntent(entry, tbl, tableOk, row, owned) {
    const intent = entry.intent;
    // Hors Linux aucune preuve de propriété n'existe : l'intention est signalée UNE fois (« non identifié », jamais terminée) puis libérée, faute de quoi elle reviendrait à chaque démarrage sans jamais pouvoir être résolue.
    if (!kernel.supported) { row.noKeep = true; row.processes.push({ pid: null, name: null, role: 'root', outcome: 'unverifiable', reason: 'plateforme sans preuve possible (Linux requis) : un lancement interrompu ne peut pas être exclu' }); return; }
    if (!tableOk) { row.processes.push({ pid: null, name: null, role: 'root', outcome: 'unverifiable', reason: 'table des processus indisponible' }); return; }
    for (const [pid, info] of tbl) {
      if (protectedPid(pid, [own?.pid])) continue;
      const p = kernel.proofs(pid);
      const mentions = (Array.isArray(p?.cmdline) && p.cmdline.some((a) => a.includes(intent.launchId))) || kernel.envHas(pid, intent.launchId) === true;
      if (!mentions) continue;
      const verdict = proveLaunch(intent, { pid, start: info.start, startMs: kernel.startMs(info.start) }, { proofs: (x) => kernel.proofs(x), envHas: (x, id) => kernel.envHas(x, id) });
      if (verdict.owned) { row.processes.push({ pid, name: info.name, role: row.processes.length ? 'descendant' : 'root', outcome: 'owned' }); owned.push(pid); }
      else row.processes.push({ pid, name: info.name, role: 'root', outcome: 'unverifiable', reason: `propriété non prouvée (${verdict.failed.join(', ')})` });
    }
  }

  // Arrêt progressif puis forcé de tous les processus de toutes les entrées (parallèle, borné). L'identité est relue avant l'étape forcée.
  async function terminateAll(rows, report) {
    const targets = rows.flatMap((row) => row.targets.map((target) => ({ ...target, row })));
    if (!targets.length) return;
    const sameProcess = (target, tbl) => { const cur = tbl.get(target.pid); return Boolean(cur) && cur.start === target.start && cur.name === target.name; };
    const send = (target, level) => { try { signal(target.pid, level); } catch (error) { if (error?.code !== 'ESRCH') report.errors.push(`Arrêt du processus ${target.pid} (${level}) : ${String(error?.message ?? error).slice(0, 100)}`); } };
    for (const target of [...targets].reverse()) send(target, 'TERM'); // descendants d'abord
    const waitDown = async (ms) => { const end = Date.now() + ms; while (targets.some((t) => alive(t.pid)) && Date.now() < end) await sleep(timings.pollMs); };
    await waitDown(timings.graceMs);
    let left = targets.filter((t) => alive(t.pid));
    if (left.length) {
      const again = await table();
      if (!again.ok) report.errors.push(`Table des processus indisponible avant l'arrêt forcé : ${again.error}. Les processus restants sont déclarés résiduels.`);
      else for (const target of [...left].reverse()) { if (sameProcess(target, again.table)) send(target, 'KILL'); else target.proc.outcome = 'pid_reused'; } // un numéro réattribué entre-temps n'est jamais forcé
      await waitDown(timings.forceMs);
      left = targets.filter((t) => alive(t.pid));
    }
    for (const target of targets) {
      if (target.proc.outcome === 'pid_reused') continue;
      if (alive(target.pid)) target.proc.outcome = 'residual'; else { target.proc.outcome = 'terminated'; report.terminated += 1; }
    }
  }

  function settleRow(row, report) {
    const outcomes = row.processes.map((p) => p.outcome);
    const has = (o) => outcomes.includes(o);
    const { entry } = row;
    let keep = false;
    if (row.outcome === 'studio_alive') keep = true;
    else if (row.outcome === 'remote') report.remoteReleased.push({ id: row.id, kind: row.kind, instanceId: entry.remote?.instanceId ?? null });
    else if (row.outcome === 'stale_boot') row.outcome = 'stale_boot';
    else if (has('residual')) { row.outcome = 'residual'; keep = true; }
    else if (has('unverifiable')) { row.outcome = 'unverifiable'; keep = !row.noKeep; }
    else if (has('protected')) { row.outcome = 'protected'; report.errors.push(`Entrée ${row.id} : elle désigne un processus protégé (Studio, parent ou système) ; retirée sans aucun signal.`); }
    else if (has('terminated')) row.outcome = 'terminated';
    else if (has('pid_reused')) row.outcome = 'pid_reused';
    else row.outcome = 'gone';
    for (const p of row.processes) {
      if (p.outcome === 'residual') report.residual.push({ id: row.id, runId: row.runId, pid: p.pid, name: p.name, reason: 'orphan_survived' });
      if (p.outcome === 'unverifiable') report.unidentified.push({ id: row.id, runId: row.runId, pid: p.pid, name: p.name, reason: p.reason ?? 'identité invérifiable' });
    }
    if (!keep) {
      for (const d of entry.dirs) { const n = removeDir(d); row.dirsRemoved += n; report.released.dirs += n; }
      forget(row.id); report.released.entries += 1;
    } else if (row.outcome === 'residual') {
      const survivors = row.processes.filter((p) => p.outcome === 'residual').map((p) => ({ pid: p.pid, start: row.targets.find((t) => t.pid === p.pid)?.start ?? null, name: p.name }));
      entry.state = 'residual'; entry.descendants = survivors.filter((s) => s.pid !== entry.root.pid); if (!survivors.some((s) => s.pid === entry.root.pid)) entry.root = { ...entry.root };
      // Une intention n'a pas de numéro racine : le premier survivant prouvé devient la racine (l'entrée doit rester valide pour être relue au démarrage suivant).
      if (entry.root.pid === null && survivors.length) { entry.root = { pid: survivors[0].pid, start: survivors[0].start, name: survivors[0].name }; entry.descendants = survivors.slice(1); }
      write(entry);
    }
    const { entry: _drop, targets: _targets, restored, ...visible } = row;
    report.interrupted.push({ ...visible, restoredFromBackup: restored || undefined });
  }

  return {
    ready, register, attach, enroll, enrollRemote, enrollBrowser, forgetRemote, intend, abandonIntent, noteFailure, clearFailure, addDir, refresh, finish, recover,
    settle: async () => { while (pending.size) await Promise.allSettled([...pending]); },
    lastRecovery: () => lastRecovery,
    entries: () => [...live.values()].map((e) => ({ id: e.id, kind: e.kind, runId: e.runId, taskId: e.taskId, state: e.state, pid: e.root.pid, descendants: e.descendants.length })),
    status: () => ({ tracked: live.size, intents: intents.size, browserIntents: [...intents.values()].filter((intent) => intent.kind === 'chromium' && !intent.supervised).length, supervisedIntents: [...intents.values()].filter((intent) => intent.supervised).length, remotes: remotes.size, writeErrors, lastWriteError, unregistered: failures.size, lastRegistrationError, dir: basename(dir) }),
    close: () => { closed = true; clearInterval(timer); timer = null; }
  };
}
