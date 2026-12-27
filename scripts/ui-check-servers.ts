// Recette de l'étape A (poste fixe et serveur) sur un écran tactile de 390 px :
// ajout des équipements, onglet Services du serveur (DHCP, DNS, Web), poste fixe en DHCP,
// navigateur, nslookup et ping par nom, service éteint expliqué, persistance après rechargement.
// Usage : npm run test:ui   (captures dans captures/srv-*.png)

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

const server = await preview({ preview: { port: 4319, strictPort: true }, logLevel: 'silent' });
const url = 'http://localhost:4319/';
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR',
});
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const shot = async (name: string) => { await page.waitForTimeout(450); await page.screenshot({ path: `${OUT}/srv-${name}.png` }); };
const tapText = (text: string) => page.getByRole('button', { name: text, exact: true }).first().tap();
const item = (text: string | RegExp) => page.locator('.item', { hasText: text }).first();
const devices = () => page.locator('g.dev').count();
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
const clipped = () => page.evaluate(() => {
  const bad: string[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('button, h2, h4, label, .msg, .rows li, small, .page'))) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || !el.offsetParent) continue;
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') bad.push(`${el.tagName.toLowerCase()} « ${el.innerText.slice(0, 40)} » (${el.scrollWidth}>${el.clientWidth})`);
    const r = el.getBoundingClientRect();
    if (r.right > window.innerWidth + 1 || r.left < -1) bad.push(`${el.tagName.toLowerCase()} « ${el.innerText.slice(0, 40)} » hors écran`);
  }
  return bad;
});
const noClip = async (where: string) => {
  const b = await clipped();
  check(`Aucun texte coupé ou hors écran (${where})`, b.length === 0, b.slice(0, 3).join(' | '));
};

