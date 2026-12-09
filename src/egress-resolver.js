// Phase 14.2 — résolveur DNS du proxy de sortie : un serveur DNS FIXE configuré par le propriétaire, jamais le résolveur du système.
// Il ne lit ni le fichier « hosts » ni la configuration réseau de la machine (nom « localhost » compris) : seules des réponses DNS d'un serveur désigné sont acceptées.
// Les requêtes en cours peuvent être ANNULÉES (arrêt d'urgence). Il ne valide rien : la décision revient à src/egress-policy.js.
import { Resolver } from 'node:dns';
import { isIP } from 'node:net';

// « ip », « ip:port », « [ipv6] » ou « [ipv6]:port ». Une adresse de serveur invalide ou un nom de machine est refusé (un nom devrait lui-même être résolu).
function validServer(entry) {
  if (typeof entry !== 'string') return false;
  const bracket = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(entry);
  if (bracket) return isIP(bracket[1]) === 6 && (!bracket[2] || Number(bracket[2]) > 0 && Number(bracket[2]) < 65536);
  const plain = /^([0-9.]+)(?::(\d{1,5}))?$/.exec(entry);
  if (plain) return isIP(plain[1]) === 4 && (!plain[2] || Number(plain[2]) > 0 && Number(plain[2]) < 65536);
  return isIP(entry) === 6;
}

export function createEgressResolver({ servers, ipv6 = false, timeoutMs = 2000, tries = 1 } = {}) {
  if (!Array.isArray(servers) || servers.length === 0 || servers.length > 4 || !servers.every(validServer)) {
    throw new TypeError('Le résolveur de sortie exige 1 à 4 serveurs DNS désignés par leur adresse IP (aucun résolveur système par défaut).');
  }
  const resolver = new Resolver({ timeout: Math.max(100, Math.min(timeoutMs, 10_000)), tries: Math.max(1, Math.min(tries, 3)) });
  resolver.setServers(servers);
  const stats = { queries: 0, cancelled: 0, failed: 0 };
  let inflight = 0;
  const ask = (name, family) => new Promise((resolve, reject) => {
    const done = (error, addresses) => { inflight -= 1; if (error) { stats.failed += 1; if (error.code === 'ECANCELLED') stats.cancelled += 1; reject(error); } else resolve(addresses.map((address) => ({ address, family }))); };
    inflight += 1; stats.queries += 1;
    (family === 4 ? resolver.resolve4 : resolver.resolve6).call(resolver, name, done);
  });
  return {
    // Une seule série de requêtes (A, et AAAA si IPv6 est activé) par appel ; le nom est déjà normalisé et issu de la liste blanche.
    async lookup(name) {
      const wanted = ipv6 ? [ask(name, 4), ask(name, 6)] : [ask(name, 4)];
      const settled = await Promise.allSettled(wanted);
      const answers = settled.flatMap((s) => (s.status === 'fulfilled' ? s.value : []));
      if (answers.length === 0) { const failure = settled.find((s) => s.status === 'rejected'); throw failure?.reason ?? new Error('Aucune réponse DNS.'); }
      return answers;
    },
    // Arrêt d'urgence : les requêtes en cours échouent aussitôt (ECANCELLED) ; les suivantes restent possibles après la reprise.
    cancel() { resolver.cancel(); },
    status: () => ({ servers: servers.length, inflight, ...stats })
  };
}
