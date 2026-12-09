// Phase 14.3 — point d'entrée du conteneur « Egress Proxy ». SEUL endroit qui lit la configuration (variables d'environnement et fichiers montés) : le service lui-même
// (src/egress-service.js) n'a ni variable d'environnement ni mode de test.
//
// Configuration (toute valeur absente ou invalide ferme le démarrage : jamais de repli permissif) :
//   ARCHIPEL_EGRESS_CONFIG       chemin d'un JSON { allowlist: [noms], dnsServers: [ip[:port]], profile?: 'vps-4g-2cpu' } (monté en lecture seule)
//   ARCHIPEL_EGRESS_SECRET_FILE  chemin du secret de contrôle (secret Docker ; jamais une variable d'environnement)
//   ARCHIPEL_EGRESS_STATE_FILE   chemin du fichier d'arrêt persistant (volume dédié)
//   ARCHIPEL_EGRESS_PROXY_BIND   « ip:port » d'écoute du proxy (réseau du navigateur)
//   ARCHIPEL_EGRESS_CONTROL_BIND « ip:port » d'écoute du contrôle (réseau du Studio)
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { controlRequest } from './control-channel.js';
import { createEgressService } from './egress-service.js';

const fail = (message) => { process.stderr.write(`egress-proxy : démarrage refusé : ${message}\n`); process.exit(78); };
const need = (name) => { const v = process.env[name]; if (!v) fail(`${name} manquant`); return v; };
function bind(name) {
  const m = /^(\[[0-9a-fA-F:]+\]|[0-9.]+):(\d{1,5})$/.exec(need(name));
  const host = m?.[1]?.replace(/^\[|\]$/g, '');
  if (!m || !isIP(host) || !(Number(m[2]) > 0 && Number(m[2]) < 65536)) fail(`${name} invalide (adresse IP explicite et port attendus)`);
  if (/^(0\.0\.0\.0|::)$/.test(host)) fail(`${name} : l'écoute sur toutes les interfaces est refusée (adresse explicite requise)`);
  return { host, port: Number(m[2]) };
}

let config;
try { config = JSON.parse(readFileSync(need('ARCHIPEL_EGRESS_CONFIG'), 'utf8')); } catch (error) { fail(`configuration illisible (${error.message})`); }
if (!Array.isArray(config?.allowlist) || !Array.isArray(config?.dnsServers)) fail('la configuration doit contenir « allowlist » et « dnsServers »');
let secret;
try { secret = readFileSync(need('ARCHIPEL_EGRESS_SECRET_FILE'), 'utf8').trim(); } catch (error) { fail(`secret illisible (${error.code ?? 'erreur'})`); }

let service;
try {
  service = createEgressService({
    allowlist: config.allowlist, dnsServers: config.dnsServers, profile: config.profile ?? 'vps-4g-2cpu', secret,
    stateFile: need('ARCHIPEL_EGRESS_STATE_FILE'), proxyBind: bind('ARCHIPEL_EGRESS_PROXY_BIND'), controlBind: bind('ARCHIPEL_EGRESS_CONTROL_BIND'),
    supervisor: process.env.ARCHIPEL_SUPERVISOR_ATTEST ? (() => {
      const address = bind('ARCHIPEL_SUPERVISOR_ATTEST');
      const proofSecret = readFileSync(need('ARCHIPEL_SUPERVISOR_ATTEST_SECRET_FILE'), 'utf8').trim();
      return (challenge) => controlRequest({ ...address, secret: proofSecret, path: '/v1/attest', body: { challenge }, timeoutMs: 650 });
    })() : null,
    log: (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
  });
} catch (error) { fail(error.message); }
const address = await service.start().catch((error) => fail(`écoute du contrôle impossible (${error.code ?? error.message})`));
process.stdout.write(`${JSON.stringify({ evt: 'ready', control: address.port, instanceId: service.instance.id, proxy: 'fermé jusqu\'à l\'inscription par le Studio' })}\n`);

let stopping = false;
const shutdown = async (signal) => { if (stopping) return; stopping = true; process.stdout.write(`${JSON.stringify({ evt: 'signal', signal })}\n`); await service.stop().catch(() => {}); process.exit(0); };
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => void shutdown(s));
// Toute erreur non rattrapée ferme le service : un état incertain est un état fermé.
process.on('uncaughtException', (error) => { process.stderr.write(`egress-proxy : erreur fatale : ${error?.message}\n`); try { service.haltPersistent('erreur fatale'); } catch { /* sans effet */ } process.exit(70); });
process.on('unhandledRejection', (error) => { process.stderr.write(`egress-proxy : rejet non traité : ${error?.message ?? error}\n`); try { service.haltPersistent('rejet non traité'); } catch { /* sans effet */ } process.exit(70); });
