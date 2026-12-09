// Contrôles statiques des fichiers Docker, sans Docker : chaque source d'un COPY existe, le profil seccomp est un JSON valide,
// aucun Dockerfile ne tourne en root à la fin, aucune image n'utilise « latest ». Lecture seule. Usage : node docker-static.mjs (depuis la racine du dépôt).
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const problems = [];
const files = ['Dockerfile', ...(existsSync('deploy') ? readdirSync('deploy').filter((f) => f.endsWith('.Dockerfile')).map((f) => join('deploy', f)) : [])];
for (const file of files) {
  const text = readFileSync(file, 'utf8').replace(/\\\r?\n/g, ' ');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  let user = null;
  for (const line of lines) {
    const copy = line.match(/^COPY\s+(.*)$/i);
    if (copy) {
      const parts = copy[1].split(/\s+/).filter((p) => !p.startsWith('--'));
      if (copy[1].includes('--from=')) continue;
      for (const source of parts.slice(0, -1)) {
        const clean = source.replace(/\/$/, '');
        if (!existsSync(clean)) problems.push(`${file} : COPY d'une source absente « ${source} »`);
      }
    }
    const from = line.match(/^FROM\s+(\S+)/i);
    if (from && /:latest$|^[^:@$]+$/.test(from[1]) && !from[1].startsWith('$')) problems.push(`${file} : image de base non épinglée « ${from[1]} »`);
    const arg = line.match(/^ARG\s+NODE_IMAGE=(\S+)/i);
    if (arg && /:latest$/.test(arg[1])) problems.push(`${file} : NODE_IMAGE sur latest`);
    const u = line.match(/^USER\s+(\S+)/i); if (u) user = u[1];
  }
  if (!user || /^(root|0)(:|$)/.test(user)) problems.push(`${file} : le conteneur final doit tourner sans privilèges (USER)`);
}
for (const profile of ['deploy/chromium-seccomp.json']) {
  try { const j = JSON.parse(readFileSync(profile, 'utf8')); if (j.defaultAction !== 'SCMP_ACT_ERRNO') problems.push(`${profile} : defaultAction doit refuser par défaut`); }
  catch (e) { problems.push(`${profile} : JSON illisible (${e.message})`); }
}
if (problems.length) { for (const p of problems) console.error('::error::' + p); process.exit(1); }
console.log(`Docker statique : ${files.length} Dockerfile vérifiés, profil seccomp valide.`);
