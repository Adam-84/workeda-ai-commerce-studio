// Phase 14.3 (P2) — générateur de règles nftables, transport TCP de production, et contrôles STATIQUES du déploiement à trois services. Aucun Docker ici : les règles sont éprouvées
// en conditions réelles par le laboratoire (tools/network-lab.mjs). Ces tests protègent la FORME des règles contre une régression silencieuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRIVATE_V4, dnsFromConfig, readCounters, renderRules } from '../deploy/egress/render-rules.mjs';
import { dialPinned } from '../src/egress-proxy.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');
const proxy = { role: 'proxy', browserIp: '172.29.3.3', studioIp: '172.29.1.10', proxyPort: 3128, controlPort: 8443, dns: ['93.184.216.53'] };
const browser = { role: 'browser', proxyIp: '172.29.3.2', studioIp: '172.29.2.10', proxyPort: 3128, supervisorPort: 9443 };
const chainOf = (rules, name) => { const m = new RegExp(`chain ${name} \\{([\\s\\S]*?)\\n  \\}`).exec(rules); assert.ok(m, `chaîne ${name} présente`); return m[1]; };

test('F-1 — toutes les chaînes sont en politique « drop », IPv6 est refusé EN PREMIER, chaque acceptation est étroite (adresse + port + état « new ») et commentée', () => {
  for (const topology of [proxy, browser]) {
    const rules = renderRules(topology);
    for (const name of ['input', 'forward', 'output']) assert.match(chainOf(rules, name), /policy drop;/, `${topology.role}/${name}`);
    for (const name of ['input', 'output']) {
      const body = chainOf(rules, name).split('\n').filter((l) => l.trim() && !l.includes('type filter'));
      assert.match(body[0], /meta nfproto ipv6 counter drop/, 'IPv6 refusé avant tout, loopback compris');
      assert.match(body.at(-1), /counter drop comment ".*default-drop"/, 'dernière règle : refus compté');
      for (const line of body.filter((l) => /\baccept\b/.test(l) && !/"(in|out):(lo|established)"/.test(l))) {
        assert.match(line, /ct state new/, `acceptation limitée aux nouvelles connexions : ${line.trim()}`);
        // Seule exception documentée : « out:https » du proxy (443 vers toute adresse PUBLIQUE, après le refus des plages privées).
        if (!/out:https/.test(line)) assert.match(line, /(ip saddr|ip daddr)/, `acceptation limitée à une adresse : ${line.trim()}`);
        assert.match(line, /dport \d+|dport 53|dport 443/, `acceptation limitée à un port : ${line.trim()}`);
        assert.match(line, /comment "/, `acceptation commentée : ${line.trim()}`);
      }
    }
  }
});
test('F-2 — navigateur : il ne sort que vers le proxy sur son port ; aucun DNS, aucune autre destination ; il ne reçoit que du Studio sur le port du superviseur', () => {
  const rules = renderRules(browser), out = chainOf(rules, 'output'), inn = chainOf(rules, 'input');
  const accepts = (c) => c.split('\n').filter((l) => /counter accept/.test(l) && !/:established"/.test(l));
  assert.deepEqual(accepts(out).map((l) => l.trim()), ['ip daddr 172.29.3.2 tcp dport 3128 ct state new counter accept comment "out:browser->proxy"']);
  assert.deepEqual(accepts(inn).map((l) => l.trim()), ['ip saddr 172.29.2.10 tcp dport 9443 ct state new counter accept comment "in:studio->supervisor"']);
  assert.ok(!/dport 53/.test(rules) && !/443/.test(rules.replace('9443', '')), 'ni DNS ni 443 pour le navigateur');
  assert.ok(!/@private4/.test(rules));
});
test('F-3 — proxy : DNS seulement vers le serveur désigné (UDP et TCP 53, AVANT le refus des plages privées), puis refus des plages non publiques, puis 443 seul ; contrôle réservé au Studio, proxy réservé au navigateur', () => {
  const rules = renderRules(proxy), out = chainOf(rules, 'output').split('\n').map((l) => l.trim());
  const idx = (re) => out.findIndex((l) => re.test(l));
  assert.ok(idx(/udp dport 53/) >= 0 && idx(/tcp dport 53/) >= 0);
  assert.match(out[idx(/udp dport 53/)], /ip daddr \{ 93\.184\.216\.53 \}/);
  assert.ok(idx(/dport 53/) < idx(/@private4/) && idx(/@private4/) < idx(/dport 443/) && idx(/dport 443/) < idx(/default-drop/), 'ordre : DNS désigné, refus privé, 443, refus final');
  assert.equal(out.filter((l) => /counter accept/.test(l) && !/:established"/.test(l)).length, 3, 'trois acceptations seulement en sortie : DNS UDP, DNS TCP, 443');
  const inn = chainOf(rules, 'input').split('\n').map((l) => l.trim()).filter((l) => /counter accept/.test(l) && !/:established"/.test(l));
  assert.deepEqual(inn, ['ip saddr 172.29.3.3 tcp dport 3128 ct state new counter accept comment "in:browser->proxy"', 'ip saddr 172.29.1.10 tcp dport 8443 ct state new counter accept comment "in:studio->control"']);
});
test('F-4 — la liste des plages refusées couvre RFC 1918, boucle locale, lien local (métadonnées), CGNAT, documentation, multicast et réservées', () => {
  for (const range of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8', '192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4']) assert.ok(PRIVATE_V4.includes(range), range);
  assert.ok(renderRules(proxy).includes(`elements = { ${PRIVATE_V4.join(', ')} }`));
});
test('F-5 — une topologie invalide LÈVE une erreur (le pare-feu ne démarre pas, donc le service non plus) : jamais de repli permissif', () => {
  const bad = [
    {}, { role: 'autre' }, { ...proxy, dns: [] }, { ...proxy, dns: ['dns.example.com'] }, { ...proxy, dns: ['0.0.0.0'] }, { ...proxy, dns: ['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4', '1.1.1.5'] },
    { ...proxy, browserIp: '0.0.0.0' }, { ...proxy, browserIp: '127.0.0.1' }, { ...proxy, studioIp: '::1' }, { ...proxy, browserIp: proxy.studioIp }, { ...proxy, proxyPort: 0 }, { ...proxy, controlPort: 3128 }, { ...proxy, proxyPort: '3128' },
    { ...browser, proxyIp: '255.255.255.255' }, { ...browser, supervisorPort: 70000 }, { ...browser, studioIp: browser.proxyIp }
  ];
  for (const topology of bad) assert.throws(() => renderRules(topology), TypeError, JSON.stringify(topology).slice(0, 80));
});
test('F-6 — le serveur DNS vient d\'UNE seule source (la configuration du proxy) ; un port autre que 53 ou une adresse non IPv4 est refusé', () => {
  assert.deepEqual(dnsFromConfig({ dnsServers: ['93.184.216.53', '93.184.216.54:53'] }), ['93.184.216.53', '93.184.216.54']);
  assert.throws(() => dnsFromConfig({ dnsServers: ['93.184.216.53:5353'] }), /port 5353/);
  assert.throws(() => dnsFromConfig({ dnsServers: ['::1'] }), /IPv4/);
  assert.throws(() => dnsFromConfig({}), /dnsServers/);
});
test('F-7 — lecture des compteurs : par commentaire de règle', () => {
  const json = { nftables: [{ rule: { comment: 'out:default-drop', expr: [{ counter: { packets: 3, bytes: 180 } }, { drop: null }] } }, { rule: { comment: 'out:lo', expr: [{ accept: null }] } }, { table: {} }] };
  assert.deepEqual(readCounters(json), { 'out:default-drop': { packets: 3, bytes: 180 }, 'out:lo': { packets: null, bytes: null } });
});

// ---- transport TCP de production ----------------------------------------------------------------------------------------------------------------------------
test('F-8 — transport de production (dialPinned) : connexion TCP à l\'adresse numérique, AUCUNE résolution de nom, échec net si rien n\'écoute', async () => {
  const server = net.createServer((s) => { s.on('data', (d) => s.write(`ECHO:${d}`)); s.on('error', () => {}); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const socket = await dialPinned({ address: '127.0.0.1', family: 4, port: server.address().port });
    const reply = await new Promise((resolve) => { socket.once('data', (d) => resolve(String(d))); socket.write('salut'); });
    assert.equal(reply, 'ECHO:salut'); socket.destroy();
    await assert.rejects(dialPinned({ address: 'localhost', family: 4, port: server.address().port }), (e) => e.code === 'ENODNSALLOWED' || e.code === 'ERR_INVALID_IP_ADDRESS' || /Résolution implicite interdite|invalid/i.test(e.message), 'un nom n\'est jamais résolu');
  } finally { server.close(); }
  const closed = net.createServer(); await new Promise((r) => closed.listen(0, '127.0.0.1', r)); const port = closed.address().port; await new Promise((r) => closed.close(r));
  await assert.rejects(dialPinned({ address: '127.0.0.1', family: 4, port }), (e) => e.code === 'ECONNREFUSED');
});

// ---- contrôles statiques du déploiement à trois services ----------------------------------------------------------------------------------------------------------
test('F-9 — déploiement : pas de réseau hôte, pas de conteneur privilégié, pas de socket Docker, cap_drop ALL partout, NET_ADMIN réservé aux deux pare-feux, secrets distincts, réseaux de contrôle internes', () => {
  const compose = read('deploy/egress.compose.yaml');
  assert.ok(!/network_mode:\s*"?host/.test(compose) && !/privileged:\s*true/.test(compose) && !/docker\.sock/.test(compose) && !/pid:\s*host/.test(compose));
  const servicesPart = compose.slice(compose.indexOf('\nservices:\n'), compose.indexOf('\nnetworks:\n'));
  const services = servicesPart.split(/\n(?=  [a-z-]+:\n)/).filter((b) => /^  [a-z-]+:\n/.test(b));
  const named = Object.fromEntries(services.map((b) => [/^  ([a-z-]+):/.exec(b)[1], b]));
  for (const name of ['studio', 'egress-firewall', 'egress-proxy', 'sandbox-firewall', 'browser-sandbox']) {
    assert.ok(named[name], `service ${name}`);
    assert.match(named[name], /cap_drop:\s*\[ALL\]/, `${name} : cap_drop ALL`); assert.match(named[name], /no-new-privileges:true/, `${name} : no-new-privileges`); assert.match(named[name], /read_only:\s*true/, `${name} : lecture seule`);
    const adds = /cap_add:\s*\[([^\]]*)\]/.exec(named[name])?.[1];
    if (name.endsWith('firewall')) assert.equal(adds, 'NET_ADMIN', `${name} : NET_ADMIN seulement`); else assert.equal(adds, undefined, `${name} : aucune capacité ajoutée`);
  }
  assert.match(named['egress-proxy'], /network_mode: "service:egress-firewall"/); assert.match(named['browser-sandbox'], /network_mode: "service:sandbox-firewall"/);
  assert.match(named['egress-proxy'], /condition: service_healthy/); assert.match(named['browser-sandbox'], /condition: service_healthy/);
  for (const net of ['ctl_egress', 'ctl_sandbox', 'sandbox_egress']) assert.match(compose, new RegExp(`  ${net}:\\n    internal: true`), `${net} interne`);
  assert.ok(!/outside/.test(named['studio']) && !/outside/.test(named['browser-sandbox']) && !/outside/.test(named['sandbox-firewall']), 'seul le pare-feu du proxy touche « outside »');
  assert.ok(!/egress_control_secret/.test(named['browser-sandbox']) && !/egress_control_secret/.test(named['sandbox-firewall']), 'le secret du proxy n\'est pas dans le conteneur navigateur');
  assert.ok(!/sandbox_control_secret/.test(named['egress-proxy']) && !/sandbox_control_secret/.test(named['egress-firewall']), 'le secret du navigateur n\'est pas dans le proxy');
  const envKeys = compose.split('\n').filter((l) => /^ {6}[A-Z][A-Z_]+:\s/.test(l)).map((l) => l.trim().split(':')[0]);
  assert.ok(envKeys.length >= 8, 'variables d\'environnement relevées');
  assert.deepEqual(envKeys.filter((k) => /(SECRET|PASSWORD|TOKEN|KEY)/.test(k) && !k.endsWith('_FILE')), [], 'aucun secret en clair dans environment : fichiers secrets seulement');
  assert.ok(!/ports:/.test(named['egress-proxy'] + named['browser-sandbox']), 'aucune publication de port pour le proxy ni le navigateur');
});
test('F-10 — images : versions de Node alignées (24.22.1), jamais « latest », proxy sans dépendance npm ni navigateur, pare-feu sans port ni secret', () => {
  for (const file of ['Dockerfile', 'deploy/egress-proxy.Dockerfile', 'deploy/egress-firewall.Dockerfile', 'deploy/browser-sandbox.Dockerfile']) {
    const text = read(file);
    assert.match(text, /ARG NODE_IMAGE=node:24\.22\.1-bookworm-slim/, `${file} : image de base alignée`);
    assert.ok(!/:latest\b/.test(text), `${file} : jamais latest`); assert.ok(!/\b(curl|wget)\b/.test(text), `${file} : aucun téléchargement`);
  }
  const proxyImage = read('deploy/egress-proxy.Dockerfile');
  assert.ok(!/npm (ci|install)/.test(proxyImage) && !/playwright|chromium/i.test(proxyImage), 'proxy : ni npm ni navigateur');
  assert.match(proxyImage, /^USER 1000:1000$/m); assert.ok(!/EXPOSE/.test(read('deploy/egress-firewall.Dockerfile')), 'pare-feu : aucun port');
  assert.match(read('deploy/egress-firewall.Dockerfile'), /apt-get install -y --no-install-recommends nftables iproute2/);
});
test('F-11 — le service du proxy n\'a aucun mode de test : aucune variable d\'environnement dans le service, aucune injection de transport accessible depuis l\'entrée', () => {
  const service = read('src/egress-service.js'), main = read('src/egress-service-main.js'), channel = read('src/control-channel.js'), supervisor = read('src/sandbox-supervisor.js');
  for (const [name, src] of Object.entries({ service, channel, supervisor })) assert.ok(!/process\.env/.test(src), `${name} : aucune lecture d'environnement`);
  // Les OPTIONS transmises (clés), pas les mots : la lecture de preuve (14.3 bis) lit légitimement un fichier de secret, mais l'entrée ne passe ni transport, ni résolveur, ni horloge, ni lecteur d'état.
  const options = /createEgressService\(\{([\s\S]*?)\n  \}\);/.exec(main)?.[1] ?? 'x';
  assert.ok(!/(^|[\s,{])(dial|resolver|now|readFile|write)\s*:/.test(options), 'l\'entrée ne transmet ni transport, ni résolveur, ni horloge');
  assert.match(options, /supervisor:/, 'la lecture de preuve du superviseur est bien transmise par l\'entrée');
  assert.match(main, /path: '\/v1\/attest'/, 'et elle n\'appelle que /v1/attest');
  assert.match(main, /0\\\.0\\\.0\\\.0\|::/, 'l\'écoute sur toutes les interfaces est refusée');
});
