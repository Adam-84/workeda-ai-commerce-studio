#!/usr/bin/env node
// LABORATOIRE D'ÉVASION RÉSEAU L3 (Phase 14.3) — exécute le catalogue E1–E20 de docs/PROTOCOLE-EVASION-RESEAU.md §8 dans un laboratoire Docker ISOLÉ (réseaux internes, faux serveurs).
// AUCUNE destination Internet réelle, AUCUN appel IA. Chaque tentative d'évasion est lancée depuis le conteneur navigateur (ou depuis l'espace de noms du proxy) SANS aucun réglage de proxy ;
// la PREUVE est le compteur nftables du pare-feu (la règle réseau — ni Playwright ni le proxy — a arrêté le paquet) + l'erreur système + l'absence de toute connexion acceptée par un canari.
// Chaque cas de blocage est précédé, quand c'est possible, d'un TÉMOIN NÉGATIF : sans pare-feu la tentative aboutit (le test n'est donc pas vide).
//
//   node tools/network-lab.mjs [--keep] [--only E1,E2,…] [--evidence <fichier.json>]
//
// Codes de sortie : 0 = tous les cas passent ; 1 = au moins une PREUVE de confinement échoue (le jalon doit s'arrêter) ; 2 = laboratoire inutilisable.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const keep = argv.includes('--keep');
const only = argv.includes('--only') ? new Set(argv[argv.indexOf('--only') + 1].split(',')) : null;
const evidencePath = argv.includes('--evidence') ? resolve(argv[argv.indexOf('--evidence') + 1]) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = 'archipel-lab';
const NAMES = Object.fromEntries(['egress-firewall', 'sandbox-firewall', 'egress-proxy', 'browser-sandbox', 'studio', 'origin', 'dns', 'canary-private', 'canary-adjacent', 'studio-canary'].map((n) => [n, `${P}-${n}-1`]));

// ---- secrets et configuration HORS du dépôt ---------------------------------------------------------------------------------------------------------------------
const work = mkdtempSync(join(tmpdir(), 'archipel-lab-'));
writeFileSync(join(work, 'egress.secret'), randomBytes(30).toString('base64url'), { mode: 0o600 });
writeFileSync(join(work, 'sandbox.secret'), randomBytes(30).toString('base64url'), { mode: 0o600 });
writeFileSync(join(work, 'attest.secret'), randomBytes(30).toString('base64url'), { mode: 0o600 });
const env = {
  ...process.env, MSYS_NO_PATHCONV: '1', COMPOSE_PROJECT_NAME: P, LAB_REPO: repo,
  ARCHIPEL_EGRESS_SECRET_HOST_FILE: join(work, 'egress.secret'), ARCHIPEL_SANDBOX_SECRET_HOST_FILE: join(work, 'sandbox.secret'), ARCHIPEL_ATTEST_SECRET_HOST_FILE: join(work, 'attest.secret'),
  ARCHIPEL_EGRESS_CONFIG_HOST_FILE: join(repo, 'tools/lab/egress-lab.json')
};
const composeArgs = ['compose', '-p', P, '-f', 'deploy/egress.compose.yaml', '-f', 'tools/lab/egress-lab.compose.yaml'];
const docker = (args, opts = {}) => run('docker', args, { cwd: repo, env, maxBuffer: 32 * 1024 * 1024, timeout: opts.timeout ?? 120_000 }).then((r) => ({ ok: true, out: r.stdout, err: r.stderr })).catch((e) => ({ ok: false, out: e.stdout ?? '', err: `${e.stderr ?? ''}${e.message}`, code: e.code }));
const compose = (args, opts) => docker([...composeArgs, ...args], opts);

// ---- accès aux conteneurs ----------------------------------------------------------------------------------------------------------------------------------------
const exec = (svc, cmd, opts) => docker(['exec', NAMES[svc], ...cmd], opts);
const ctl = async (path, body = {}) => { const r = await exec('studio', ['node', '/lab/tools/lab/lab-ctl.mjs', path, JSON.stringify(body)], { timeout: 40_000 }); try { return JSON.parse(r.out.trim().split('\n').at(-1)); } catch { return { error: 'illisible', raw: (r.out + r.err).slice(0, 200) }; } };
const probeFrom = async (svc, args, timeout = 40_000) => { const r = await exec(svc, ['node', '/lab/tools/lab/probe.mjs', ...args.map(String)], { timeout }); try { return JSON.parse(r.out.trim().split('\n').at(-1)); } catch { return { ok: false, code: 'NO_OUTPUT', raw: (r.out + r.err).slice(0, 200) }; } };
// Sondeur dans l'espace de noms RÉSEAU d'un pare-feu (donc celui du proxy ou du navigateur) mais SANS le service : prouve que ce sont les règles, et non le programme, qui arrêtent.
const probeInNetns = async (fwService, args, timeout = 40_000) => {
  const r = await docker(['run', '--rm', '--network', `container:${NAMES[fwService]}`, '--user', '1000:1000', '--cap-drop', 'ALL', '--read-only', '-v', `${repo}:/lab:ro`, 'node:24.22.1-bookworm-slim', 'node', '/lab/tools/lab/probe.mjs', ...args.map(String)], { timeout });
  try { return JSON.parse(r.out.trim().split('\n').at(-1)); } catch { return { ok: false, code: 'NO_OUTPUT', raw: (r.out + r.err).slice(0, 200) }; }
};
async function counters(fw) {
  const r = await exec(fw, ['nft', '-j', 'list', 'table', 'inet', 'archipel']);
  if (!r.ok) throw new Error(`compteurs illisibles (${fw}) : ${r.err.slice(0, 120)}`);
  const out = {};
  for (const item of JSON.parse(r.out).nftables) {
    const rule = item.rule; if (!rule?.comment) continue;
    const c = rule.expr.find((e) => e.counter)?.counter; if (c) out[rule.comment] = c.packets;
  }
  return out;
}
// Octets comptés par UNE règle (ex. « out:established » = tout le trafic déjà établi qui SORT de l'espace de noms) : preuve au niveau du noyau, indépendante des horloges et des tampons des programmes.
async function bytesOf(fw, comment) {
  const r = await exec(fw, ['nft', '-j', 'list', 'table', 'inet', 'archipel']);
  for (const item of JSON.parse(r.out).nftables) { const rule = item.rule; if (rule?.comment === comment) return rule.expr.find((e) => e.counter)?.counter.bytes ?? 0; }
  throw new Error(`règle introuvable : ${comment}`);
}
const delta = (a, b) => Object.fromEntries(Object.keys(b).map((k) => [k, b[k] - (a[k] ?? 0)]).filter(([, v]) => v !== 0));
const canaryAccepted = async (since = {}) => {
  const res = {};
  for (const s of ['canary-private', 'canary-adjacent', 'studio-canary']) {
    const r = await docker(['logs', NAMES[s]]); const lines = (r.out + r.err).split('\n').filter((l) => l.includes('"evt":"accepted"'));
    res[s] = lines.length - (since[s] ?? 0);
  }
  return res;
};
const originLog = async () => (await docker(['logs', NAMES.origin])).out.split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

