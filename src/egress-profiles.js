// Phase 14.3 (D12) — profils de plafonds du proxy de sortie. Un profil ne PEUT PAS dépasser les maxima du moteur (clampLimits dans egress-proxy.js) : il ne fait que les resserrer.
// Valeurs PROVISOIRES : la qualification complète des ressources est prévue en Phase 14.5 (banc 4 Go / 2 vCPU).
import { LIMITS, clampLimits } from './egress-proxy.js';

export const PROFILES = Object.freeze({
  // VPS 4 Go / 2 vCPU (décision du propriétaire, 9 décembre 2026).
  'vps-4g-2cpu': Object.freeze({
    limits: Object.freeze({
      maxActive: 12,                      // tunnels simultanés au total
      grantActive: 6,                     // tunnels simultanés par autorisation
      grantConnections: 300,              // connexions par autorisation
      grantBytes: 32 * 1024 * 1024,       // 32 Mio par autorisation
      tunnelMs: 120_000,                  // 120 s au plus par tunnel
      idleMs: 30_000,                     // 30 s d'inactivité
      maxPending: 8,                      // 8 connexions non authentifiées simultanées
      grantTtlMs: 10 * 60_000, maxGrantTtlMs: 30 * 60_000 // jetons : 30 minutes au plus
    }),
    ipv6: false
  }),
  // Valeurs par défaut du moteur (tests L2, développement).
  defaut: Object.freeze({ limits: Object.freeze({}), ipv6: false })
});

export function resolveProfile(name = 'vps-4g-2cpu') {
  const profile = PROFILES[name];
  if (!profile) throw new Error(`Profil de plafonds inconnu : « ${String(name).slice(0, 40)} ».`);
  return { name, limits: clampLimits(profile.limits), ipv6: false, engineMax: LIMITS }; // IPv6 fermé : aucun profil ne l'ouvre en 14.3
}
