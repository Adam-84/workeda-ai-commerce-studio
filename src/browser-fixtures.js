import { commerceFixtures } from './browser-commerce-fixtures.js';
import { agentFixtures } from './browser-agent-fixtures.js';

export const browserFixtures = Object.freeze({
  ...commerceFixtures,
  ...agentFixtures,
  '/': '<!doctype html><title>Boutique fictive</title><h1>Boutique fictive</h1>' +
    '<label>Recherche <input data-testid="search"></label>' +
    '<button data-testid="save" onclick="document.cookie=\'fixture=1; Secure; Path=/\'; document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">Afficher</button>' +
    '<output></output><p id="cookie"></p><script>document.querySelector("#cookie").textContent=document.cookie</script>' +
    '<p><a data-testid="popup" href="/product" target="_blank">Produit</a></p>' +
    '<p><a data-testid="blocked" href="http://169.254.169.254/">Destination interdite</a></p>' +
    '<iframe title="Détails" src="/product"></iframe><div style="height:1500px"></div>',
  '/product': '<!doctype html><title>Produit fictif</title><h1>Lampe fictive</h1>'
});

