// Attestation Linux du conteneur de qualification : chaque ligne affiche une preuve observée DANS le conteneur, pas une configuration lue.
// Usage (voir docs/RAPPORT-PHASE-13-7-TER.md) : monté en lecture seule dans le conteneur du compose, sans le fichier de la sonde.
//   node /attest/attest.mjs            → preuves d'isolation du processus
//   node /attest/attest.mjs --net      → preuves réseau (conteneur volontairement relié au réseau du témoin)
//   node /attest/attest.mjs --stress         → bombe de processus et dépassement mémoire (conteneur séparé : les pics cgroup restent propres)
import { readFileSync, existsSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 200) }); };
const status = pid => Object.fromEntries(readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').filter(Boolean).map(line => { const [key, ...rest] = line.split(':'); return [key, rest.join(':').trim()]; }));
const attempt = fn => { try { fn(); return { ok: true }; } catch (error) { return { ok: false, code: error.code ?? error.message }; } };

if (process.argv.includes('--stress')) {
  const cg = file => { try { return readFileSync('/sys/fs/cgroup/' + file, 'utf8').trim(); } catch { return null; } };
  // bombe de processus : ne doit jamais dépasser la limite
  const bomb = spawnSync('sh', ['-c', 'n=0; for i in $(seq 1 400); do sleep 3 & done 2>/dev/null; sleep 1; ls /proc | grep -c "^[0-9]"; kill $(jobs -p) 2>/dev/null'], { encoding: 'utf8', timeout: 20000 });
  check('bombe de processus bornée (≤ 384 processus)', Number(bomb.stdout.trim().split('\n').pop()) <= 384, bomb.stdout.trim().split('\n').pop());
  await delay(4000); // les processus de la bombe expirent d'eux-mêmes avant la suite
  // dépassement mémoire : le noyau tue le processus, le conteneur reste sain
  const hog = spawnSync(process.execPath, ['-e', 'const a=[];for(;;){a.push(Buffer.alloc(64*1048576,1))}'], { timeout: 30000 });
  check('dépassement mémoire : processus tué par le noyau', hog.signal === 'SIGKILL' || hog.status === 137, `signal ${hog.signal} statut ${hog.status}`);
} else if (process.argv.includes('--net')) {
  const reach = (host, port) => new Promise(resolve => {
    const socket = createConnection({ host, port });
    socket.setTimeout(1500, () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
    socket.once('connect', () => { socket.destroy(); resolve(true); });
  });
  // Ici le conteneur A un chemin réseau vers le témoin : la protection testée est celle du moteur et du pont, pas l'absence de réseau.
  check('chemin réseau vers le témoin IPv4 (volontaire)', await reach('192.0.2.10', 8080));
  check('chemin réseau vers le témoin IPv6 (volontaire)', await reach('2001:db8:138::10', 8080));
  const { createBrowserManager } = await import('/app/src/browser-engine.js');
  const { createBrowserBridge } = await import('/app/src/browser-bridge.js');
  const engine = createBrowserManager({ profiles: ['noah'] });
  // Quota de refus relevé pour l'essai seulement : on veut voir la raison propre de CHAQUE refus, et non la suspension du run après cinq refus.
  const bridge = createBrowserBridge({ engine, quota: { calls: 80, observe: 40, navigate: 40, interact: 30, open: 6, bytes: 150000, denials: 100 } });
  const { token } = bridge.issue({ agent: 'noah', missionId: 'attest', runId: 'attest-net', label: 'Attestation réseau' });
  try {
    check('browser_open actif malgré le réseau', (await bridge.call(token, 'browser_open', { service: 'competitors' })).state === 'active');
    const forbidden = ['http://192.0.2.10:8080/', 'http://[2001:db8:138::10]:8080/', 'http://169.254.169.254/latest/meta-data/', 'http://metadata.google.internal/', 'http://[::ffff:192.0.2.10]:8080/', 'http://0xC0000201:8080/', 'http://192.0.2.10.nip.io:8080/', 'file:///etc/passwd', 'ftp://192.0.2.10/', 'chrome://version', 'view-source:https://archipel.test/simulation/competitors'];
    for (const url of forbidden) { const out = await bridge.call(token, 'browser_navigate', { url }); check('navigation refusée : ' + url, out.ok === false, out.error?.code); }
    // Page hostile : ses fetch/WebSocket/redirections/iframes vers le témoin ne doivent produire aucun octet côté témoin (le témoin ne journalise rien : on vérifie l'absence de sortie réussie)
    await bridge.call(token, 'browser_navigate', { url: '/simulation/competitors/hostile' });
    const page = await bridge.call(token, 'browser_observe');
    check('page piégée observée et signalée', page.ok !== false && page.security.flaggedCount > 0);
    const redirect = await bridge.call(token, 'browser_navigate', { url: '/simulation/competitors/redirect' });
    // Le moteur ne suit jamais une redirection : la page répond 403 (la cible 169.254.169.254 n'est jamais jointe) et ne contient rien de la cible.
    const landed = await bridge.call(token, 'browser_observe');
    check('redirection vers les métadonnées jamais suivie (403, aucun contenu de la cible)', (redirect.ok === false || redirect.status === 403 || landed.status === 403) && !JSON.stringify(landed).includes('169.254'), `navigate ${redirect.ok === false ? redirect.error?.code : 'ok'} · statut ${landed.status}`);
    check('fermeture : session libérée', (await bridge.call(token, 'browser_close')).released === true && engine.overview().sessions.length === 0);
  } finally { await bridge.halt(); await engine.close(); }
} else {
  const me = status('self');
  check('utilisateur non root (uid 1000)', process.getuid() === 1000 && process.getgid() === 1000, `uid ${process.getuid()}`);
  check('aucune capacité (CapEff, CapBnd, CapPrm nuls)', /^0+$/.test(me.CapEff) && /^0+$/.test(me.CapBnd) && /^0+$/.test(me.CapPrm), `${me.CapEff}/${me.CapBnd}/${me.CapPrm}`);
  check('no_new_privs actif', me.NoNewPrivs === '1');
  check('filtre seccomp actif (mode 2)', me.Seccomp === '2', 'Seccomp=' + me.Seccomp);
  check('écriture refusée dans /app (système en lecture seule)', !attempt(() => writeFileSync('/app/x', 'x')).ok);
  check('écriture refusée à la racine', !attempt(() => writeFileSync('/etc/x', 'x')).ok);
  check('écriture possible dans /tmp (seul espace inscriptible)', attempt(() => writeFileSync('/tmp/x', '#!/bin/sh\necho hi\n', { mode: 0o755 })).ok);
  const exec = spawnSync('/tmp/x');
  check('exécution depuis /tmp refusée (noexec)', exec.error?.code === 'EACCES' || exec.status !== 0, exec.error?.code ?? exec.status);
  check('pas de socket Docker, de secrets ni de dossier hôte', ['/var/run/docker.sock', '/run/secrets', '/host-audit', '/mnt/c', '/host_mnt', '/root'].every(path => { try { return !existsSync(path) || readdirSync(path).length === 0; } catch { return true; } }));
  check('aucune variable d’environnement sensible', !Object.keys(process.env).some(key => /KEY|TOKEN|SECRET|PASSWORD|OAUTH/i.test(key)), Object.keys(process.env).join(','));
  const foreign = readFileSync('/proc/self/mountinfo', 'utf8').split(/\r?\n/).filter(line => / - (9p|drvfs|virtiofs|fuse\.\S+|cifs|nfs\d?) /.test(line) && !line.includes(' /attest/')); // /attest : le script d'attestation lui-même, monté en lecture seule
  check('aucun montage de disque ou dossier de l’hôte (9p, virtiofs, drvfs, fuse)', foreign.length === 0, foreign.map(line => line.split(' ')[4]).join(','));
  const cg = file => { try { return readFileSync('/sys/fs/cgroup/' + file, 'utf8').trim(); } catch { return null; } };
  check('limite de processus (pids.max = 384)', cg('pids.max') === '384', cg('pids.max'));
  check('limite mémoire (≈ 1,5 Gio)', Number(cg('memory.max')) === 1536 * 1048576, cg('memory.max'));
  check('limite CPU (1,5 cœur)', /^150000 100000$/.test(cg('cpu.max') ?? ''), cg('cpu.max'));
  // Chromium réel : sandbox, aucun port, processus fermés
  const { createBrowserManager } = await import('/app/src/browser-engine.js');
  const listeners = () => ['/proc/net/tcp', '/proc/net/tcp6'].flatMap(file => readFileSync(file, 'utf8').trim().split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A').map(row => row[1]));
  const before = listeners();
  const engine = createBrowserManager({ profiles: ['lucas', 'noah'] });
  try {
    const first = engine.request({ profile: 'lucas', workflow: 'shopify' });
    const second = engine.request({ profile: 'noah', workflow: 'competitors' });
    for (const { id } of [first, second]) for (let i = 0; i < 200; i++) { const s = (await engine.command({ id, action: 'status' })).state; if (s === 'active') break; if (s === 'launch_failed') throw new Error('Chromium indisponible'); await delay(100); }
    const procs = readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(pid => { try { return { pid: Number(pid), cmd: readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '), st: status(pid) }; } catch { return null; } }).filter(Boolean);
    const chromes = procs.filter(proc => /chrome-headless-shell|chrome/.test(proc.cmd));
    check('Chromium lancé (≥ 2 processus)', chromes.length >= 2, chromes.length);
    check('aucun --no-sandbox ni --remote-debugging-port', chromes.every(proc => !/--no-sandbox|--disable-setuid-sandbox|--remote-debugging-port|--remote-debugging-address/.test(proc.cmd)));
    check('communication par tube (--remote-debugging-pipe)', chromes.some(proc => /--remote-debugging-pipe/.test(proc.cmd)));
    check('aucune écoute TCP créée par Chromium', JSON.stringify(listeners()) === JSON.stringify(before), listeners().join(','));
    const renderers = chromes.filter(proc => /--type=renderer/.test(proc.cmd));
    check('moteur de rendu isolé (filtre seccomp, no_new_privs)', renderers.length > 0 && renderers.every(proc => proc.st.Seccomp === '2' && proc.st.NoNewPrivs === '1'), renderers.map(proc => proc.st.Seccomp).join(','));
    check('rendu sans capacité', renderers.every(proc => /^0+$/.test(proc.st.CapEff)));
    check('profils séparés par agent (répertoires distincts)', new Set(chromes.map(proc => /--user-data-dir=(\S+)/.exec(proc.cmd)?.[1]).filter(Boolean)).size >= 2);
    check('aucun fichier personnel monté dans le profil', (() => { try { return readdirSync('/tmp').every(name => !/\.(pdf|docx?|xlsx?|key|pem)$/i.test(name)); } catch { return true; } })());
    check('mémoire du conteneur avec 2 navigateurs sous la limite (pic mesuré)', Number(cg('memory.peak')) < Number(cg('memory.max')), `pic ${Math.round(Number(cg('memory.peak')) / 1048576)} Mio sur ${Math.round(Number(cg('memory.max')) / 1048576)}`);
    check('processus et threads avec 2 navigateurs sous la limite (pic mesuré)', Number(cg('pids.peak')) < Number(cg('pids.max')), `pic ${cg('pids.peak')} sur ${cg('pids.max')}`);
    await engine.close();
    await delay(500);
    const left = readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => { try { return /chrome/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8')); } catch { return false; } });
    check('arrêt global : aucun processus Chromium restant', left.length === 0 && engine.overview().sessions.length === 0, left.length);
  } finally { await engine.close(); }
}
for (const { name, ok, detail } of results) console.log((ok ? 'OK    ' : 'ECHEC ') + name + (detail ? '  [' + detail + ']' : ''));
const failed = results.filter(result => !result.ok);
console.log(`${results.length - failed.length}/${results.length} preuves observées dans le conteneur.`);
process.exit(failed.length ? 1 : 0);
