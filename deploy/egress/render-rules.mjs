// Phase 14.3 (P2) — règles de pare-feu INDÉPENDANTES de Chromium, Playwright et du proxy : posées par un conteneur « pare-feu » (capacité NET_ADMIN, et elle seule) dans l'espace de noms réseau
// du service, AVANT que le service démarre dans cet espace de noms. Le service (cap_drop ALL) n'a aucun moyen de les modifier.
//
// Ce fichier est un générateur PUR (topologie JSON → jeu de règles nftables) : il ne touche à rien, ce qui le rend testable sans Docker. Toute entrée invalide LÈVE une erreur (le pare-feu
// ne démarre pas, donc le service non plus : un défaut de configuration ferme, il n'ouvre pas).
//
// Principes : politique « drop » partout ; IPv6 refusé en premier (IPv4 seul) ; chaque règle d'acceptation est étroite (adresse + port + état « new ») et COMPTÉE ; chaque refus est compté
// et commenté, ce qui sert de PREUVE (le compteur monte quand la règle réseau — et non Playwright ou le proxy — a arrêté le paquet).
import { isIP } from 'node:net';

// Plages jamais joignables par le proxy, même si sa politique se trompait (deuxième barrière).
export const PRIVATE_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'
];

const ip4 = (name, v) => { if (typeof v !== 'string' || isIP(v) !== 4 || v === '0.0.0.0' || /^(127\.|224\.|255\.)/.test(v)) throw new TypeError(`${name} : adresse IPv4 unicast explicite requise`); return v; };
const port = (name, v) => { if (!Number.isInteger(v) || v < 1 || v > 65535) throw new TypeError(`${name} : port invalide`); return v; };

