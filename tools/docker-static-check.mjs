// Vérifications STATIQUES de l'image et du compose, sans Docker : elles ne prouvent ni la construction ni le comportement du conteneur.
// Usage : node tools/docker-static-check.mjs          (code de sortie 1 si un contrôle échoue)
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET_NAME = /(SECRET|PASSWORD|TOKEN|API_?KEY|PRIVATE)/i;

export function checkDockerText({ dockerfile, ignore, compose, caddy = '' }) {
  const out = []; const add = (id, ok, detail) => out.push({ id, ok: Boolean(ok), detail });
  const lines = dockerfile.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const has = (re) => lines.some((l) => re.test(l));
  add('docker.base-pinned-by-arg', has(/^ARG NODE_IMAGE=node:\d+\.\d+\.\d+-/) && has(/^FROM \$\{NODE_IMAGE\}$/), 'FROM via ARG NODE_IMAGE avec version Node complète (le digest sha256 reste à fournir à la construction)');
  add('docker.no-latest-tag', !has(/^FROM .*:latest\b/) && !/NODE_IMAGE=.*:latest/.test(dockerfile), 'aucune étiquette :latest');
  add('docker.non-root', has(/^USER node$/), 'USER node avant CMD');
  add('docker.cmd-central-only', has(/^CMD \["node", "src\/cloud-server\.js"\]$/), 'seul src/cloud-server.js est lancé');
  add('docker.deps-no-scripts', has(/^RUN npm ci --omit=dev --ignore-scripts/), 'npm ci sans devDependencies ni scripts d\'installation');
  add('docker.no-copy-all', !has(/^COPY (--\S+ )*\.\s+\S+/) && !has(/^ADD /), 'ni COPY . ni ADD');
  add('docker.no-secret-in-env', !lines.filter((l) => /^(ENV|ARG)\b/.test(l)).some((l) => SECRET_NAME.test(l.split('=')[0] ?? '')), 'aucun ENV/ARG nommé secret, mot de passe, jeton ou clé');
  add('docker.no-remote-fetch', !has(/\b(curl|wget)\b/) && !has(/Invoke-WebRequest/i), 'aucun téléchargement pendant la construction');
  add('docker.expose-4319', has(/^EXPOSE 4319$/), 'port documenté 4319');

  const ig = ignore.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  add('ignore.allowlist', ig[0] === '**', 'liste autorisée : tout est exclu sauf les entrées « ! »');
  for (const pat of ['**/.env*', '**/*.db', '**/*.sqlite*', '**/*-wal', '**/*-shm', '**/*.pem', '**/credentials*', '**/*.secret']) add(`ignore.deny.${pat}`, ig.includes(pat), `exclusion de sécurité ${pat}`);
  const allowed = ig.filter((l) => l.startsWith('!')).map((l) => l.slice(1));
  const covers = (src) => allowed.some((a) => a === src || a === src.replace(/\/$/, '') || (a.endsWith('/**') && src.startsWith(a.slice(0, -2))) || (src.endsWith('/') && a === src.slice(0, -1)));
  const sources = lines.filter((l) => /^COPY /.test(l)).flatMap((l) => l.replace(/^COPY\s+(--\S+\s+)*/, '').split(/\s+/).slice(0, -1));
  for (const src of sources) add(`ignore.covers.${src}`, covers(src), `${src} est autorisé par .dockerignore`);

  const cl = compose.split(/\r?\n/);
  const cHas = (re) => cl.some((l) => re.test(l));
  add('compose.loopback-only', cHas(/^\s*-\s*"127\.0\.0\.1:4319:4319"\s*$/) && !cHas(/^\s*-\s*"?(0\.0\.0\.0:)?\d+:\d+"?\s*$/) , 'publication sur 127.0.0.1 uniquement');
  add('compose.read-only-root', cHas(/^\s*read_only:\s*true\s*$/), 'racine en lecture seule');
  add('compose.cap-drop-all', cHas(/^\s*cap_drop:\s*\[ALL\]\s*$/), 'toutes les capabilities retirées');
  add('compose.no-new-privileges', cHas(/no-new-privileges:true/), 'élévation de privilèges interdite');
  add('compose.non-root-user', cHas(/^\s*user:\s*"1000:1000"\s*$/), 'utilisateur 1000:1000');
  add('compose.resource-limits', cHas(/^\s*mem_limit:/) && cHas(/^\s*cpus:/) && cHas(/^\s*pids_limit:/), 'mémoire, CPU et processus bornés');
  add('compose.no-privileged', !cHas(/^\s*privileged:\s*true/) && !cHas(/network_mode:\s*host/) && !cHas(/pid:\s*host/), 'ni privileged, ni réseau ou PID de l\'hôte');
  add('compose.no-docker-socket', !cHas(/docker\.sock/), 'pas de socket Docker monté');
  add('compose.password-by-secret-file', cHas(/ARCHIPEL_PASSWORD_HASH_FILE:\s*\/run\/secrets\//) && cHas(/^secrets:/), 'empreinte du mot de passe par fichier secret, jamais en variable');
  const envLines = cl.filter((l) => /^\s{6}[A-Z_]+:\s/.test(l));
  add('compose.no-inline-secret', !envLines.some((l) => SECRET_NAME.test(l.split(':')[0]) && !/_FILE\b|_HASH_FILE/.test(l.split(':')[0])), 'aucune valeur secrète en clair dans environment');
  add('compose.healthcheck', cHas(/^\s*healthcheck:/), 'contrôle de santé présent');
  add('compose.tmpfs-noexec', cHas(/tmpfs:/) && cHas(/noexec/), '/tmp temporaire et sans exécution');
  add('compose.named-volumes', cHas(/^volumes:/) && !cHas(/^\s*-\s*(\.{1,2}\/|\/)[^:\s]+:\//), 'volumes nommés, pas de dossier de l\'hôte');
  add('compose.single-replica', !cHas(/^\s*replicas:\s*([2-9]|\d{2,})/) && !cHas(/^\s*scale:\s*([2-9]|\d{2,})/), 'un seul réplica (SQLite unique)');
  if (caddy) add('caddy.loopback-upstream', /reverse_proxy\s+127\.0\.0\.1:4319/.test(caddy), 'le proxy HTTPS ne vise que la boucle locale');
  return out;
}

export function checkDockerFiles(root = join(dirname(fileURLToPath(import.meta.url)), '..')) {
  const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '');
  const results = checkDockerText({ dockerfile: read('Dockerfile'), ignore: read('.dockerignore'), compose: read('deploy/compose.yaml'), caddy: read('deploy/Caddyfile') });
  const dockerfile = read('Dockerfile');
  const sources = dockerfile.split(/\r?\n/).filter((l) => /^COPY /.test(l.trim())).flatMap((l) => l.trim().replace(/^COPY\s+(--\S+\s+)*/, '').split(/\s+/).slice(0, -1));
  for (const src of sources) results.push({ id: `files.exist.${src}`, ok: existsSync(join(root, src)), detail: `${src} existe dans le dépôt` });
  const hasDb = (dir) => { try { return readdirSync(join(root, dir), { recursive: true }).some((f) => /\.(db|sqlite3?)$/i.test(String(f))); } catch { return false; } };
  for (const dir of ['src', 'public', 'skills', '.claude/agents', 'tools']) results.push({ id: `files.no-database.${dir}`, ok: !hasDb(dir), detail: `aucune base dans ${dir}` });
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const results = checkDockerFiles(); let failed = 0;
  for (const r of results) { if (!r.ok) failed += 1; console.log(`${r.ok ? 'OK    ' : 'ÉCHEC '} ${r.id} — ${r.detail}`); }
  console.log(`\n${results.length - failed}/${results.length} contrôles statiques réussis. Ces contrôles ne remplacent ni « docker build » ni la recette du conteneur.`);
  process.exit(failed ? 1 : 0);
}
