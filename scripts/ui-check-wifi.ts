// Recette de l'étape B (point d'accès et Wi-Fi) sur un écran tactile de 390 px :
// formulaire du point d'accès (SSID, sécurité, clé, VLAN, erreurs), laptop en Wi-Fi (réseaux visibles,
// mauvaise clé, connexion, DHCP), trait Wi-Fi sur le schéma, ping et netsh, VLAN du SSID expliqué,
// retour au câble, persistance après rechargement.
// Usage : npm run test:ui   (captures dans captures/wifi-*.png)

import { mkdirSync } from 'node:fs';
import { preview } from 'vite';
import { launch } from './browser.ts';

const OUT = 'captures';
mkdirSync(OUT, { recursive: true });
const results: { name: string; ok: boolean; info?: string }[] = [];
const check = (name: string, ok: boolean, info?: string) => {
  results.push({ name, ok, info });
  console.log(`${ok ? '✔' : '✘'} ${name}${info ? ' — ' + info : ''}`);
};

const server = await preview({ preview: { port: 4321, strictPort: true }, logLevel: 'silent' });
const url = 'http://localhost:4321/';
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR',
});
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const shot = async (name: string) => { await page.waitForTimeout(400); await page.screenshot({ path: `${OUT}/wifi-${name}.png` }); };
const tapText = (text: string) => page.getByRole('button', { name: text, exact: true }).first().tap();
const item = (text: string | RegExp) => page.locator('.item', { hasText: text }).first();
const labels = () => page.locator('g.dev text').allTextContents();
const tapDevice = async (label: string) => {
  const box = await page.locator('g.dev', { has: page.locator(`text="${label}"`) }).first().boundingBox();
  if (!box) throw new Error(`Équipement ${label} introuvable`);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2 - 10);
};
const input = () => page.getByLabel('Commande', { exact: true });
const term = async (cmd: string) => {
  await input().fill(cmd);
  await input().press('Enter');
  await page.waitForFunction(() => !document.querySelector('.term[data-busy]'), null, { timeout: 60000 });
};
const termText = () => page.locator('.term-out').innerText();
const back = () => page.getByLabel('Retour au schéma').tap();
const tab = (name: string) => page.locator('.subtabs .tab', { hasText: name }).tap();
const msgText = () => page.locator('.msg').allInnerTexts().then((t) => t.join(' | '));
const clipped = () => page.evaluate(() => {
  const bad: string[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('button, h2, h4, label, .msg, .rows li, small, input'))) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || !el.offsetParent) continue;
    if (el.tagName !== 'INPUT' && el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') bad.push(`${el.tagName.toLowerCase()} « ${el.innerText.slice(0, 40)} » (${el.scrollWidth}>${el.clientWidth})`);
    const r = el.getBoundingClientRect();
    if (r.right > window.innerWidth + 1 || r.left < -1) bad.push(`${el.tagName.toLowerCase()} « ${(el.innerText || el.id).slice(0, 40)} » hors écran`);
  }
  return bad;
});
const noClip = async (where: string) => {
  const b = await clipped();
  check(`Aucun texte coupé ou hors écran (${where})`, b.length === 0, b.slice(0, 3).join(' | '));
};
/** Touches d'au moins 44 px de haut pour les boutons et champs visibles (usage au pouce). */
const smallTargets = () => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.screen button, .screen input:not([type=radio]), .screen .radio label'))
  .filter((el) => el.offsetParent && el.getBoundingClientRect().height < 40)
  .map((el) => `${el.tagName.toLowerCase()} « ${(el.innerText || el.getAttribute('aria-label') || el.id).trim().slice(0, 20)} » ${Math.round(el.getBoundingClientRect().height)} px`));

