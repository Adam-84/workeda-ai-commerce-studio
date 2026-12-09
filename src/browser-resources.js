// Gestionnaire de ressources du Browser Engine : décide si une session peut démarrer maintenant, sinon elle attend.
// DISTINCTION IMPORTANTE : ces plafonds sont des limites APPLICATIVES (Archipel refuse de démarrer). Les limites SYSTÈME réelles
// (mémoire, CPU, PID du conteneur Docker, noyau) restent celles du conteneur et ne sont ni remplacées ni assouplies ici.
import { freemem } from 'node:os';
import { readFileSync } from 'node:fs';
import { MODES } from './browser-isolation-policy.js';

export const PRIORITIES = Object.freeze({ low: 0, normal: 1, high: 2, urgent: 3 });

// Décision du propriétaire (13.7 quinquies) : DEUX sessions navigateur au plus en même temps, tous modes confondus (Chromium indépendants,
// contextes partagés et vérifications de compte privé). Le réglage « maxSessions » peut la réduire à 1 ; il ne peut pas la relever.
// Seul un appelant de code (banc de mesure, tests) peut passer « hardMaxSessions » au constructeur du moteur ; jamais l'interface ni l'API.
export const HARD_MAX_SESSIONS = 2;

// Estimations en Mo, mesurées sur pages fictives (voir docs/RAPPORT-PHASE-13-7-QUATER.md). Elles servent à réserver de la place AVANT
// de démarrer ; la mémoire réellement disponible est relue à chaque admission. Ne pas les prendre pour la consommation de vrais sites.
export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'isolated', maxSessions: HARD_MAX_SESSIONS, maxContexts: 2, maxIsolated: 2, memoryBudgetMb: 3072, reserveMb: 512, maxTabs: 3,
  idleMs: 300_000, hostIdleMs: 20_000, evictAfterMs: 60_000, previewMs: 700, previewQuality: 65, cpuBudgetPct: 0, // 0 = pas de budget CPU ; 100 = un cœur
  estimates: Object.freeze({ host: 230, context: 120, isolated: 190 }) // Linux (Chromium headless shell), régime établi sous charge continue ; sous Windows (Chrome complet) les mesures sont environ 1,5 fois plus hautes
});

const bad = message => Object.assign(new Error(message), { status: 400 });
const RANGES = {
  maxContexts: [1, 16], maxIsolated: [1, 4], memoryBudgetMb: [256, 16384], reserveMb: [128, 4096], maxTabs: [1, 6],
  idleMs: [10_000, 1_800_000], hostIdleMs: [0, 600_000], evictAfterMs: [5_000, 1_800_000], previewMs: [500, 10_000], previewQuality: [30, 85], cpuBudgetPct: [0, 1600]
};

// Valide un réglage complet ou partiel. Toute clé inconnue ou hors bornes est refusée (jamais ignorée en silence).
export function normalizeSettings(input, base = DEFAULT_SETTINGS, { hardMax = HARD_MAX_SESSIONS } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Réglages invalides.');
  const out = { ...base, estimates: { ...base.estimates } };
  for (const [key, value] of Object.entries(input)) {
    if (key === 'mode') { if (!MODES.includes(value)) throw bad('Mode navigateur inconnu.'); out.mode = value; continue; }
    if (key === 'estimates') {
      if (!value || typeof value !== 'object') throw bad('Estimations invalides.');
      for (const [name, mb] of Object.entries(value)) {
        if (!Object.hasOwn(base.estimates, name) || !Number.isFinite(mb) || mb < 20 || mb > 4096) throw bad('Estimation invalide : ' + name + '.');
        out.estimates[name] = mb;
      }
      continue;
    }
    const range = key === 'maxSessions' ? [1, hardMax] : RANGES[key];
    if (!range || !Number.isInteger(value) || value < range[0] || value > range[1]) throw bad('Réglage invalide : ' + key + '.');
    out[key] = value;
  }
  return out;
}

const num = text => { const value = Number(String(text).trim()); return Number.isFinite(value) ? value : null; };
// Mémoire réellement disponible pour ce processus, en Mo. En conteneur : limite cgroup v2 moins l'ensemble de travail (le cache de
// pages récupérable n'est pas compté, comme « docker stats »). Ailleurs : mémoire libre du système.
export function readAvailableMb() {
  const host = freemem() / 1048576;
  if (process.platform !== 'linux') return host;
  try {
    const max = readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (max === 'max') return host;
    const limit = num(max), current = num(readFileSync('/sys/fs/cgroup/memory.current', 'utf8'));
    if (limit === null || current === null) return host;
    const cache = Number(/^inactive_file\s+(\d+)/m.exec(readFileSync('/sys/fs/cgroup/memory.stat', 'utf8'))?.[1] ?? 0);
    return Math.min(host, (limit - (current - cache)) / 1048576);
  } catch { return host; }
}

// counts : { contexts, isolated, hostRunning, staleHosts }. Retourne { ok } ou { ok:false, reason, hard } ;
// « hard » = pénurie de mémoire : les demandes moins prioritaires ne doivent pas doubler celle-ci.
export function admit(kind, counts, settings, availableMb) {
  const est = settings.estimates;
  if (counts.contexts + counts.isolated >= (settings.maxSessions ?? HARD_MAX_SESSIONS)) return { ok: false, reason: 'sessions_full' };
  if (kind === 'pooled') {
    if (counts.staleHosts > 0) return { ok: false, reason: 'host_recovering' };
    if (counts.contexts >= settings.maxContexts) return { ok: false, reason: 'contexts_full' };
  } else if (counts.isolated >= settings.maxIsolated) return { ok: false, reason: 'isolated_full' };
  // Budget CPU applicatif (0 = désactivé) : on ne démarre rien de nouveau tant que le navigateur dépasse son budget ; les sessions en cours ne sont pas coupées.
  if (settings.cpuBudgetPct > 0 && (counts.cpuPct ?? 0) > settings.cpuBudgetPct) return { ok: false, reason: 'cpu_high' };
  const cost = kind === 'pooled' ? est.context + (counts.hostRunning ? 0 : est.host) : est.isolated;
  const planned = (counts.hostRunning ? est.host : 0) + counts.contexts * est.context + counts.isolated * est.isolated;
  if (planned + cost > settings.memoryBudgetMb) return { ok: false, reason: 'memory_budget', hard: true };
  if (availableMb - cost < settings.reserveMb) return { ok: false, reason: 'memory_low', hard: true };
  return { ok: true, cost };
}

export const rankOf = (session, now) => (PRIORITIES[session.priority] ?? 1) + Math.floor((now - session.created) / 60_000); // vieillissement : une demande n'attend pas indéfiniment
