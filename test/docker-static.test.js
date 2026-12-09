import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkDockerFiles, checkDockerText } from '../tools/docker-static-check.mjs';

test('the shipped Dockerfile, .dockerignore, compose and Caddy example pass every static check', () => {
  const failed = checkDockerFiles().filter((r) => !r.ok);
  assert.deepEqual(failed, []);
});

test('the static checks fail closed on a weakened configuration', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const base = { dockerfile: read('Dockerfile'), ignore: read('.dockerignore'), compose: read('deploy/compose.yaml'), caddy: read('deploy/Caddyfile') };
  const failing = (mod) => checkDockerText({ ...base, ...mod }).filter((r) => !r.ok).map((r) => r.id);
  assert.ok(failing({ compose: base.compose.replace('127.0.0.1:4319:4319', '0.0.0.0:4319:4319') }).includes('compose.loopback-only'));
  assert.ok(failing({ compose: base.compose.replace('read_only: true', 'read_only: false') }).includes('compose.read-only-root'));
  assert.ok(failing({ compose: base.compose.replace('cap_drop: [ALL]', 'cap_add: [NET_ADMIN]') }).includes('compose.cap-drop-all'));
  assert.ok(failing({ compose: base.compose + '\n    privileged: true\n' }).includes('compose.no-privileged'));
  assert.ok(failing({ compose: base.compose.replace('NODE_ENV: production', 'NODE_ENV: production\n      ARCHIPEL_SECRET_KEY: abc') }).includes('compose.no-inline-secret'));
  assert.ok(failing({ dockerfile: base.dockerfile.replace('USER node', 'USER root') }).includes('docker.non-root'));
  assert.ok(failing({ dockerfile: base.dockerfile + '\nCOPY . .\n' }).includes('docker.no-copy-all'));
  // Phase 14.3 (F8) : la version de base est alignée sur celle de la CI et de l'image du navigateur (24.22.1). Le remplacement doit réellement changer le fichier, sinon l'essai ne prouverait rien.
  const latest = base.dockerfile.replace('node:24.22.1-bookworm-slim', 'node:latest');
  assert.notEqual(latest, base.dockerfile, 'la version de base attendue a changé : adapter cet essai');
  assert.ok(failing({ dockerfile: latest }).includes('docker.no-latest-tag'));
  assert.ok(failing({ ignore: base.ignore.replace(/\*\*\/\*\.db\r?\n/, '') }).includes('ignore.deny.**/*.db'));
});
