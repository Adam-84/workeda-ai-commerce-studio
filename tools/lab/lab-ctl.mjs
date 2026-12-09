// LABORATOIRE SEULEMENT — envoie une commande au « Studio » du laboratoire (boucle locale du conteneur) : node lab-ctl.mjs <chemin> [json]
const [path, json] = process.argv.slice(2);
try {
  const r = await fetch(`http://127.0.0.1:7000${path}`, { method: 'POST', body: json ?? '{}', signal: AbortSignal.timeout(20_000) });
  process.stdout.write(`${await r.text()}\n`);
} catch (error) { process.stdout.write(`${JSON.stringify({ error: String(error.message) })}\n`); process.exit(1); }