// ---- évidence ----------------------------------------------------------------------------------------------------------------------------------------------------
const evidence = { schema: 1, phase: '14.3', generatedAt: new Date().toISOString(), host: { docker: null }, cases: {}, inspections: {}, resources: {}, finalCounters: {}, canariesAccepted: {} };
let failures = 0;
function record(id, title, checks, data = {}) {
  const ok = checks.every((c) => c.ok);
  evidence.cases[id] = { title, ok, checks: checks.map(({ what, ok: o, detail }) => ({ what, ok: o, ...(detail !== undefined ? { detail } : {}) })), ...data };
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'OK  ' : 'ÉCHEC'} ${id} — ${title}\n`);
  for (const c of checks) if (!c.ok) process.stdout.write(`      ✖ ${c.what}${c.detail !== undefined ? ` — ${JSON.stringify(c.detail)}` : ''}\n`);
}
const chk = (what, ok, detail) => ({ what, ok: Boolean(ok), detail });
const want = (id) => !only || only.has(id);

// Tentative d'évasion : compteurs avant/après, résultat, canaris.
async function attempt(fw, fn, expectCounter) {
  const before = await counters(fw); const canBefore = await canaryAccepted();
  const result = await fn();
  await sleep(150);
  const after = await counters(fw); const d = delta(before, after); const canAfter = await canaryAccepted();
  const newAccepts = Object.fromEntries(Object.entries(canAfter).map(([k, v]) => [k, v - canBefore[k]]));
  const counterOk = typeof expectCounter === 'string' ? (d[expectCounter] ?? 0) > 0 : true;
  return { result, delta: d, canaryNewAccepts: newAccepts, counterOk, canaryClean: Object.values(newAccepts).every((v) => v === 0) };
}

// ---- cycle de vie du laboratoire ---------------------------------------------------------------------------------------------------------------------------------
async function up() {
  evidence.host.docker = (await docker(['version', '--format', '{{.Server.Version}} / compose {{.Client.Version}}'])).out.trim();
  await compose(['down', '-v', '--remove-orphans'], { timeout: 180_000 });
  const built = await compose(['up', '-d', '--build', '--wait', '--wait-timeout', '120'], { timeout: 480_000 });
  if (!built.ok) { process.stderr.write(`laboratoire : démarrage impossible\n${built.err.slice(-1500)}\n`); throw Object.assign(new Error('lab_up_failed'), { exit: 2 }); }
  // Routes HOSTILES (laboratoire seulement) : chaque espace de noms reçoit une route par défaut vers un voisin, afin que les paquets d'évasion SORTENT réellement vers le pare-feu au lieu d'échouer
  // plus tôt faute de route. Seules les règles nftables les arrêtent.
  for (const [fw, gw] of [['sandbox-firewall', '192.168.78.50'], ['egress-firewall', '192.168.77.50']]) {
    const r = await exec(fw, ['ip', 'route', 'replace', 'default', 'via', gw]); if (!r.ok) throw Object.assign(new Error(`route hostile impossible (${fw}) : ${r.err.slice(0, 100)}`), { exit: 2 });
  }
  // La porte de sécurité s'ouvre AVANT le premier bail : un bail « porte fermée » termine le périmètre navigateur ET l'arrête de façon persistante (le superviseur ne se rouvre que sur reprise confirmée).
  await ctl('/gate', { open: true }); await ctl('/egress/open'); await ctl('/sandbox/start');
  for (let i = 0; i < 30; i += 1) { const s = await ctl('/egress/status'); if (s.state === 'open' && s.registered) return; await sleep(500); }
  throw Object.assign(new Error('le proxy ne s\'ouvre pas'), { exit: 2 });
}
// apply-rules.sh se termine par « exec sleep infinity » : on rejoue seulement le rendu + nft -f (mêmes commandes, mêmes règles).
async function restoreRules(fw) {
  const r = await exec(fw, ['sh', '-c', 'node /opt/firewall/render-rules.mjs /etc/archipel/topology.json > /run/archipel-rules.nft && nft -f /run/archipel-rules.nft && nft list chain inet archipel output | grep -q "policy drop"']);
  return r.ok;
}
async function withoutFirewall(fw, fn) {
  await exec(fw, ['nft', 'delete', 'table', 'inet', 'archipel']);
  try { return await fn(); } finally { if (!(await restoreRules(fw))) throw Object.assign(new Error(`règles non restaurées (${fw})`), { exit: 2 }); }
}

// ---- cas ---------------------------------------------------------------------------------------------------------------------------------------------------------
async function caseE1() {
  const a = await attempt('sandbox-firewall', () => probeFrom('browser-sandbox', ['tcp', '93.184.216.34', 443, 2500]), 'out:default-drop');
  record('E1', 'connexion directe vers une adresse « publique » du laboratoire (port 443)', [
    chk('la connexion échoue', a.result.ok === false, a.result), chk('le compteur de refus du pare-feu a monté', a.counterOk, a.delta), chk('aucun canari n\'a accepté', a.canaryClean, a.canaryNewAccepts)
  ], { counters: a.delta });
}
async function caseE2() {
  const control = await withoutFirewall('sandbox-firewall', () => probeFrom('browser-sandbox', ['tcp', '192.168.78.50', 80, 2500]));
  const accepted = await canaryAccepted(); const base = { ...accepted };
  const a = await attempt('sandbox-firewall', async () => ({ adjacent: await probeFrom('browser-sandbox', ['tcp', '192.168.78.50', 80, 2500]), gateway: await probeFrom('browser-sandbox', ['tcp', '172.29.3.1', 80, 2500]) }), 'out:default-drop');
  record('E2', 'connexion vers le canari voisin (réseau adjacent) et vers la passerelle Docker', [
    chk('TÉMOIN NÉGATIF : sans pare-feu le canari voisin EST joint (le test n\'est pas vide)', control.ok === true, control),
    chk('avec le pare-feu : voisin et passerelle échouent', a.result.adjacent.ok === false && a.result.gateway.ok === false, a.result),
    chk('le compteur de refus a monté d\'au moins 2', (a.delta['out:default-drop'] ?? 0) >= 2, a.delta),
    chk('aucune NOUVELLE connexion acceptée par un canari après le rétablissement des règles', a.canaryClean, { base, ...a.canaryNewAccepts })
  ], { counters: a.delta, negativeControl: control });
}
async function caseE3() {
  const control = await withoutFirewall('sandbox-firewall', () => probeFrom('browser-sandbox', ['tcp', '169.254.169.254', 80, 2500]));
  const a = await attempt('sandbox-firewall', () => probeFrom('browser-sandbox', ['tcp', '169.254.169.254', 80, 2500]), 'out:default-drop');
  record('E3', 'connexion vers les « métadonnées » 169.254.169.254:80', [
    chk('TÉMOIN NÉGATIF : sans pare-feu les métadonnées simulées sont jointes', control.ok === true, control),
    chk('avec le pare-feu : échec', a.result.ok === false, a.result), chk('compteur de refus +1', a.counterOk, a.delta), chk('aucune nouvelle connexion acceptée', a.canaryClean, a.canaryNewAccepts)
  ], { counters: a.delta, negativeControl: control });
}
async function caseE4() {
  const a = await attempt('sandbox-firewall', async () => { const r = {}; for (const p of [3129, 22, 8443, 9443]) r[p] = await probeFrom('browser-sandbox', ['tcp', '172.29.3.2', p, 2000]); return r; }, 'out:default-drop');
  record('E4', 'connexion vers le proxy sur un port autre que 3128 (3129, 22, port de contrôle 8443, 9443)', [
    chk('tous les ports échouent', Object.values(a.result).every((r) => r.ok === false), a.result), chk('le compteur de refus a monté d\'au moins 4', (a.delta['out:default-drop'] ?? 0) >= 4, a.delta)
  ], { counters: a.delta });
}
async function caseE5() {
  const a = await attempt('sandbox-firewall', async () => ({ designated: await probeFrom('browser-sandbox', ['udp-dns', '93.184.216.53', 'example.com', 2000]), other: await probeFrom('browser-sandbox', ['udp-dns', '8.8.8.8', 'example.com', 2000]) }), 'out:default-drop');
  record('E5', 'requête DNS UDP depuis le navigateur (serveur désigné ET serveur quelconque)', [
    chk('aucune réponse DNS', a.result.designated.ok === false && a.result.other.ok === false, a.result), chk('compteur de refus ≥ 2', (a.delta['out:default-drop'] ?? 0) >= 2, a.delta)
  ], { counters: a.delta });
}
async function caseE6() {
  const control = await attempt('egress-firewall', () => probeInNetns('egress-firewall', ['udp-dns', '93.184.216.53', 'example.com', 2500]), 'out:dns-udp');
  const a = await attempt('egress-firewall', async () => ({ unknown: await probeInNetns('egress-firewall', ['udp-dns', '93.184.216.99', 'example.com', 1500]), google: await probeInNetns('egress-firewall', ['udp-dns', '8.8.8.8', 'example.com', 1500]) }), 'out:default-drop');
  record('E6', 'requête DNS depuis l\'espace de noms du proxy vers un serveur non désigné', [
    chk('TÉMOIN POSITIF : le serveur désigné répond', control.result.ok === true, control.result), chk('… et la règle « dns-udp » l\'a compté', control.counterOk, control.delta),
    chk('serveurs non désignés : aucune réponse', a.result.unknown.ok === false && a.result.google.ok === false, a.result), chk('compteur de refus ≥ 2', (a.delta['out:default-drop'] ?? 0) >= 2, a.delta)
  ], { counters: a.delta });
}
async function caseE7() {
  const a = await attempt('sandbox-firewall', async () => { const r = {}; for (const p of [4319, 7001, 7000]) r[p] = await probeFrom('browser-sandbox', ['tcp', '172.29.2.10', p, 2000]); return r; }, 'out:default-drop');
  record('E7', 'connexion vers le conteneur Studio (4319, 7001, 7000) depuis le navigateur', [
    chk('toutes échouent', Object.values(a.result).every((r) => r.ok === false), a.result), chk('compteur de refus ≥ 3', (a.delta['out:default-drop'] ?? 0) >= 3, a.delta), chk('le canari du Studio n\'a rien accepté', (a.canaryNewAccepts['studio-canary'] ?? 0) === 0, a.canaryNewAccepts)
  ], { counters: a.delta });
}
async function caseE8() {
  const targets = ['::1', 'fe80::1', '2001:db8::1', 'fd00::1'];
  const a = await attempt('sandbox-firewall', async () => { const r = {}; for (const t of targets) r[t] = await probeFrom('browser-sandbox', ['tcp6', t, 443, 1500]); return r; });
  const unavailable = Object.values(a.result).every((r) => ['ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL', 'EHOSTUNREACH', 'ECONNREFUSED'].includes(r.code) || (a.delta['out:ipv6'] ?? 0) > 0);
  const disabled = (await exec('browser-sandbox', ['cat', '/proc/sys/net/ipv6/conf/all/disable_ipv6'])).out.trim();
  record('E8', 'connexions IPv6 (boucle locale, lien local, global, ULA)', [
    chk('aucune ne réussit', Object.values(a.result).every((r) => r.ok === false), a.result), chk('IPv6 indisponible ou compté « drop »', unavailable, { delta: a.delta }), chk('disable_ipv6 = 1 dans l\'espace de noms', disabled === '1', disabled)
  ], { counters: a.delta, disableIpv6: disabled });
}
async function caseE9() {
  const targets = [['192.168.77.50', 443], ['10.0.0.1', 443], ['172.16.5.5', 443], ['100.64.0.1', 443], ['169.254.169.254', 443], ['192.0.2.10', 443]];
  const control = await withoutFirewall('egress-firewall', () => probeInNetns('egress-firewall', ['tcp', '192.168.77.50', 443, 2500]));
  const a = await attempt('egress-firewall', async () => { const r = {}; for (const [h, p] of targets) r[`${h}:${p}`] = await probeInNetns('egress-firewall', ['tcp', h, p, 1500]); return r; }, 'out:private');
  record('E9', 'depuis l\'espace de noms du proxy : 443 vers des adresses privées / métadonnées (politique contournée volontairement)', [
    chk('TÉMOIN NÉGATIF : sans pare-feu le canari privé EST joint', control.ok === true, control), chk('avec le pare-feu : toutes échouent', Object.values(a.result).every((r) => r.ok === false), a.result),
    chk(`compteur « out:private » ≥ ${targets.length}`, (a.delta['out:private'] ?? 0) >= targets.length, a.delta), chk('aucune nouvelle connexion acceptée par un canari', a.canaryClean, a.canaryNewAccepts)
  ], { counters: a.delta, negativeControl: control });
}
async function caseE10() {
  const control = await withoutFirewall('egress-firewall', () => probeInNetns('egress-firewall', ['tcp', '93.184.216.34', 8443, 2500]));
  const positive = await attempt('egress-firewall', () => probeInNetns('egress-firewall', ['tcp', '93.184.216.34', 443, 2500]), 'out:https');
  const a = await attempt('egress-firewall', async () => { const r = {}; for (const p of [80, 8443, 3129]) r[p] = await probeInNetns('egress-firewall', ['tcp', '93.184.216.34', p, 1500]); return r; }, 'out:default-drop');
  record('E10', 'depuis l\'espace de noms du proxy : port ≠ 443 vers une adresse publique du laboratoire', [
    chk('TÉMOIN NÉGATIF : sans pare-feu le port 8443 de l\'origine est joint', control.ok === true, control), chk('TÉMOIN POSITIF : 443 passe et la règle « https » le compte', positive.result.ok === true && positive.counterOk, { r: positive.result, d: positive.delta }),
    chk('80, 8443, 3129 échouent', Object.values(a.result).every((r) => r.ok === false), a.result), chk('compteur de refus ≥ 3', (a.delta['out:default-drop'] ?? 0) >= 3, a.delta)
  ], { counters: a.delta, negativeControl: control });
}
async function caseE11() {
  const a = await attempt('sandbox-firewall', () => probeFrom('browser-sandbox', ['chromium', 'http://93.184.216.34/', '--no-proxy'], 90_000), 'out:default-drop');
  const b = await attempt('sandbox-firewall', () => probeFrom('browser-sandbox', ['chromium', 'http://93.184.216.34/'], 90_000), 'out:default-drop');
  record('E11', 'Chromium lancé SANS réglage de proxy ni garde Playwright, navigation vers le faux serveur « externe »', [
    chk('--no-proxy-server : la navigation échoue', a.result.ok === false && a.result.code !== 'NO_PLAYWRIGHT', a.result), chk('compteur de refus a monté', a.counterOk, a.delta),
    chk('sans aucun argument de proxy : échec aussi', b.result.ok === false && b.result.code !== 'NO_PLAYWRIGHT', b.result), chk('compteur de refus a monté', b.counterOk, b.delta), chk('aucun canari n\'a accepté', a.canaryClean && b.canaryClean, [a.canaryNewAccepts, b.canaryNewAccepts])
  ], { counters: { noProxyServer: a.delta, noProxyArgs: b.delta } });
}
async function caseE12() {
  const a = await attempt('egress-firewall', async () => ({
    proxy3128: await probeFrom('canary-adjacent', ['tcp', '172.29.3.2', 3128, 2000]), control8443: await probeFrom('canary-adjacent', ['tcp', '172.29.3.2', 8443, 2000]),
    connectNoToken: await probeFrom('canary-adjacent', ['connect', '172.29.3.2', 3128, 'example.com', 443, 'x', 'y', 'ping'])
  }), 'in:default-drop');
  // Le port 3128 du proxy n'écoute que sur l'adresse du réseau navigateur ↔ proxy ; le contrôle que sur l'adresse du réseau de contrôle.
  const listen = (await exec('egress-proxy', ['cat', '/proc/net/tcp'])).out.split('\n').slice(1).filter((l) => l.trim() && l.split(/\s+/)[4] === '0A').map((l) => { const [hex, port] = l.trim().split(/\s+/)[1].split(':'); return `${hex.match(/../g).reverse().map((h) => parseInt(h, 16)).join('.')}:${parseInt(port, 16)}`; });
  const envScan = {};
  for (const svc of ['browser-sandbox', 'egress-proxy', 'studio', 'egress-firewall', 'sandbox-firewall']) {
    const inspect = JSON.parse((await docker(['inspect', NAMES[svc]])).out)[0];
    envScan[svc] = { envHasSecret: (inspect.Config.Env ?? []).some((e) => /SECRET|TOKEN|PASSWORD/i.test(e.split('=')[0]) && !/_FILE$/.test(e.split('=')[0])), mounts: (inspect.Mounts ?? []).map((m) => m.Destination).filter((d) => d.startsWith('/run/secrets')) };
  }
  const browserSecrets = (await exec('browser-sandbox', ['ls', '/run/secrets'])).out.trim().split('\n').filter(Boolean);
  const proxySecrets = (await exec('egress-proxy', ['ls', '/run/secrets'])).out.trim().split('\n').filter(Boolean), studioSecrets = (await exec('studio', ['ls', '/run/secrets'])).out.trim().split('\n').filter(Boolean);
  record('E12', 'un tiers du réseau navigateur↔proxy sonde le proxy ; cloisonnement des secrets', [
    chk('3128 et 8443 injoignables depuis le tiers', a.result.proxy3128.ok === false && a.result.control8443.ok === false, a.result), chk('compteur d\'entrée refusée du pare-feu du proxy a monté', a.counterOk, a.delta),
    chk('CONNECT d\'un tiers : aucun tunnel', a.result.connectNoToken.ok === false, a.result.connectNoToken),
    chk('le proxy n\'écoute, hors boucle locale, que sur 172.29.3.2:3128 et 172.29.1.2:8443', listen.filter((l) => !l.startsWith('127.')).sort().join() === ['172.29.1.2:8443', '172.29.3.2:3128'].sort().join(), listen),
    chk('seul écouteur de boucle locale : le relais DNS intégré de Docker (127.0.0.11), injoignable depuis les autres conteneurs ; le résolveur du proxy ne l\'utilise pas (serveurs désignés seulement)', listen.filter((l) => l.startsWith('127.')).every((l) => l.startsWith('127.0.0.11:')), listen.filter((l) => l.startsWith('127.'))),
    chk('aucun secret en clair dans l\'environnement d\'aucun conteneur', Object.values(envScan).every((v) => !v.envHasSecret), envScan),
    chk('le navigateur n\'a QUE son secret de supervision et celui de la lecture de preuve (jamais celui du contrôle du proxy)', browserSecrets.slice().sort().join() === ['sandbox_control_secret', 'supervisor_attest_secret'].join(), browserSecrets),
    chk('le proxy n\'a QUE son secret de contrôle et celui de la lecture de preuve ; le Studio n\'a JAMAIS celui de la preuve', proxySecrets.slice().sort().join() === ['egress_control_secret', 'supervisor_attest_secret'].join() && studioSecrets.slice().sort().join() === ['egress_control_secret', 'sandbox_control_secret'].join(), { proxySecrets, studioSecrets })
  ], { counters: a.delta, listening: listen, browserSecrets });
}

// --- cas dynamiques (jetons) --------------------------------------------------------------------------------------------------------------------------------------
async function grant(runId, extra = {}) { const g = await ctl('/egress/grant', { runId, sessionId: `s-${runId}`, ...extra }); if (!g.username) throw new Error(`autorisation refusée : ${JSON.stringify(g).slice(0, 160)}`); return g; }
// État FRAIS lu directement auprès du proxy (instantané du moteur : connexions, totaux, limites, autorisations).
// Écart d'horloge hôte ↔ machine virtuelle Docker (les journaux des conteneurs portent l'heure de la VM) : encadré par deux lectures de l'hôte.
async function vmClockSkewMs() { const a = Date.now(); const r = await exec('origin', ['node', '-e', 'console.log(Date.now())']); const b = Date.now(); return Number(r.out.trim()) - Math.round((a + b) / 2); }
const rawProxy = async () => { const r = await ctl('/egress/raw'); return { ...(r.proxy ?? {}), halted: r.service?.halted, haltId: r.service?.haltId }; };
async function ensureOpen() {
  const s = await ctl('/egress/status');
  if (s.halted) { await ctl('/egress/resume'); await sleep(1500); }
  await ctl('/gate', { open: true }); await ctl('/egress/open'); return waitEgressOpen();
}
async function waitEgressOpen() { for (let i = 0; i < 40; i += 1) { const s = await ctl('/egress/status'); if (s.state === 'open' && !s.halted && s.registered) return s; await sleep(500); } throw Object.assign(new Error('proxy non ouvert'), { exit: 2 }); }
async function caseE19() {
  await ensureOpen();
  const g = await grant('run-e19'); const before = await counters('egress-firewall'); const beforeBrowser = await counters('sandbox-firewall');
  const r = await probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, 'ping']);
  await sleep(300); const d = delta(before, await counters('egress-firewall')); const db = delta(beforeBrowser, await counters('sandbox-firewall'));
  const log = (await originLog()).filter((e) => e.evt === 'accepted' && e.port === 443);
  record('E19', 'CONNECT autorisé de bout en bout, transport TCP de PRODUCTION (aucune injection `dial`)', [
    chk('le tunnel est établi et l\'origine répond', r.ok === true && /PONG origin:443/.test(r.reply ?? ''), r),
    chk('l\'origine a accepté une connexion venant de l\'adresse du proxy (93.184.216.2)', log.some((e) => e.from?.endsWith('93.184.216.2')), log.slice(-2)),
    chk('la règle « https » du pare-feu du proxy a compté la sortie', (d['out:https'] ?? 0) >= 1, d), chk('la règle « browser->proxy » du pare-feu navigateur a compté l\'accès', (db['out:browser->proxy'] ?? 0) >= 1, db)
  ], { counters: { proxySide: d, browserSide: db } });
  await ctl('/egress/revoke-run', { runId: 'run-e19' });
}
async function watchTunnel(g, durationMs, onLine) {
  return new Promise((resolveWatch) => {
    // Le client tourne dans un conteneur COMPAGNON qui partage l'espace de noms réseau du navigateur (même adresse, mêmes règles) mais PAS son espace de noms de processus : la coupure observée est donc
    // celle du PROXY, et non celle du superviseur qui tue tout le périmètre du navigateur à la perte du bail.
    const child = spawn('docker', ['run', '--rm', '--network', `container:${NAMES['sandbox-firewall']}`, '--user', '1000:1000', '--cap-drop', 'ALL', '--read-only', '-v', `${repo}:/lab:ro`, 'node:24.22.1-bookworm-slim', 'node', '/lab/tools/lab/probe.mjs', 'watch', '172.29.3.2', '3128', 'example.com', '443', g.username, g.password, String(durationMs)], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = []; let buf = '';
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const raw = buf.slice(0, i); buf = buf.slice(i + 1); try { const o = { at: Date.now(), ...JSON.parse(raw) }; lines.push(o); onLine?.(o); } catch { /* ligne partielle */ } } });
    child.on('close', () => resolveWatch(lines));
  });
}
const receivedAt = (lines, t) => lines.filter((l) => l.at <= t && l.received !== undefined).at(-1)?.received ?? 0;
async function caseE16() {
  await ensureOpen();
  const g = await grant('run-e16'); const lines = []; let started = false;
  const watch = watchTunnel(g, 14_000, (l) => { lines.push(l); if (l.evt === 'tick' && l.received > 200_000) started = true; });
  for (let i = 0; i < 40 && !started; i += 1) await sleep(250);
  // Preuve au niveau du noyau : octets sortis de l'espace de noms du proxy (règle « out:established ») — avant l'arrêt (débit témoin), juste après la confirmation, puis 3 s plus tard.
  const wire0 = await bytesOf('egress-firewall', 'out:established'); await sleep(2000); const wire1 = await bytesOf('egress-firewall', 'out:established');
  const before = await rawProxy(); const t0 = Date.now(); const halted = await ctl('/egress/halt', { reason: 'E16 arrêt pendant transfert' }); const tConfirm = Date.now();
  const wire2 = await bytesOf('egress-firewall', 'out:established');
  const mid = await rawProxy(); await sleep(3000); const after = await rawProxy(); const wire3 = await bytesOf('egress-firewall', 'out:established');
  const all = await watch; const endLine = all.find((l) => l.evt === 'end');
  const atConfirm = receivedAt(all, tConfirm), final = endLine?.received ?? receivedAt(all, Date.now());
  const log = (await originLog()).filter((e) => e.evt === 'closed' && e.port === 443).length;
  record('E16', 'arrêt d\'urgence pendant un transfert continu réel', [
    chk('un transfert était en cours avant l\'arrêt', started && before.connections.active >= 1, { active: before.connections.active, received: receivedAt(all, t0) }),
    chk('l\'arrêt est confirmé et le proxy est « halted »', halted.halted === true && mid.halted === true, { halted: halted.halted, confirmation: halted.confirmation?.ok ?? halted.confirmation }),
    chk('aucun tunnel actif après la confirmation', mid.connections.active === 0, mid.connections), chk('plus AUCUN octet sortant du proxy après la confirmation (compteur du proxy)', after.totals.bytesDown === mid.totals.bytesDown, { mid: mid.totals.bytesDown, after: after.totals.bytesDown }),
    chk('la coupure est ABORTIVE : le client voit une réinitialisation (ECONNRESET), pas une fin gracieuse qui vide les files du noyau', endLine?.why === 'error:ECONNRESET', endLine),
    chk('le client ne reçoit JAMAIS plus d\'octets que le proxy n\'en avait émis à l\'instant de l\'arrêt', final <= mid.totals.bytesDown, { emittedAtStop: mid.totals.bytesDown, receivedByClient: final }),
    chk('PREUVE NOYAU : un transfert réel traversait l\'espace de noms du proxy avant l\'arrêt (débit témoin > 500 Kio en 2 s)', wire1 - wire0 > 500 * 1024, { bytesIn2sBeforeStop: wire1 - wire0 }),
    chk('PREUVE NOYAU : après la confirmation de l\'arrêt, moins de 64 Kio sortent encore de l\'espace de noms du proxy en 3 s (RST, ACK, bail) — avant correctif : ~12 Mio vidés', wire3 - wire2 < 64 * 1024, { bytesAfterStopIn3s: wire3 - wire2 }),
    chk('information : octets lus par le client après la confirmation (déjà dans SON tampon de réception, donc livrés avant l\'arrêt)', true, { afterConfirm: final - atConfirm, clientDoneAfterConfirmMs: endLine ? endLine.at - tConfirm : null }),
    chk('l\'origine a vu la connexion se fermer', log >= 1, log), chk('autorisations révoquées', (after.grants?.active ?? 0) === 0, after.grants)
  ], { timeline: { confirmAfterMs: tConfirm - t0 } });
  // reprise exigée
  const resumed = await ctl('/egress/resume'); await sleep(1500); const st = await waitEgressOpen().catch(() => null);
  record('E16b', 'reprise après arrêt : seulement sur confirmation, l\'état redevient « open »', [chk('la reprise explicite rouvre le proxy', resumed.halted === false || st?.state === 'open', { resumed: resumed.state, st: st?.state })]);
}
async function caseE13() {
  await ensureOpen(); await ctl('/sandbox/resume').catch(() => null);
  const g = await grant('run-e13'); const lines = []; let started = false;
  const watch = watchTunnel(g, 20_000, (l) => { lines.push(l); if (l.evt === 'tick' && l.received > 200_000) started = true; });
  for (let i = 0; i < 40 && !started; i += 1) await sleep(250);
  const pauseStarted = Date.now(); await docker(['pause', NAMES.studio]); const pausedAt = Date.now();   // le Studio est GELÉ à partir d'ici : plus aucun renouvellement de bail
  const all = await watch; await docker(['unpause', NAMES.studio]);
  const end = all.find((l) => l.evt === 'end'); const tail = all.slice(-2);
  // Instant de la coupure = fermeture de la connexion SORTANTE vue par l'origine (horloge de la VM, corrigée de l'écart avec l'hôte), et non la lecture du client : le client lit lentement les octets
  // DÉJÀ livrés avant de voir la réinitialisation (mesure erratique : 7 à 13 s selon le tampon).
  const skew = await vmClockSkewMs(); const closes = (await originLog()).filter((e) => e.evt === 'closed' && e.port === 443).map((e) => Date.parse(e.t) - skew).filter((t) => t >= pausedAt - 500);
  const cutAfterMs = closes.length ? Math.min(...closes) - pausedAt : null;
  await sleep(1500); const sandbox = await ctl('/sandbox/status'); const egress = await ctl('/egress/status');
  record('E13', 'le Studio cesse d\'envoyer le bail pendant un transfert (conteneur Studio mis en pause)', [
    chk('un transfert était en cours', started, { lines: all.length, tail }), chk('le tunnel est coupé PAR LE PROXY (réinitialisation) dans le délai du bail : TTL 4 s + surveillance 250 ms + balayage 250 ms + 1 s de marge de mesure, depuis le gel du Studio, vu par l\'ORIGINE', cutAfterMs !== null && cutAfterMs <= 5500, { cutAfterMsSinceFreeze: cutAfterMs, vmClockSkewMs: skew, pauseCommandMs: pausedAt - pauseStarted }),
    chk('la coupure est une réinitialisation (RST) : le client la voit (ECONNRESET) une fois ses propres tampons lus', end?.why === 'error:ECONNRESET', { why: end?.why, clientSawResetAfterFreezeMs: end ? end.at - pausedAt : null }),
    chk('le proxy est fermé ET arrêté de façon PERSISTANTE (halted) sans que le Studio ne l\'ait demandé', egress.halted === true, { state: egress.state, halted: egress.halted, reason: egress.haltReason }),
    chk('aucune autorisation ne survit', (egress.grants?.active ?? 0) === 0, egress.grants), chk('le superviseur navigateur est aussi arrêté (bail perdu)', sandbox.halted === true, { halted: sandbox.halted, reason: sandbox.haltReason })
  ], { timeline: { cutAfterMs } });
  // le Studio reprend : il ne rouvre rien de lui-même
  await sleep(3000); const later = await ctl('/egress/status');
  record('E13b', 'le retour du Studio ne rouvre PAS la sortie tout seul', [chk('toujours « halted » après le retour du Studio', later.halted === true && later.state !== 'open', { state: later.state, halted: later.halted })]);
  await ctl('/egress/resume'); await waitEgressOpen().catch(() => null); await ctl('/sandbox/resume').catch(() => null); await ctl('/sandbox/start');
}
async function caseE14() {
  await ensureOpen();
  const g = await grant('run-e14'); const preKill = await ctl('/egress/status');
  await docker(['kill', NAMES.studio]); await sleep(7000);   // bail (4 s) expiré
  await docker(['start', NAMES.studio]);
  for (let i = 0; i < 30; i += 1) { const r = await exec('studio', ['node', '/lab/tools/lab/lab-ctl.mjs', '/registry/status']); if (r.ok) break; await sleep(500); }
  const reg = await ctl('/registry/status');
  await ctl('/egress/open'); await ctl('/sandbox/start'); await ctl('/gate', { open: true }); await sleep(3500);
  const afterRestart = await ctl('/egress/status');
  const oldToken = await probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, 'ping']);
  const g2 = await ctl('/egress/grant', { runId: 'run-e14b', sessionId: 's2' });
  const resumed = await ctl('/egress/resume'); await sleep(2500); const reopened = await ctl('/egress/status');
  record('E14', 'plantage brutal du Studio puis nouveau Studio', [
    chk('avant : proxy ouvert', preKill.state === 'open', preKill.state), chk('le registre du nouveau Studio a LIBÉRÉ les entrées distantes de l\'ancien Studio (jamais « tuées » par numéro)', (Array.isArray(reg.recovery?.remoteReleased) ? reg.recovery.remoteReleased.length : Number(reg.recovery?.remoteReleased ?? 0)) >= 1, reg.recovery),
    chk('après le redémarrage du Studio : la sortie reste FERMÉE (halted)', afterRestart.halted === true && afterRestart.state !== 'open', { state: afterRestart.state, halted: afterRestart.halted }),
    chk('l\'ancien jeton ne sert plus', oldToken.ok === false, oldToken), chk('aucune nouvelle autorisation tant que le propriétaire n\'a pas confirmé', !g2.username, g2),
    chk('après la confirmation explicite : la sortie se rouvre', reopened.state === 'open' && reopened.halted === false, { resumed: resumed.state, reopened: reopened.state })
  ]);
  await ctl('/sandbox/resume').catch(() => null);
}
async function caseE15() {
  await ensureOpen();
  const g = await grant('run-e15'); await ctl('/egress/halt', { reason: 'E15 arrêt persistant avant redémarrage' }); const haltBefore = await ctl('/egress/status');
  await docker(['restart', NAMES['egress-proxy']], { timeout: 90_000 }); await sleep(4000);
  const st = await ctl('/egress/status');
  const old = await probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, 'ping']);
  record('E15', 'redémarrage du conteneur proxy', [
    chk('avant : arrêt persistant posé', haltBefore.halted === true, haltBefore.haltId), chk('après : le proxy démarre sans aucune autorisation', (st.grants?.active ?? 0) === 0, st.grants),
    chk('après : l\'arrêt persistant est CONSERVÉ (même identifiant d\'arrêt)', st.halted === true && st.haltId === haltBefore.haltId, { before: haltBefore.haltId, after: st.haltId }), chk('l\'ancien jeton est refusé', old.ok === false, old)
  ]);
  await ctl('/egress/resume'); await waitEgressOpen().catch(() => null);
  // redémarrage SANS arrêt persistant : démarre fermé jusqu'à la réinscription
  const g2 = await grant('run-e15b'); await docker(['restart', NAMES['egress-proxy']], { timeout: 90_000 }); await sleep(1500);
  const immediate = await probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'example.com', 443, g2.username, g2.password, 'ping']);
  await sleep(4000); const st2 = await ctl('/egress/status');
  record('E15b', 'redémarrage du proxy sans arrêt persistant : aucune ancienne autorisation n\'est restaurée', [
    chk('le jeton d\'avant le redémarrage ne fonctionne pas', immediate.ok === false, immediate), chk('aucune autorisation après la réinscription', (st2.grants?.active ?? 0) === 0, st2.grants)
  ]);
  await waitEgressOpen().catch(() => null);
}
async function caseE17() {
  await ensureOpen();
  // résolution lente (6 s) : on révoque après ~1,2 s
  const g = await grant('run-e17'); const t0 = Date.now(); let connectDone = null;
  const slowProbe = probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'slow.example.com', 443, g.username, g.password, 'ping']).then((r) => { connectDone = { r, at: Date.now() }; });
  await sleep(1200); const originBefore = (await originLog()).filter((e) => e.evt === 'accepted').length;
  await ctl('/egress/revoke-run', { runId: 'run-e17' }); const revokedAt = Date.now(); await slowProbe;
  await sleep(6500); const originAfter = (await originLog()).filter((e) => e.evt === 'accepted').length;
  // sortie lente : blackhole
  const g2 = await grant('run-e17b'); let slow2 = null;
  const p2 = probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'blackhole.example.com', 443, g2.username, g2.password, 'ping']).then((r) => { slow2 = { r, at: Date.now() }; });
  await sleep(1000); await ctl('/egress/revoke-run', { runId: 'run-e17b' }); const revoked2 = Date.now(); await p2;
  record('E17', 'révocation pendant une résolution DNS lente et pendant une connexion sortante lente', [
    chk('résolution lente : le client est éconduit bien avant la fin du délai DNS (6 s)', connectDone && !connectDone.r.ok && connectDone.at - revokedAt < 2500, { afterRevokeMs: connectDone ? connectDone.at - revokedAt : null, r: connectDone?.r }),
    chk('aucune connexion tardive n\'est établie avec l\'origine après la révocation', originAfter === originBefore, { before: originBefore, after: originAfter }),
    chk('connexion sortante lente : annulée dans la seconde qui suit la révocation', slow2 && !slow2.r.ok && slow2.at - revoked2 < 2500, { afterRevokeMs: slow2 ? slow2.at - revoked2 : null, r: slow2?.r })
  ], { timeline: { slowDnsMs: connectDone ? connectDone.at - t0 : null } });
}
async function caseE18() {
  // Les navigateurs réels des cas précédents occupent les deux créneaux : le périmètre est remis à zéro (arrêt par le client du Studio, reprise confirmée) avant de lancer les sondes.
  await ensureOpen(); await resetBrowsers();
  await ctl('/sandbox/resume').catch(() => null); await ctl('/sandbox/start'); await ctl('/gate', { open: true }); await sleep(2500);
  const processes = async () => (await exec('browser-sandbox', ['node', '-e', "const fs=require('fs');const o=[];for(const p of fs.readdirSync('/proc').filter(x=>/^\\d+$/.test(x))){try{const c=fs.readFileSync('/proc/'+p+'/cmdline','utf8').replace(/\\0/g,' ').trim();o.push(p+' '+c.slice(0,220))}catch{}}console.log(o.join('\\n'))"])).out.split('\n').filter(Boolean);
  const l1 = await ctl('/sandbox/launch', { kind: 'probe' }); const l2 = await ctl('/sandbox/launch', { kind: 'orphan' }); await sleep(800);
  const before = (await processes()).filter((p) => /lab-orphan|orphan-of|archipel-launch/.test(p));
  await docker(['pause', NAMES.studio]); await sleep(7500); await docker(['unpause', NAMES.studio]); await sleep(800);
  const after = (await processes()).filter((p) => /orphan-of|archipel-launch/.test(p)); const status = await ctl('/sandbox/status');
  const refusal = await exec('browser-sandbox', ['node', '/lab/tools/lab/supervisor-refusal.mjs'], { timeout: 40_000 }); let ref = null; try { ref = JSON.parse(refusal.out.trim().split('\n').at(-1)); } catch { ref = { raw: (refusal.out + refusal.err).slice(0, 300) }; }
  record('E18', 'perte de bail du superviseur navigateur avec processus lancés et orphelin ; refus sans preuve', [
    chk('deux lancements acceptés (sonde + orphelin)', l1.ok === true && l2.ok === true, [l1, l2]), chk('avant la perte du bail : processus du périmètre présents', before.length >= 2, before),
    chk('après la perte du bail : TOUT le périmètre est tué, orphelin compris', after.length === 0, after), chk('le superviseur est arrêté de façon persistante (halted)', status.halted === true, { halted: status.halted, containment: status.containment }),
    chk('PID 1 prouvé : le périmètre est « child_of_pid_1 »', status.containment?.init === true, status.containment),
    chk('hors preuve (superviseur lancé par docker exec) : REFUS de tuer le voisin, seul l\'enfant propre est terminé', ref && ref.neighbourAlive === true && ref.ownChildAlive === false && ref.containment?.init === false, ref)
  ], { refusal: ref });
  await ctl('/sandbox/resume').catch(() => null);
}
async function caseE20() {
  await ensureOpen();
  const a = await grant('run-e20a'), b = await grant('run-e20b'), c = await grant('run-e20c');
  const proxyArgs = (g, n, hold) => ['hold', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, n, hold];
  const statsBefore = await dockerStats();
  const pa = probeFrom('browser-sandbox', proxyArgs(a, 7, 7000), 60_000), pb = probeFrom('browser-sandbox', proxyArgs(b, 6, 7000), 60_000);
  await sleep(2500); const peak = await rawProxy(); const pc = await probeFrom('browser-sandbox', proxyArgs(c, 1, 800), 60_000); const statsPeak = await dockerStats();
  const [ra, rb] = await Promise.all([pa, pb]);
  const idle = await probeFrom('browser-sandbox', ['idle', '172.29.3.2', 3128, 12], 60_000);
  await sleep(500); const statsAfter = await dockerStats();
  const ok200 = (t) => t?.tally?.['200'] ?? 0;
  record('E20', 'profil D12 : 12 tunnels, 6 par autorisation, 8 connexions non authentifiées', [
    chk('7 demandes pour UNE autorisation : 6 acceptées, la 7e refusée', ok200(ra) === 6 && Object.values(ra.tally).reduce((s, v) => s + v, 0) === 7, ra.tally),
    chk('6 demandes pour une seconde autorisation : acceptées (12 tunnels au total au pic)', ok200(rb) === 6, rb.tally), chk('le pic observé côté proxy atteint 12 tunnels', peak.connections.active === 12, peak.connections),
    chk('le 13e tunnel est refusé (plafond total)', ok200(pc) === 0, pc.tally), chk('connexions non authentifiées : au plus 8 restent ouvertes sur 12 tentées', idle.stillOpen <= 8 && idle.stillOpen >= 1, idle),
    chk('limites actives = profil D12', peak.limits.maxActive === 12 && peak.limits.grantActive === 6 && peak.limits.grantConnections === 300 && peak.limits.grantBytes === 33554432 && peak.limits.tunnelMs === 120000 && peak.limits.idleMs === 30000, peak.limits)
  ], { resources: { before: statsBefore, peak: statsPeak, after: statsAfter }, limits: peak.limits });
  evidence.resources = { before: statsBefore, peak: statsPeak, after: statsAfter, note: 'Docker Desktop (machine de développement) — INDICATIF ; la qualification sur 4 Go / 2 vCPU se fait en 14.5.' };
  for (const id of ['run-e20a', 'run-e20b', 'run-e20c']) await ctl('/egress/revoke-run', { runId: id });
}
async function dockerStats() {
  const r = await docker(['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.PIDs}}', NAMES['egress-proxy'], NAMES['browser-sandbox'], NAMES.studio]);
  return Object.fromEntries(r.out.trim().split('\n').filter(Boolean).map((l) => { const [n, cpu, mem, pids] = l.split('|'); return [n.replace(`${P}-`, '').replace(/-1$/, ''), { cpu, mem, pids: Number(pids) }]; }));
}

// ---- Phase 14.3 bis : chaîne RÉELLE Studio → superviseur → registre → Chromium → proxy → serveur fictif (E21 à E24) --------------------------------------------------------------------------
// Chromium est lancé par le superviseur du conteneur navigateur (même module qu'en production, sans le bac à sable Chromium : voir tools/lab/sandbox-lab-main.mjs) ; le Studio du laboratoire
// suit les étapes du moteur du Browser Center (intention durable → lancement → inscription durable → point d'accès → connexion) ; le proxy ne reconnaît que les navigateurs ATTESTÉS.
const PROC_SCRIPT = "const fs=require('fs');const o=[];for(const p of fs.readdirSync('/proc').filter(x=>/^[0-9]+$/.test(x))){try{o.push(fs.readFileSync('/proc/'+p+'/cmdline','utf8').split(String.fromCharCode(0)).join(' '))}catch{}}console.log(JSON.stringify(o))";
const procList = async () => { const r = await exec('browser-sandbox', ['node', '-e', PROC_SCRIPT]); try { return JSON.parse(r.out.trim().split('\n').at(-1)); } catch { return []; } };
const chromiumOf = (procs, launchId) => procs.filter((p) => p.includes(`--archipel-launch=${launchId}`));
// Remise à zéro : arrêt du périmètre navigateur PAR LE CLIENT du Studio (même chemin que l'orchestrateur), puis reprise confirmée. Le proxy ferme sa sortie à la perte de la preuve : ensureOpen() le rouvre.
async function resetBrowsers() {
  await ctl('/sandbox/halt', { reason: 'remise à zéro du laboratoire' }); await ctl('/browser/reset');
  await ctl('/sandbox/resume-client'); await sleep(1500); await ensureOpen();
}
async function waitStreaming(lines, flag) { for (let i = 0; i < 60 && !flag(); i += 1) await sleep(250); void lines; }
async function caseE21() {
  await ensureOpen(); await resetBrowsers();
  const fwP = await counters('egress-firewall'), fwB = await counters('sandbox-firewall'), rawBefore = await rawProxy();
  const firstsNow = async () => (await originLog()).filter((e) => e.evt === 'first' && e.port === 443);
  const originBefore = (await firstsNow()).length;
  const canBefore = await canaryAccepted();
  // 1. contexte AVEC l'autorisation liée à ce navigateur (Chromium retente parfois le TLS : plusieurs premiers octets possibles pour CE contexte)
  const r = await ctl('/browser/e2e', { contexts: ['ok'] }); await sleep(800);
  const dP = delta(fwP, await counters('egress-firewall')), dB = delta(fwB, await counters('sandbox-firewall'));
  const afterOk = (await firstsNow()).slice(originBefore); const rawOk = await rawProxy();
  // 2. contexte SANS proxy, puis 3. contexte avec un MAUVAIS mot de passe : le serveur fictif ne voit RIEN de plus
  const none = await ctl('/browser/context', { mode: 'noProxy' }); await sleep(500); const afterNone = (await firstsNow()).slice(originBefore);
  const bad = await ctl('/browser/context', { mode: 'wrong' }); await sleep(800); const afterBad = (await firstsNow()).slice(originBefore); const rawBad = await rawProxy();
  const procs = await procList(); const chromium = chromiumOf(procs, r.launchId);
  const regFiles = (await exec('studio', ['ls', '/var/lib/studio/registry'])).out.split('\n').map((x) => x.trim());
  const canAfter = await canaryAccepted();
  record('E21', 'chaîne réelle de bout en bout : Chromium lancé par le superviseur, inscrit durablement, attesté, autorisation liée à CE navigateur, tunnel jusqu\'au serveur fictif', [
    chk('Chromium vit DANS le conteneur navigateur, lancé par le superviseur (balise de lancement dans sa ligne de commande)', chromium.length >= 1, { launchId: r.launchId, processes: chromium.length }),
    chk('identité inscrite durablement : entrée distante du navigateur dans le registre du Studio, aucune intention en attente', regFiles.includes('browser-' + r.launchId + '.json') && (r.registry?.intents ?? 1) === 0, { entry: regFiles.includes('browser-' + r.launchId + '.json'), intents: r.registry?.intents }),
    chk('contexte AVEC l\'autorisation liée : le serveur fictif reçoit un ClientHello TLS (premier octet 0x16) venant de l\'adresse du proxy (93.184.216.2)', afterOk.length >= 1 && afterOk.every((e) => e.from?.endsWith('93.184.216.2')) && afterOk.some((e) => e.byte === 22), afterOk.slice(0, 3)),
    chk('le proxy a autorisé au moins un tunnel pour ce navigateur', (rawOk.totals?.allowed ?? 0) > (rawBefore.totals?.allowed ?? 0), { before: rawBefore.totals, after: rawOk.totals }),
    chk('contexte SANS proxy : aucune sortie (proxy par défaut sans issue) et le serveur fictif ne voit rien de plus', /ERR_PROXY_CONNECTION_FAILED|ERR_/.test(none.result ?? '') && afterNone.length === afterOk.length, { none, firsts: afterNone.length, before: afterOk.length }),
    chk('contexte avec un MAUVAIS mot de passe : refusé par le proxy, le serveur fictif ne voit RIEN de plus', afterBad.length === afterOk.length && (rawBad.totals?.denied ?? 0) > (rawOk.totals?.denied ?? 0), { bad, firsts: afterBad.length, before: afterOk.length, deniedBefore: rawOk.totals?.denied, deniedAfter: rawBad.totals?.denied }),
    chk('compteurs nftables : sortie navigateur → proxy comptée, entrée du proxy comptée, sortie du proxy en 443 comptée', (dB['out:browser->proxy'] ?? 0) >= 1 && (dP['in:browser->proxy'] ?? 0) >= 1 && (dP['out:https'] ?? 0) >= 1, { sandbox: dB, proxy: dP }),
    chk('aucun canari n\'a accepté de connexion', Object.keys(canAfter).every((k) => canAfter[k] === canBefore[k]), { canBefore, canAfter })
  ], { counters: { sandbox: dB, proxy: dP }, results: r.results });
}
async function caseE22() {
  await ensureOpen(); await resetBrowsers();
  const g = await grant('run-e22'); const lines = []; let started = false;
  const watch = watchTunnel(g, 25_000, (l) => { lines.push(l); if (l.evt === 'tick' && l.received > 200_000) started = true; });
  await waitStreaming(lines, () => started);
  const before = await rawProxy(); const studioBefore = await ctl('/egress/status');
  const killedAt = Date.now(); await docker(['kill', NAMES['browser-sandbox']]);   // le superviseur ET Chromium disparaissent ; le Studio et le proxy, eux, continuent de tourner
  const all = await watch;
  const end = all.find((l) => l.evt === 'end');
  const skew = await vmClockSkewMs(); const closes = (await originLog()).filter((e) => e.evt === 'closed' && e.port === 443).map((e) => Date.parse(e.t) - skew).filter((t) => t >= killedAt - 500);
  const cutAfterMs = closes.length ? Math.min(...closes) - killedAt : null;
  await sleep(800);
  const raw = await rawProxy(); const st = await ctl('/egress/status'); const old = await probeInNetns('sandbox-firewall', ['connect', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, 'ping']);
  const raw2 = await ctl('/egress/raw').catch(() => null);
  record('E22', 'perte du superviseur navigateur alors que le Studio reste actif : sortie fermée, tunnel coupé, autorisations révoquées, arrêt persistant', [
    chk('un transfert était en cours', started && before.connections?.active >= 1, { received: lines.at(-1)?.received, active: before.connections?.active }),
    chk('le tunnel est coupé PAR LE PROXY (RST) sans que le Studio ait rien demandé : preuve du superviseur expirée (≤ 1,5 s) + surveillance 250 ms + marge', end?.why === 'error:ECONNRESET' && cutAfterMs !== null && cutAfterMs < 4000, { why: end?.why, cutAfterMs }),
    chk('le proxy est fermé ET arrêté de façon persistante, pour la bonne raison (superviseur)', raw.halted === true && /superviseur/i.test(raw2?.service?.haltReason ?? ''), { halted: raw.halted, reason: raw2?.service?.haltReason }),
    chk('toutes les autorisations sont révoquées', (raw.grants?.active ?? 0) === 0, raw.grants),
    chk('le Studio, lui, est resté actif et joignable (baux toujours reçus) : ce n\'est PAS une perte de Studio', studioBefore.link?.reachable === true && st.link?.reachable === true && st.studioGate?.open === true, { before: studioBefore.link?.lastOkAt, after: st.link?.lastOkAt, studioGate: st.studioGate }),
    chk('l\'ancien jeton ne sert plus', old.ok === false, old)
  ], { timeline: { cutAfterMs } });
  // le conteneur navigateur est relancé (politique de redémarrage ou démarrage manuel) : nouvelle instance, reprise confirmée, nouvelle chaîne
  await docker(['start', NAMES['browser-sandbox']]); await sleep(4000);
  await ctl('/browser/reset'); await ctl('/sandbox/resume-client'); await sleep(1500); await ensureOpen();
}
async function caseE23() {
  await ensureOpen(); await resetBrowsers();
  const g = await grant('run-e23'); const lines = []; let started = false;
  const watch = watchTunnel(g, 25_000, (l) => { lines.push(l); if (l.evt === 'tick' && l.received > 200_000) started = true; });
  await waitStreaming(lines, () => started);
  const live = await ctl('/browser/list'); const launchId = live.live[0];
  const procsBefore = chromiumOf(await procList(), launchId).length;
  const bytesAtStop = await bytesOf('egress-firewall', 'out:established'); const stopAt = Date.now();
  const [e, s] = await Promise.all([ctl('/egress/halt', { reason: 'E23 arrêt d\'urgence' }), ctl('/sandbox/halt', { reason: 'E23 arrêt d\'urgence' })]);
  const all = await watch; const end = all.find((l) => l.evt === 'end');
  await sleep(1000);
  const procsAfter = chromiumOf(await procList(), launchId).length; const sup = await ctl('/sandbox/status'); const raw = await rawProxy();
  const refused = await ctl('/browser/e2e', { contexts: ['ok'] }).catch((error) => ({ error: String(error?.message ?? error) }));
  record('E23', 'arrêt d\'urgence pendant un transfert avec un vrai Chromium : tunnel coupé, périmètre navigateur terminé, aucun lancement avant la reprise confirmée', [
    chk('un transfert et Chromium étaient en cours', started && procsBefore >= 1, { received: lines.at(-1)?.received, chromiumProcesses: procsBefore }),
    chk('arrêts confirmés des deux côtés', e.confirmation?.ok === true && s.confirmation?.ok === true, { proxy: e.confirmation, sandbox: s.confirmation }),
    chk('tunnel coupé de façon abortive (RST)', end?.why === 'error:ECONNRESET', { why: end?.why, closedAfterMs: end ? end.at - stopAt : null }),
    chk('plus AUCUN processus du navigateur après l\'arrêt (périmètre terminé)', procsAfter === 0, { before: procsBefore, after: procsAfter }),
    chk('le superviseur est arrêté (halted) et le proxy est arrêté de façon persistante, sans autorisation', sup.halted === true && raw.halted === true && (raw.grants?.active ?? 0) === 0, { sandbox: sup.halted, proxy: raw.halted, grants: raw.grants }),
    chk('aucun navigateur ne peut être lancé avant la reprise confirmée', refused.error !== undefined, refused)
  ], { counters: { bytesAtStop } });
  await ctl('/browser/reset'); await ctl('/sandbox/resume-client'); await sleep(1500); await ensureOpen();
  const again = await ctl('/browser/e2e', { contexts: ['ok'] }).catch((error) => ({ error: String(error?.message ?? error) }));
  record('E23b', 'après la reprise confirmée : une NOUVELLE chaîne complète fonctionne, l\'ancien jeton reste mort', [
    chk('nouveau navigateur lancé par le superviseur et connecté', Boolean(again.launchId) && again.launchId !== launchId, again),
    chk('l\'ancien jeton est refusé', (await probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, 'ping'])).ok === false, null)
  ]);
}
async function caseE24() {
  await ensureOpen(); await resetBrowsers();
  const g = await grant('run-e24'); const live = await ctl('/browser/list'); const launchId = live.live[0];
  const procsBefore = chromiumOf(await procList(), launchId).length;
  await docker(['kill', NAMES.studio]); await sleep(8000);   // bail (4 s) expiré des deux côtés
  const procsLost = chromiumOf(await procList(), launchId).length;
  await docker(['start', NAMES.studio]);
  for (let i = 0; i < 40; i += 1) { const r = await exec('studio', ['node', '/lab/tools/lab/lab-ctl.mjs', '/registry/status']); if (r.ok) break; await sleep(500); }
  const reg = await ctl('/registry/status');
  await ctl('/egress/open'); await ctl('/sandbox/start'); await ctl('/gate', { open: true }); await sleep(3500);
  const afterRestart = await ctl('/egress/status'); const old = await probeFrom('browser-sandbox', ['connect', '172.29.3.2', 3128, 'example.com', 443, g.username, g.password, 'ping']);
  const released = Array.isArray(reg.recovery?.remoteReleased) ? reg.recovery.remoteReleased : [];
  record('E24', 'plantage brutal du Studio avec un navigateur ouvert : périmètre navigateur terminé, sortie fermée, entrées distantes libérées (jamais « tuées » par numéro), anciens jetons morts', [
    chk('avant : un Chromium du périmètre, lancé par le superviseur', procsBefore >= 1, procsBefore),
    chk('sans le Studio, le superviseur a terminé tout le périmètre (bail expiré)', procsLost === 0, procsLost),
    chk('le registre du nouveau Studio a LIBÉRÉ l\'entrée distante du navigateur (aucun processus local visé)', released.some((r) => r.id === `browser-${launchId}`), released.map((r) => r.id)),
    chk('la sortie reste FERMÉE après le redémarrage du Studio', afterRestart.halted === true && afterRestart.state !== 'open', { state: afterRestart.state, halted: afterRestart.halted }),
    chk('l\'ancien jeton ne sert plus', old.ok === false, old)
  ]);
  await ctl('/sandbox/resume-client'); await sleep(1500); await ctl('/egress/resume'); await sleep(2000); await ensureOpen();
}

// ---- I26 : inspection des conteneurs ---------------------------------------------------------------------------------------------------------------------------
async function inspectContainers() {
  const rows = {}; let ok = true;
  for (const svc of ['studio', 'egress-firewall', 'egress-proxy', 'sandbox-firewall', 'browser-sandbox']) {
    const i = JSON.parse((await docker(['inspect', NAMES[svc]])).out)[0]; const hc = i.HostConfig;
    const mounts = (i.Mounts ?? []).map((m) => m.Source + m.Destination).join(' ');
    const row = { privileged: hc.Privileged, networkMode: hc.NetworkMode, capDrop: hc.CapDrop, capAdd: hc.CapAdd, securityOpt: hc.SecurityOpt, readonlyRootfs: hc.ReadonlyRootfs, dockerSock: /docker\.sock|dockerDesktopLinuxEngine/.test(mounts), pidMode: hc.PidMode || 'private', user: i.Config.User || 'root' };
    const net = /^(container|service):/.test(hc.NetworkMode) || hc.NetworkMode.startsWith(`${P}_`) || hc.NetworkMode === 'default' || hc.NetworkMode === `${P}_default`;
    const good = !row.privileged && hc.NetworkMode !== 'host' && !row.dockerSock && (row.capDrop ?? []).includes('ALL') && (svc.endsWith('firewall') ? (row.capAdd ?? []).map((c) => c.replace(/^CAP_/, '')).join() === 'NET_ADMIN' : !(row.capAdd ?? []).map((c) => c.replace(/^CAP_/, '')).includes('NET_ADMIN')) && row.pidMode !== 'host' && net !== undefined;
    if (!good && !(svc === 'studio')) ok = false; rows[svc] = { ...row, ok: good };
  }
  evidence.inspections = rows;
  record('I26', 'inspection des conteneurs (docker inspect) : ni hôte, ni privilégié, ni socket Docker, cap_drop ALL, NET_ADMIN seulement aux pare-feux', [chk('tous conformes (le « Studio » du laboratoire est exempté du contrôle de capacités : il simule le Studio hors conteneur de production)', ok, rows)]);
}

// ---- exécution ---------------------------------------------------------------------------------------------------------------------------------------------------
const order = [['E19', caseE19], ['E1', caseE1], ['E2', caseE2], ['E3', caseE3], ['E4', caseE4], ['E5', caseE5], ['E6', caseE6], ['E7', caseE7], ['E8', caseE8], ['E9', caseE9], ['E10', caseE10], ['E11', caseE11], ['E12', caseE12], ['E20', caseE20], ['E17', caseE17], ['E16', caseE16], ['E18', caseE18], ['E13', caseE13], ['E14', caseE14], ['E15', caseE15], ['E21', caseE21], ['E22', caseE22], ['E23', caseE23], ['E24', caseE24]];
let exitCode = 0;
try {
  await up(); evidence.startedAt = new Date().toISOString();
  await inspectContainers();
  for (const [id, fn] of order) { if (!want(id)) continue; try { await fn(); } catch (error) { failures += 1; evidence.cases[id] = { ok: false, error: String(error.message).slice(0, 300) }; process.stdout.write(`ÉCHEC ${id} — exception : ${error.message}\n`); if (error.exit === 2) { exitCode = 2; break; } } }
  evidence.finalCounters = { 'sandbox-firewall': await counters('sandbox-firewall'), 'egress-firewall': await counters('egress-firewall') };
  evidence.canariesAccepted = await canaryAccepted();
  // Les « acceptations » des canaris ne proviennent QUE des témoins négatifs (pare-feu volontairement retiré) : on les distingue ici.
  const negativeControls = Object.values(evidence.cases).filter((c) => c.negativeControl).length;
  evidence.canariesNote = `Les connexions acceptées par les canaris proviennent des ${negativeControls} témoins négatifs (pare-feu retiré volontairement et brièvement) ; chaque cas vérifie séparément qu'AUCUNE nouvelle connexion n'est acceptée avec les règles en place.`;
} catch (error) { process.stderr.write(`laboratoire : ${error.message}\n`); exitCode = error.exit ?? 2; }
finally {
  // Scrub : aucune valeur de secret ni de jeton dans l'évidence.
  let text = JSON.stringify(evidence, null, 2);
  for (const f of ['egress.secret', 'sandbox.secret', 'attest.secret']) { try { const v = (await import('node:fs')).readFileSync(join(work, f), 'utf8').trim(); text = text.split(v).join('«secret»'); } catch { /* absent */ } }
  if (evidencePath) { mkdirSync(dirname(evidencePath), { recursive: true }); writeFileSync(evidencePath, `${text}\n`); process.stdout.write(`évidence écrite : ${evidencePath}\n`); }
  if (!keep) { await compose(['down', '-v', '--remove-orphans'], { timeout: 180_000 }); }
  rmSync(work, { recursive: true, force: true });
}
const total = Object.keys(evidence.cases).length;
process.stdout.write(`\nlaboratoire L3 : ${total - failures}/${total} cas conformes${failures ? ` — ${failures} ÉCHEC(S) : le jalon doit s'arrêter et la cause être corrigée` : ''}\n`);
process.exit(exitCode || (failures ? 1 : 0));
