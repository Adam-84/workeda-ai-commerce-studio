// src/scenario-guard.js — mode « scénario fictif » (WORKEDA_SCENARIO=fictive).
// Un essai avec des données inventées ne doit JAMAIS pouvoir toucher aux vraies : ni le fichier de la base réelle, ni une copie qui
// contient un catalogue, des intégrations, des souvenirs ou des missions réels. Le garde-fou échoue fermé : il refuse, il ne nettoie pas.
import { resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Tables qui contiennent des données réelles du propriétaire : une base de scénario doit les avoir vides.
export const SENSITIVE_TABLES = {
  shop_snapshots: 'relevés du catalogue Shopify', shop_admin_snapshots: 'relevés Shopify Admin', shop_apps: 'applications Shopify', shop_app_scans: 'analyses des applications Shopify',
  integration_snapshots: 'relevés DSers / 17TRACK / imports', integration_grants: 'accès accordés aux intégrations',
  memory_items: 'souvenirs des agents', missions: 'missions', comm_tasks: 'tâches de communication', comm_messages: 'messages de communication', agent_instructions: 'consignes des agents'
};

// Avant d'ouvrir quoi que ce soit : jamais le dossier data/ du dépôt (base réelle, sauvegardes, secrets).
export function assertScenarioPath(filename, root = ROOT) {
  if (filename === ':memory:') return;
  const file = resolve(String(filename));
  const data = resolve(root, 'data');
  if (file === data || file.startsWith(data + sep)) throw Object.assign(new Error('Mode scénario fictif : la base du dossier data/ est la base réelle, elle est refusée. Utilisez un fichier hors du dépôt (par exemple un dossier temporaire).'), { status: 403 });
}

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

// Données réelles présentes dans la base (tableau vide = base saine pour un scénario).
export function inspectScenarioData(db) {
  return Object.entries(SENSITIVE_TABLES).filter(([table]) => tableExists(db, table))
    .map(([table, label]) => ({ table, label, rows: db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n })).filter((r) => r.rows > 0);
}

// Une base déjà marquée « scénario » est reprise telle quelle (un second lancement du même essai) ; une base vierge est marquée ;
// toute autre base non vide est refusée, copie de la base réelle comprise.
export function guardScenarioDatabase(db) {
  if (!tableExists(db, 'comm_meta')) throw Object.assign(new Error('Mode scénario fictif : base de communication absente.'), { status: 403 });
  if (db.prepare("SELECT value FROM comm_meta WHERE key = 'scenario'").get()?.value === 'fictive') return { marked: true, fresh: false };
  const found = inspectScenarioData(db);
  if (found.length) throw Object.assign(new Error(`Mode scénario fictif : cette base contient des données réelles (${found.map((f) => `${f.label} : ${f.rows}`).join(' ; ')}). Démarrez l’essai sur une base vide.`), { status: 403, found });
  db.prepare("INSERT INTO comm_meta (key, value) VALUES ('scenario', 'fictive') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  return { marked: true, fresh: true };
}

// Un scénario n'ouvre aucun accès externe : ni web, ni catalogue, ni intégration, sur aucune tâche.
// `browser` : navigateur Archipel fictif activé (pages inventées servies en mémoire). « allowWeb » ne donne alors jamais le web réel : l'orchestrateur n'accorde
// aucun outil WebSearch/WebFetch en scénario, seulement les outils browser_* du pont, contrôlés côté serveur.
export function assertScenarioTask(input, { browser = false } = {}) {
  const bad = [input?.allowWeb && !browser && 'recherche web', input?.withCatalog && 'catalogue Shopify', Array.isArray(input?.withIntegrations) && input.withIntegrations.length && 'intégrations'].filter(Boolean);
  if (bad.length) throw Object.assign(new Error(`Mode scénario fictif : ${bad.join(', ')} refusé(s). Un essai fictif n’utilise aucune donnée ni aucun accès extérieur.`), { status: 403 });
}