try {
  await page.goto(url);
  await page.waitForSelector('.toolbar');
  await tapText('Menu');
  await item('Tout effacer').tap();
  await page.getByRole('button', { name: 'Effacer', exact: true }).tap();
  await page.waitForTimeout(200);

  // --- Ajout : switch, poste fixe, serveur, laptop ---
  await tapText('Ajouter');
  check('Menu Ajouter : Poste fixe et Serveur proposés', (await item('Poste fixe').count()) === 1 && (await item('Serveur').count()) === 1);
  await noClip('panneau Ajouter');
  await shot('01-ajouter');
  await item('Switch L2').tap();
  for (const k of ['Poste fixe', 'Serveur', 'Laptop']) {
    await tapText('Ajouter');
    await item(k).tap();
  }
  const names = await labels();
  check('4 équipements : SW1, PC1 (poste fixe), SRV1, PC2 (laptop)', (await devices()) === 4 && ['SW1', 'PC1', 'SRV1', 'PC2'].every((n) => names.includes(n)), names.join(', '));

  const linkUp = async (a: string, b: string, pb: string) => {
    await tapText('Relier');
    await tapDevice(a);
    await page.locator('.port', { hasText: 'Eth' }).first().tap();
    await tapDevice(b);
    await page.locator('.port', { hasText: pb }).first().tap();
  };
  await linkUp('PC1', 'SW1', 'Fa0/1');
  await linkUp('SRV1', 'SW1', 'Fa0/2');
  await linkUp('PC2', 'SW1', 'Fa0/3');
  check('3 câbles posés vers le switch', (await page.locator('line[data-link]').count()) === 3);
  await shot('02-schema');

  // --- Serveur : carte réseau puis services ---
  await tapDevice('SRV1');
  await page.waitForSelector('.term');
  check('Serveur : sous-titre « Serveur » et onglets Terminal / Carte réseau / Services',
    (await page.locator('.screen-head small').innerText()) === 'Serveur' && (await page.locator('.subtabs .tab').allInnerTexts()).join('|') === 'Terminal|Carte réseau|Services');
  await tab('Carte réseau');
  await page.getByLabel('Adresse IPv4').pressSequentially('192,168,1,10');
  await page.locator('.chip').first().tap();
  await tapText('Appliquer');
  await tab('Services');
  check('Services : DHCP et DNS désactivés, Web activé au départ',
    !(await page.getByLabel('Service DHCP').isChecked()) && !(await page.getByLabel('Service DNS').isChecked()) && (await page.getByLabel('Service Web').isChecked()));
  check('Services : aucun champ prérempli avec une adresse', (await page.locator('.svc input[inputmode="decimal"]').evaluateAll((els) => els.every((e) => !(e as HTMLInputElement).value && !(e as HTMLInputElement).placeholder))));
  await page.getByLabel('Service DHCP').tap();
  await page.getByLabel('Nom du pool').fill('LAN');
  await page.getByLabel('Passerelle par défaut').pressSequentially('192,168,1,1');
  await page.locator('#p-dns').pressSequentially('192,168,1,10');
  await page.getByLabel('Première adresse distribuée').pressSequentially('192,168,1,100');
  await page.locator('.svc-box').first().locator('.chip', { hasText: '/24' }).tap();
  await page.getByLabel('Nombre maximal de clients').fill('20');
  await tapText('Ajouter le pool');
  const poolRow = await page.locator('.svc-box').first().locator('.rows li').first().innerText();
  check('Pool LAN ajouté (192.168.1.100 → 192.168.1.119, 20 clients)', poolRow.includes('LAN') && poolRow.includes('192.168.1.100 → 192.168.1.119') && poolRow.includes('20 clients'), poolRow.replace(/\n/g, ' '));
  await page.getByLabel('Nom du pool').fill('LAN');
  await page.getByLabel('Première adresse distribuée').pressSequentially('192,168,1,0');
  await page.locator('.svc-box').first().locator('.chip', { hasText: '/24' }).tap();
  await page.getByLabel('Nombre maximal de clients').fill('5');
  await tapText('Ajouter le pool');
  const poolErr = await page.locator('.svc-box').first().locator('.msg.err').innerText().catch(() => '');
  check('Pool refusé : nom en double et adresse de réseau, expliqués', poolErr.includes('existe déjà') && poolErr.includes('adresse du réseau'), poolErr);
  await page.getByLabel('Nom du pool').fill('');
  await page.getByLabel('Première adresse distribuée').fill('');
  await page.getByLabel('Nombre maximal de clients').fill('');
  await page.getByLabel('Service DNS').tap();
  await page.locator('#d-name').fill('www.lab');
  await page.locator('#d-ip').pressSequentially('192,168,1,10');
  await tapText('Ajouter l\'enregistrement');
  check('DNS : www.lab → 192.168.1.10 ajouté', (await page.locator('.svc-box').nth(1).locator('.rows li').first().innerText()).includes('www.lab → 192.168.1.10'));
  await page.getByLabel('Titre de la page').fill('Intranet TSSR');
  await page.getByLabel('Texte de la page (texte simple)').fill('Bienvenue sur le serveur web.');
  await tapText('Enregistrer la page');
  await noClip('onglet Services');
  await page.locator('.svc-box').first().scrollIntoViewIfNeeded();
  await shot('03-services-dhcp');
  await page.locator('.svc-box').nth(1).scrollIntoViewIfNeeded();
  await shot('04-services-dns-web');
  await back();

  // --- Poste fixe en DHCP ---
  await tapDevice('PC1');
  await page.waitForSelector('.term');
  check('Poste fixe : sous-titre « Poste fixe » et onglet Navigateur',
    (await page.locator('.screen-head small').innerText()) === 'Poste fixe' && (await page.locator('.subtabs .tab').allInnerTexts()).join('|') === 'Terminal|Carte réseau|Navigateur');
  await noClip('onglets du poste fixe');
  await tab('Carte réseau');
  check('Carte réseau : champ Serveur DNS présent', (await page.getByLabel('Serveur DNS').count()) === 1);
  await page.getByText('DHCP', { exact: true }).tap();
  await page.waitForTimeout(200);
  const lease = await page.locator('.nic').innerText();
  check('Poste fixe en DHCP : 192.168.1.100 obtenue auprès du serveur, DNS 192.168.1.10', lease.includes('192.168.1.100') && lease.includes('obtenue auprès de 192.168.1.10') && lease.includes('DNS'), lease.replace(/\n/g, ' ').slice(0, 200));
  await shot('05-poste-dhcp');

  // --- Navigateur ---
  await tab('Navigateur');
  await page.getByLabel('Adresse web').fill('www.lab');
  await tapText('Ouvrir');
  check('Navigateur : chargement visible (pas instantané)', (await page.locator('[data-loading]').count()) === 1);
  await page.waitForSelector('.page h2', { timeout: 10000 });
  const pageText = await page.locator('.page').innerText();
  check('Navigateur : la page « Intranet TSSR » de SRV1 s\'affiche', pageText.includes('Intranet TSSR') && pageText.includes('Bienvenue sur le serveur web.') && pageText.includes('SRV1'), pageText.replace(/\n/g, ' '));
  await noClip('navigateur');
  await shot('06-navigateur');
  await tab('Terminal');
  await tab('Navigateur');
  check('Navigateur : adresse et page gardées après un changement d\'onglet', (await page.getByLabel('Adresse web').inputValue()) === 'www.lab' && (await page.locator('.page h2').innerText()) === 'Intranet TSSR');

  // --- Terminal : nslookup et ping par nom ---
  await tab('Terminal');
  await term('nslookup www.lab');
  await term('ping -n 2 www.lab');
  const t = await termText();
  check('nslookup www.lab : adresse 192.168.1.10', t.includes('Nom :    www.lab') && t.includes('Address:  192.168.1.10'));
  check('ping www.lab : nom traduit puis réponses', t.includes('www.lab [192.168.1.10]') && t.includes('Réponse de 192.168.1.10 : octets=32'));
  await term('ping intranet.lab');
  check('ping d\'un nom inconnu : message Windows + explication', (await termText()).includes('n\'a pas pu trouver l\'hôte intranet.lab') && (await termText()).includes('Raison :'));
  await shot('07-terminal-dns');
  await back();

  // --- Baux, service Web éteint ---
  await tapDevice('SRV1');
  await tab('Services');
  check('Serveur : bail du poste fixe affiché', (await page.locator('.svc-box').first().innerText()).includes('192.168.1.100'));
  await page.getByLabel('Service Web').tap();
  await back();
  await tapDevice('PC1');
  await tab('Navigateur');
  await tapText('Ouvrir');
  await page.waitForSelector('.page h2', { timeout: 10000 });
  const off = await page.locator('.page').innerText();
  check('Service Web éteint : connexion refusée, raison et indice', off.includes('connexion refusée') && off.includes('service Web (HTTP) est désactivé') && off.includes('Indice :'), off.replace(/\n/g, ' ').slice(0, 160));
  await shot('08-web-eteint');
  await back();

  // --- Laptop en IP fixe avec serveur DNS (virgules) ---
  await tapDevice('PC2');
  await tab('Carte réseau');
  await page.getByLabel('Adresse IPv4').pressSequentially('192,168,1,50');
  await page.locator('.chip').first().tap();
  await page.getByLabel('Serveur DNS').pressSequentially('192,168,1,10');
  check('Serveur DNS : virgule → point', (await page.getByLabel('Serveur DNS').inputValue()) === '192.168.1.10');
  await tapText('Appliquer');
  await tab('Terminal');
  await term('ipconfig /all');
  await term('ping -n 1 www.lab');
  const t2 = await termText();
  check('Laptop en IP fixe : DNS affiché par ipconfig /all, ping www.lab réussi', t2.includes('Serveurs DNS. . . . . . . . . . . . .  : 192.168.1.10') && t2.includes('Réponse de 192.168.1.10'));
  await back();

  // --- Rechargement : tout est gardé ---
  await page.waitForTimeout(800);
  await page.reload();
  await page.waitForSelector('.toolbar');
  await tapDevice('SRV1');
  await tab('Services');
  const after = await page.locator('.svc').innerText();
  check('Après rechargement : pool, enregistrement DNS et page gardés', after.includes('LAN') && after.includes('www.lab → 192.168.1.10') && (await page.getByLabel('Titre de la page').inputValue()) === 'Intranet TSSR');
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
console.log(`\n${results.length - failed.length}/${results.length} vérifications OK. Captures : ${OUT}/srv-*.png`);
process.exit(failed.length ? 1 : 0);