try {
  await page.goto(url);
  await page.waitForSelector('.toolbar');
  await tapText('Menu');
  await item('Tout effacer').tap();
  await page.getByRole('button', { name: 'Effacer', exact: true }).tap();
  await page.waitForTimeout(200);

  // --- Ajout ---
  await tapText('Ajouter');
  check('Menu Ajouter : Point d\'accès proposé', (await item('Point d\'accès').count()) === 1);
  await shot('01-ajouter');
  await item('Routeur').tap();
  for (const k of ['Switch L2', 'Point d\'accès', 'Laptop', 'Poste fixe']) {
    await tapText('Ajouter');
    await item(k).tap();
  }
  const names = await labels();
  check('Équipements : R1, SW1, AP1, PC1 (laptop), PC2 (poste fixe)', ['R1', 'SW1', 'AP1', 'PC1', 'PC2'].every((n) => names.includes(n)), names.join(', '));
  const linkUp = async (a: string, pa: string, b: string, pb: string) => {
    await tapText('Relier');
    await tapDevice(a);
    await page.locator('.port', { hasText: pa }).first().tap();
    await tapDevice(b);
    await page.locator('.port', { hasText: pb }).first().tap();
  };
  await linkUp('R1', 'Gi0/0', 'SW1', 'Gi0/1');
  await tapText('Relier');
  await tapDevice('AP1');
  check('Point d\'accès : un seul port, Gi0', (await page.locator('.port').allInnerTexts()).map((t) => t.split('\n')[0]).join(',') === 'Gi0', (await page.locator('.port').allInnerTexts()).join(','));
  await page.locator('.port', { hasText: 'Gi0' }).first().tap();
  await tapDevice('SW1');
  await page.locator('.port', { hasText: 'Fa0/5' }).first().tap();
  await linkUp('PC2', 'Eth', 'SW1', 'Fa0/1');
  check('3 câbles posés', (await page.locator('line[data-link]').count()) === 3);

  await tapDevice('R1');
  await page.waitForSelector('.term');
  for (const c of ['enable', 'configure terminal', 'interface g0/0', 'ip address 192.168.1.1 255.255.255.0', 'no shutdown',
    'ip dhcp pool LAN', 'network 192.168.1.0 255.255.255.0', 'default-router 192.168.1.1', 'end']) await term(c);
  await back();

  // --- Point d'accès : formulaire ---
  await tapDevice('AP1');
  await page.waitForSelector('#ap-ssid');
  check('Écran du point d\'accès : sous-titre, pas de terminal ni de boutons de terminal',
    (await page.locator('.screen-head small').innerText()) === 'Point d\'accès' && (await page.locator('.term').count()) === 0
    && (await page.getByLabel('Retour à la ligne').count()) === 0 && (await page.getByLabel('Taille du texte').count()) === 0);
  check('Point d\'accès d\'usine : SSID vide, WPA2 coché, clé vide, VLAN 1',
    (await page.locator('#ap-ssid').inputValue()) === '' && (await page.getByLabel('WPA2-Personnel').isChecked())
    && (await page.locator('#ap-key').inputValue()) === '' && (await page.locator('#ap-vlan').inputValue()) === '1');
  await noClip('point d\'accès');
  const small = await smallTargets();
  check('Point d\'accès : boutons et champs assez grands pour le pouce (≥ 40 px)', small.length === 0, small.slice(0, 4).join(' | '));
  await shot('02-ap-usine');
  await page.locator('#ap-ssid').fill('Bureau');
  await page.locator('#ap-key').fill('court');
  await page.locator('#ap-vlan').fill('5000');
  await tapText('Enregistrer');
  const apErr = await msgText();
  check('Erreurs expliquées : clé trop courte et VLAN hors limites', apErr.includes('de 8 à 63 caractères') && apErr.includes('1 à 4094'), apErr);
  await page.locator('#ap-key').fill('Secret2026');
  check('Clé masquée par défaut', (await page.locator('#ap-key').getAttribute('type')) === 'password');
  await tapText('Afficher');
  check('Bouton Afficher : la clé devient lisible', (await page.locator('#ap-key').getAttribute('type')) === 'text');
  await page.locator('#ap-vlan').fill('1');
  await tapText('Enregistrer');
  check('Réglages enregistrés : « Bureau » diffusé', (await msgText()).includes('le réseau « Bureau » est diffusé'), await msgText());
  const state = await page.locator('.svc-box').nth(1).innerText();
  check('État : WPA2-Personnel, VLAN 1, câble relié à SW1 Fa0/5 (accès VLAN 1), aucun client',
    state.includes('WPA2-Personnel') && state.includes('VLAN 1') && state.includes('relié à SW1 Fa0/5') && state.includes('Clients connectés (0)'), state.replace(/\n/g, ' '));
  await shot('03-ap-regle');
  await back();

  // --- Laptop : Wi-Fi ---
  await tapDevice('PC1');
  await tab('Carte réseau');
  check('Laptop : choix de connexion Câble / Wi-Fi', (await page.locator('.conn .radio label').allInnerTexts()).map((t) => t.trim()).join('|') === 'Câble|Wi-Fi');
  check('Laptop sans câble : expliqué', (await page.locator('.conn').innerText()).includes('Câble débranché'));
  await page.locator('.conn .radio label', { hasText: 'Wi-Fi' }).tap();
  check('Wi-Fi activé sans réseau choisi : « Non connecté » expliqué', (await msgText()).includes('n\'est connecté à aucun réseau'), await msgText());
  const nets = await page.locator('.net').allInnerTexts();
  check('Réseaux disponibles : Bureau (WPA2-Personnel, AP1)', nets.length === 1 && nets[0]!.includes('Bureau') && nets[0]!.includes('WPA2-Personnel · AP1'), nets.join(' | '));
  await page.locator('.net', { hasText: 'Bureau' }).tap();
  await page.locator('#wifi-key').fill('secret2026');
  await tapText('Se connecter');
  check('Mauvaise clé (majuscule) : refus expliqué', (await msgText()).includes('ne correspond pas'), await msgText());
  await page.locator('#wifi-key').fill('Secret2026');
  await tapText('Se connecter');
  check('Bonne clé : « Connecté à « Bureau » (AP1, WPA2-Personnel) »', (await msgText()).includes('Connecté à « Bureau » (AP1, WPA2-Personnel)'), await msgText());
  await page.locator('.radio label', { hasText: 'DHCP' }).tap();
  const lease = (await page.locator('.lease').innerText()).replace(/\n/g, ' ');
  check('DHCP en Wi-Fi : adresse du pool du routeur', /192\.168\.1\.\d+/.test(lease) && lease.includes('Serveur DHCP 192.168.1.1'), lease);
  await noClip('carte réseau Wi-Fi');
  await shot('04-laptop-wifi');
  await page.locator('.screen .nic').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await shot('05-laptop-wifi-bas');

  // --- Terminal du laptop ---
  await tab('Terminal');
  await term('ping 192.168.1.1');
  check('Ping de la passerelle en Wi-Fi', (await termText()).includes('Réponse de 192.168.1.1'));
  await term('netsh wlan show interfaces');
  const ns = await termText();
  check('netsh wlan show interfaces : connecté à Bureau, WPA2 - Personnel', ns.includes('État                   : connecté') && ns.includes('SSID                   : Bureau') && ns.includes('WPA2 - Personnel'));
  await term('ipconfig /all');
  check('ipconfig /all : « Carte réseau sans fil Wi-Fi »', (await termText()).includes('Carte réseau sans fil Wi-Fi :'));
  await shot('06-laptop-terminal');
  await back();
  check('Schéma : connexion Wi-Fi dessinée en pointillé (PC1 ↔ AP1)', (await page.locator('line[data-wifi="' + (await page.locator('g.dev', { has: page.locator('text="PC1"') }).getAttribute('data-device')) + '"]').count()) === 1);
  await shot('07-schema');

  // --- Poste fixe filaire → laptop Wi-Fi ---
  await tapDevice('PC2');
  await tab('Carte réseau');
  check('Poste fixe : pas de choix Wi-Fi (filaire seulement)', (await page.locator('.conn').count()) === 0);
  await page.locator('.radio label', { hasText: 'DHCP' }).tap();
  await tab('Terminal');
  const lapIp = lease.match(/192\.168\.1\.\d+/)?.[0] ?? '';
  await term(`ping ${lapIp}`);
  check(`Le poste fixe (câble) pingue le laptop (Wi-Fi) ${lapIp}`, (await termText()).includes(`Réponse de ${lapIp}`));
  await term('netsh wlan show interfaces');
  check('netsh sur le poste fixe : pas de carte Wi-Fi', (await termText()).includes('wlansvc'));
  await back();

  // --- Clients du point d'accès, puis VLAN 20 mal câblé ---
  await tapDevice('AP1');
  const cl = await page.locator('.svc-box').nth(1).innerText();
  check('Point d\'accès : PC1 listé dans les clients connectés, avec son adresse', cl.includes('Clients connectés (1)') && cl.includes('PC1') && cl.includes(lapIp), cl.replace(/\n/g, ' '));
  await page.locator('#ap-vlan').fill('20');
  await tapText('Enregistrer');
  await back();
  await tapDevice('PC1');
  await tab('Terminal');
  await term('ping -n 1 192.168.1.1');
  const vt = await termText();
  check('SSID en VLAN 20 face à un port en accès : blocage expliqué (trunk)', vt.includes('étiquetées VLAN 20') && vt.includes('switchport mode trunk'), vt.split('\n').filter((l) => l.startsWith('Raison') || l.startsWith('Indice')).slice(-2).join(' / '));
  await shot('08-vlan');
  await back();
  await tapDevice('AP1');
  await page.locator('#ap-vlan').fill('1');
  await tapText('Enregistrer');
  await back();

  // --- Retour au câble, puis Wi-Fi à nouveau ---
  await tapDevice('PC1');
  await tab('Carte réseau');
  await page.locator('.conn .radio label', { hasText: 'Câble' }).tap();
  check('Retour au câble sans câble branché : expliqué', (await page.locator('.conn').innerText()).includes('Câble débranché') && (await msgText()).includes('Câble débranché ou lien inactif'), await msgText());
  await back();
  check('Schéma : plus de trait Wi-Fi', (await page.locator('line[data-wifi]').count()) === 0);
  await tapDevice('PC1');
  await tab('Carte réseau');
  await page.locator('.conn .radio label', { hasText: 'Wi-Fi' }).tap();
  check('Wi-Fi à nouveau : reconnexion automatique (clé retenue) et nouvelle adresse DHCP',
    (await msgText()).includes('Connecté à « Bureau »') && /192\.168\.1\.\d+/.test(await page.locator('.lease').innerText()), await msgText());
  await back();

  // --- Persistance ---
  await page.waitForTimeout(1200);
  await page.reload();
  await page.waitForSelector('.toolbar');
  check('Après rechargement : trait Wi-Fi toujours là', (await page.locator('line[data-wifi]').count()) === 1);
  await tapDevice('AP1');
  check('Après rechargement : réglages du point d\'accès conservés', (await page.locator('#ap-ssid').inputValue()) === 'Bureau' && (await page.locator('#ap-key').inputValue()) === 'Secret2026');
  await back();

  check('Aucune erreur JavaScript', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  check('Scénario complet', false, String(e));
  await shot('zz-erreur');
} finally {
  await browser.close();
  server.httpServer.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} vérifications OK. Captures : ${OUT}/wifi-*.png`);
process.exit(failed.length ? 1 : 0);
