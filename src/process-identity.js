// Phase 14.3 (C1) — preuves d'appartenance d'un processus à un lancement d'Archipel.
//
// Une balise dans la ligne de commande NE SUFFIT JAMAIS : n'importe quel processus peut porter le même texte. Un processus n'est « à Archipel » que si TOUS ces critères concordent :
//   1. balise : l'identifiant unique de lancement (écrit durablement AVANT la création du processus) figure dans sa ligne de commande OU dans son environnement ;
//   2. fenêtre : son heure de départ est postérieure à l'écriture de l'intention et dans le délai de lancement ;
//   3. utilisateur : même utilisateur que le Studio ;
//   4. espace de noms PID : le même que celui consigné dans l'intention (le conteneur du Studio, ou celui du navigateur) ;
//   5. cgroup : le même que celui consigné dans l'intention.
// Un seul critère manquant ou illisible = « non identifié » : le processus n'est jamais terminé. Hors Linux (pas de /proc), aucune preuve n'est possible : jamais terminé.
import { readFileSync, readlinkSync } from 'node:fs';

const BEACON = /^[0-9a-f]{16,32}$/;
export const LAUNCH_ENV = 'ARCHIPEL_LAUNCH_ID';
export const LAUNCH_ARG = '--archipel-launch=';
export const LAUNCH_WINDOW_MS = 120_000;

const fsRead = (path) => readFileSync(path, 'utf8');
const fsLink = (path) => readlinkSync(path);

// Preuves lisibles d'un processus (Linux). Toute lecture impossible donne `null` pour ce critère (jamais une valeur présumée).
export function readProofs(pid = 'self', { read = fsRead, link = fsLink, platform = process.platform } = {}) {
  if (platform !== 'linux') return { supported: false, pidns: null, cgroup: null, uid: null, cmdline: null };
  const safe = (fn) => { try { return fn(); } catch { return null; } };
  const status = safe(() => read(`/proc/${pid}/status`));
  const uid = status ? /^Uid:\s+(\d+)/m.exec(status)?.[1] ?? null : null;
  const cmd = safe(() => read(`/proc/${pid}/cmdline`));
  return {
    supported: true,
    pidns: safe(() => link(`/proc/${pid}/ns/pid`)),
    cgroup: safe(() => read(`/proc/${pid}/cgroup`).trim().split('\n').slice(0, 4).join('|').slice(0, 300)) || null,
    uid,
    cmdline: cmd === null ? null : cmd.split('\0').filter(Boolean).slice(0, 200)
  };
}

// L'environnement n'est interrogé que pour la présence de la balise (jamais renvoyé : il peut contenir des secrets).
export function hasLaunchEnv(pid, launchId, { read = fsRead, platform = process.platform } = {}) {
  if (platform !== 'linux' || !BEACON.test(launchId)) return null;
  try { return read(`/proc/${pid}/environ`).split('\0').includes(`${LAUNCH_ENV}=${launchId}`); } catch { return null; }
}

// Périmètre du Studio, consigné dans l'intention de lancement.
export function ownPerimeter(options) {
  const p = readProofs('self', options);
  return { supported: p.supported, pidns: p.pidns, cgroup: p.cgroup, uid: p.uid };
}

// Le superviseur du navigateur n'a le droit de tuer « tout le conteneur » que s'il PROUVE que /proc est celui de SON espace de noms PID : le processus 1 visible dans /proc doit partager
// son espace de noms (sinon /proc est celui de l'hôte ou d'un autre conteneur : refus). Deux formes acceptées : il EST le processus 1, ou il est l'enfant direct du processus 1 (un « init »
// de conteneur comme tini, indispensable pour récolter les zombies). Alors tout processus listé dans /proc appartient, par construction, au périmètre de ce conteneur.
export function isNamespaceInit({ pid = process.pid, ppid = process.ppid, read = fsRead, link = fsLink, platform = process.platform } = {}) {
  if (platform !== 'linux') return { init: false, reason: 'not_linux', scope: null };
  if (pid !== 1 && ppid !== 1) return { init: false, reason: 'not_pid_1_nor_child_of_1', scope: null };
  const self = (() => { try { return link('/proc/self/ns/pid'); } catch { return null; } })();
  const one = (() => { try { return link('/proc/1/ns/pid'); } catch { return null; } })();
  if (!self || !one || self !== one) return { init: false, reason: 'namespace_unverifiable', scope: null };
  try { if (!/^\d+$/.test(read('/proc/1/stat').split(' ')[0])) return { init: false, reason: 'proc_unreadable', scope: null }; } catch { return { init: false, reason: 'proc_unreadable', scope: null }; }
  return { init: true, reason: null, scope: pid === 1 ? 'pid_1' : 'child_of_pid_1' };
}

// Preuve de propriété d'un candidat pour une intention de lancement. `intent` : { launchId, intentAt (ms), perimeter, uid } ; `candidate` : { pid, start (texte), startMs|null }.
// Retourne { owned, failed:[critères] }. `owned` n'est vrai que si TOUS les critères sont prouvés.
export function proveLaunch(intent, candidate, { proofs = (pid) => readProofs(pid), envHas = (pid, id) => hasLaunchEnv(pid, id), windowMs = LAUNCH_WINDOW_MS } = {}) {
  const failed = [];
  if (!intent || !BEACON.test(String(intent.launchId))) return { owned: false, failed: ['intent_invalid'] };
  const p = proofs(candidate.pid);
  if (!p?.supported) return { owned: false, failed: ['unsupported_platform'] };
  const beaconInArgs = Array.isArray(p.cmdline) && p.cmdline.some((a) => a === `${LAUNCH_ARG}${intent.launchId}` || a.endsWith(`${LAUNCH_ARG}${intent.launchId}`));
  const beaconInEnv = envHas(candidate.pid, intent.launchId) === true;
  if (!beaconInArgs && !beaconInEnv) failed.push('beacon');
  if (!Number.isFinite(candidate.startMs) || !Number.isFinite(intent.intentAt) || candidate.startMs < intent.intentAt - 2_000 || candidate.startMs > intent.intentAt + windowMs) failed.push('window');
  if (!p.uid || !intent.uid || p.uid !== intent.uid) failed.push('uid');
  if (!p.pidns || !intent.perimeter?.pidns || p.pidns !== intent.perimeter.pidns) failed.push('pid_namespace');
  if (!p.cgroup || !intent.perimeter?.cgroup || p.cgroup !== intent.perimeter.cgroup) failed.push('cgroup');
  return { owned: failed.length === 0, failed };
}

// Heure de départ (ms depuis l'epoch) d'un processus Linux d'après son « starttime » (ticks depuis le démarrage de la machine). null si non calculable.
export function startMsOf(startTicks, { read = fsRead, now = Date.now, hz = 100 } = {}) {
  try {
    if (!/^\d+$/.test(String(startTicks))) return null;
    const uptimeMs = Number(read('/proc/uptime').split(' ')[0]) * 1000;
    if (!Number.isFinite(uptimeMs)) return null;
    return now() - uptimeMs + (Number(startTicks) / hz) * 1000;
  } catch { return null; }
}