export function renderRules(topology) {
  const role = topology?.role;
  if (role !== 'proxy' && role !== 'browser') throw new TypeError('role : « proxy » ou « browser » attendu');
  const head = [
    'add table inet archipel', 'delete table inet archipel', 'table inet archipel {'
  ];
  const v6 = (dir) => `    meta nfproto ipv6 counter drop comment "${dir}:ipv6"`;
  const common = (dir) => [v6(dir), `    ${dir === 'in' ? 'iifname' : 'oifname'} "lo" accept comment "${dir}:lo"`, `    ct state invalid counter drop comment "${dir}:invalid"`, `    ct state established,related counter accept comment "${dir}:established"`];
  const chain = (name, hook, rules) => [`  chain ${name} {`, `    type filter hook ${hook} priority filter; policy drop;`, ...rules, '  }'];
  const lines = [...head];

  if (role === 'proxy') {
    const browserIp = ip4('browserIp', topology.browserIp), studioIp = ip4('studioIp', topology.studioIp);
    const proxyPort = port('proxyPort', topology.proxyPort), controlPort = port('controlPort', topology.controlPort);
    if (proxyPort === controlPort) throw new TypeError('le port du proxy et le port de contrôle doivent différer');
    const attestPort = topology.attestPort === undefined ? null : port('attestPort', topology.attestPort);
    if (attestPort !== null && [proxyPort, controlPort].includes(attestPort)) throw new TypeError('le port de la lecture de preuve doit différer des ports du proxy et du contrôle');
    if (!Array.isArray(topology.dns) || topology.dns.length < 1 || topology.dns.length > 4) throw new TypeError('dns : 1 à 4 serveurs désignés requis');
    const dns = topology.dns.map((d, i) => ip4(`dns[${i}]`, d));
    if (new Set([browserIp, studioIp]).size !== 2) throw new TypeError('browserIp et studioIp doivent différer');
    lines.push('  set private4 {', '    type ipv4_addr', '    flags interval', `    elements = { ${PRIVATE_V4.join(', ')} }`, '  }');
    lines.push(...chain('input', 'input', [
      ...common('in'),
      `    ip saddr ${browserIp} tcp dport ${proxyPort} ct state new counter accept comment "in:browser->proxy"`,
      `    ip saddr ${studioIp} tcp dport ${controlPort} ct state new counter accept comment "in:studio->control"`,
      '    counter drop comment "in:default-drop"'
    ]));
    lines.push(...chain('forward', 'forward', ['    counter drop comment "fwd:default-drop"']));
    lines.push(...chain('output', 'output', [
      ...common('out'),
      // DNS : UNIQUEMENT vers le(s) serveur(s) désigné(s) (UDP et TCP 53). Posé avant le refus des plages privées : un résolveur interne désigné par le propriétaire reste possible.
      `    ip daddr { ${dns.join(', ')} } udp dport 53 ct state new counter accept comment "out:dns-udp"`,
      `    ip daddr { ${dns.join(', ')} } tcp dport 53 ct state new counter accept comment "out:dns-tcp"`,
      // Phase 14.3 bis : lecture de la preuve de vie du superviseur du navigateur — UN seul port, vers l'adresse du conteneur navigateur, posé AVANT le refus des plages privées (172.29/16).
      ...(attestPort ? [`    ip daddr ${browserIp} tcp dport ${attestPort} ct state new counter accept comment "out:proxy->attest"`] : []),
      '    ip daddr @private4 counter drop comment "out:private"',
      '    tcp dport 443 ct state new counter accept comment "out:https"',
      '    counter drop comment "out:default-drop"'
    ]));
  } else {
    const proxyIp = ip4('proxyIp', topology.proxyIp), studioIp = ip4('studioIp', topology.studioIp);
    const proxyPort = port('proxyPort', topology.proxyPort), supervisorPort = port('supervisorPort', topology.supervisorPort);
    if (proxyIp === studioIp) throw new TypeError('proxyIp et studioIp doivent différer');
    // Phase 14.3 bis : (a) lecture de preuve — le proxy de sortie seul, sur un port ; (b) serveur du navigateur — le Studio seul, sur 1 à 4 ports. Aucune autre entrée.
    const attestPort = topology.attestPort === undefined ? null : port('attestPort', topology.attestPort);
    const wsPorts = topology.wsPorts === undefined ? [] : (Array.isArray(topology.wsPorts) && topology.wsPorts.length >= 1 && topology.wsPorts.length <= 4 ? topology.wsPorts.map((p, i) => port(`wsPorts[${i}]`, p)) : (() => { throw new TypeError('wsPorts : 1 à 4 ports attendus'); })());
    if ([supervisorPort, proxyPort, ...(attestPort ? [attestPort] : []), ...wsPorts].length !== new Set([supervisorPort, proxyPort, ...(attestPort ? [attestPort] : []), ...wsPorts]).size) throw new TypeError('les ports du superviseur, du proxy, de la preuve et du navigateur doivent tous différer');
    lines.push(...chain('input', 'input', [
      ...common('in'),
      `    ip saddr ${studioIp} tcp dport ${supervisorPort} ct state new counter accept comment "in:studio->supervisor"`,
      ...(wsPorts.length ? [`    ip saddr ${studioIp} tcp dport { ${wsPorts.join(', ')} } ct state new counter accept comment "in:studio->browser-ws"`] : []),
      ...(attestPort ? [`    ip saddr ${proxyIp} tcp dport ${attestPort} ct state new counter accept comment "in:proxy->attest"`] : []),
      '    counter drop comment "in:default-drop"'
    ]));
    lines.push(...chain('forward', 'forward', ['    counter drop comment "fwd:default-drop"']));
    lines.push(...chain('output', 'output', [
      ...common('out'),
      // Le navigateur ne sort QUE vers le proxy, sur son port : ni DNS, ni autre port, ni autre conteneur, ni IPv6.
      `    ip daddr ${proxyIp} tcp dport ${proxyPort} ct state new counter accept comment "out:browser->proxy"`,
      '    counter drop comment "out:default-drop"'
    ]));
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

// Lecture des compteurs depuis `nft -j list table inet archipel` : { commentaire: paquets }.
export function readCounters(json) {
  const out = {};
  for (const item of json?.nftables ?? []) {
    const rule = item.rule; if (!rule?.comment) continue;
    const counter = (rule.expr ?? []).find((e) => e.counter)?.counter;
    out[rule.comment] = counter ? { packets: counter.packets, bytes: counter.bytes } : { packets: null, bytes: null };
  }
  return out;
}

// Source UNIQUE des serveurs DNS : le fichier de configuration du proxy (le même que celui lu par le service). Un serveur désigné avec un port autre que 53 est refusé : la règle ne le permettrait pas.
export function dnsFromConfig(config) {
  if (!Array.isArray(config?.dnsServers)) throw new TypeError('dnsServers absent de la configuration du proxy');
  return config.dnsServers.map((entry) => {
    const m = /^([0-9.]+)(?::(\d+))?$/.exec(String(entry));
    if (!m) throw new TypeError(`serveur DNS non pris en charge par le pare-feu (IPv4 seule) : ${entry}`);
    if (m[2] && Number(m[2]) !== 53) throw new TypeError(`serveur DNS sur le port ${m[2]} : seul le port 53 est autorisé par le pare-feu`);
    return m[1];
  });
}

// Ligne de commande : node render-rules.mjs <topologie.json>  → règles sur la sortie standard.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const { readFileSync } = await import('node:fs');
  try {
    const topology = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    if (topology.role === 'proxy' && topology.dnsConfig) topology.dns = dnsFromConfig(JSON.parse(readFileSync(topology.dnsConfig, 'utf8')));
    process.stdout.write(renderRules(topology));
  } catch (error) { process.stderr.write(`render-rules : ${error.message}\n`); process.exit(78); }
}
