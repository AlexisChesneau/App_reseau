// Recette des détails d'ergonomie sur un écran tactile de 390 px :
// - un message temporaire (« Câble ajouté »…) ne cache jamais un bouton ou un champ,
//   sur le schéma, dans l'écran d'un équipement (Carte réseau → Appliquer), panneau ouvert, clavier ouvert ;
// - terminal : retour à la ligne activé par défaut sur petit écran, bouton pour le désactiver (choix mémorisé),
//   désactivé par défaut sur grand écran.
// Usage : npm run test:ui   (captures dans captures/det-*.png)

import { mkdirSync } from 'node:fs';
import { preview } from 'vite';
import type { Page } from 'playwright-core';
import { launch } from './browser.ts';

const OUT = 'captures';
mkdirSync(OUT, { recursive: true });
const results: { name: string; ok: boolean; info?: string }[] = [];
const check = (name: string, ok: boolean, info?: string) => {
  results.push({ name, ok, info });
  console.log(`${ok ? '✔' : '✘'} ${name}${info ? ' — ' + info : ''}`);
};

const server = await preview({ preview: { port: 4320, strictPort: true }, logLevel: 'silent' });
const url = 'http://localhost:4320/';
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR',
});
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const shot = async (p: Page, name: string) => { await p.screenshot({ path: `${OUT}/det-${name}.png` }); };
const tapText = (text: string) => page.getByRole('button', { name: text, exact: true }).first().tap();
const item = (text: string | RegExp) => page.locator('.item', { hasText: text }).first();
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
const back = () => page.getByLabel('Retour au schéma').tap();
const tab = (name: string) => page.locator('.subtabs .tab', { hasText: name }).tap();

/** Boutons, champs et liens visibles au premier plan que le message temporaire recouvre (null : pas de message). */
const covered = (p: Page) => p.evaluate(() => {
  const t = document.querySelector<HTMLElement>('.toast');
  if (!t) return null;
  const tr = t.getBoundingClientRect();
  const out: string[] = [];
  if (tr.top < 0 || tr.left < 0 || tr.bottom > window.innerHeight || tr.right > window.innerWidth) out.push('message hors écran');
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('button, input, select, textarea, a, label, [role=button], .port, .item'))) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const x0 = Math.max(r.left, tr.left), x1 = Math.min(r.right, tr.right);
    const y0 = Math.max(r.top, tr.top), y1 = Math.min(r.bottom, tr.bottom);
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    // Au premier plan à cet endroit ? (le message laisse passer les touches, elementFromPoint l'ignore)
    const hit = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2);
    if (hit && (hit === el || el.contains(hit))) out.push(`${el.tagName.toLowerCase()} « ${(el.innerText || el.getAttribute('aria-label') || el.id).trim().slice(0, 30)} »`);
  }
  return out;
});
const noCover = async (p: Page, where: string, name: string) => {
  const c = await covered(p);
  check(`Message temporaire visible sans cacher de bouton (${where})`, c !== null && c.length === 0, c === null ? 'aucun message affiché' : c.join(' | '));
  await shot(p, name);
};

try {
  await page.goto(url);
  await page.waitForSelector('.toolbar');
  await tapText('Menu');
  await item('Tout effacer').tap();
  await page.getByRole('button', { name: 'Effacer', exact: true }).tap();
  await page.waitForTimeout(200);

  // --- 1. Messages temporaires ---
  await tapText('Ajouter');
  await item('Switch L2').tap();
  await noCover(page, 'schéma, équipement ajouté', '01-ajout');
  await tapText('Ajouter');
  await item('Laptop').tap();
  await tapText('Ajouter');
  await item('Routeur').tap();

  // Câble posé puis écran du laptop ouvert aussitôt : le message ne doit pas cacher Appliquer.
  await tapText('Relier');
  await tapDevice('PC1');
  await page.locator('.port', { hasText: 'Eth' }).first().tap();
  await tapDevice('SW1');
  await page.locator('.port', { hasText: 'Fa0/1' }).first().tap();
  await noCover(page, 'schéma, câble ajouté', '02-cable');
  await tapDevice('PC1');
  await tab('Carte réseau');
  if (await page.locator('.radio label', { hasText: 'IP fixe' }).locator('input:checked').count() === 0) await page.locator('.radio label', { hasText: 'IP fixe' }).tap();
  const applyBtn = page.getByRole('button', { name: 'Appliquer', exact: true });
  check('Carte réseau : bouton Appliquer présent', (await applyBtn.count()) === 1);
  await noCover(page, 'Carte réseau juste après « Câble ajouté »', '03-carte');
  await applyBtn.tap({ timeout: 2000 }).then(() => check('Appliquer reste touchable pendant le message', true), (e) => check('Appliquer reste touchable pendant le message', false, String(e).slice(0, 80)));
  await back();

  // Message pendant que le mode Relier est actif (bandeau avec bouton Annuler en haut du schéma).
  await tapText('Relier');
  await tapDevice('R1');
  await page.locator('.port', { hasText: 'Gi0/0' }).first().tap();
  await tapDevice('SW1');
  await page.locator('.port', { hasText: 'Gi0/1' }).first().tap();
  await tapText('Relier');
  await noCover(page, 'mode Relier, bandeau Annuler', '04-relier');
  await tapText('Annuler');

  // Annulation puis panneau Menu ouvert aussitôt.
  await tapText('Annuler');
  await tapText('Menu');
  await noCover(page, 'panneau Menu ouvert', '05-menu');
  await page.keyboard.press('Escape');
  await page.locator('.backdrop').tap({ position: { x: 20, y: 20 } }).catch(() => undefined);

  // Clavier ouvert (hauteur visible réduite) avec un panneau haut : le message ne recouvre pas le panneau.
  await page.setViewportSize({ width: 390, height: 430 });
  await page.waitForTimeout(150);
  await tapText('Ajouter');
  await item('Poste fixe').tap();
  await tapText('Ajouter');
  await noCover(page, 'clavier ouvert, panneau Ajouter', '06-clavier');
  await page.locator('.backdrop').tap({ position: { x: 20, y: 5 } }).catch(() => undefined);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  if (await page.locator('.backdrop').count()) await page.keyboard.press('Escape');

  // --- 2. Retour à la ligne dans le terminal ---
  await page.waitForTimeout(2700); // laisser disparaître les messages
  await tapDevice('R1');
  await page.waitForSelector('.term');
  const wrapBtn = page.getByLabel('Retour à la ligne');
  check('Petit écran : retour à la ligne activé par défaut (bouton allumé)', (await wrapBtn.getAttribute('aria-pressed')) === 'true' && (await page.locator('.term-out.wrap').count()) === 1);
  await term('enable');
  await term('show ip interface brief');
  const noHScroll = await page.locator('.term-out').evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  check('Lignes longues repliées : pas de défilement horizontal', noHScroll);
  await shot(page, '07-wrap-on');
  await wrapBtn.tap();
  const hScroll = await page.locator('.term-out').evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  check('Bouton : retour à la ligne désactivé, lignes sur une seule ligne (défilement horizontal)', (await wrapBtn.getAttribute('aria-pressed')) === 'false' && hScroll);
  await shot(page, '08-wrap-off');
  await back();
  await tapDevice('PC1');
  await page.waitForSelector('.term');
  check('Choix mémorisé en rouvrant un équipement', (await page.getByLabel('Retour à la ligne').getAttribute('aria-pressed')) === 'false');
  await page.getByLabel('Retour à la ligne').tap();
  await back();

  // Grand écran (tablette en paysage, ordinateur) sans choix enregistré : désactivé par défaut.
  const wide = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'fr-FR' });
  const p2 = await wide.newPage();
  await p2.goto(url);
  await p2.waitForSelector('.toolbar');
  await p2.getByRole('button', { name: 'Ajouter', exact: true }).click();
  await p2.locator('.item', { hasText: 'Routeur' }).first().click();
  const box = await p2.locator('g.dev').first().boundingBox();
  await p2.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2 - 10);
  await p2.waitForSelector('.term');
  check('Grand écran : retour à la ligne désactivé par défaut', (await p2.getByLabel('Retour à la ligne').getAttribute('aria-pressed')) === 'false');
  await wide.close();

  // --- 3. DHCP à travers un routeur (ip helper-address), client laptop, tout par l'interface ---
  await tapText('Menu');
  await item('Tout effacer').tap();
  await page.getByRole('button', { name: 'Effacer', exact: true }).tap();
  await page.waitForTimeout(200);
  for (const k of ['Serveur', 'Switch L2', 'Routeur', 'Switch L2', 'Laptop']) {
    await tapText('Ajouter');
    await item(k).tap();
  }
  const linkUp = async (a: string, pa: string, b: string, pb: string) => {
    await tapText('Relier');
    await tapDevice(a);
    await page.locator('.port', { hasText: pa }).first().tap();
    await tapDevice(b);
    await page.locator('.port', { hasText: pb }).first().tap();
  };
  await linkUp('SRV1', 'Eth', 'SW1', 'Fa0/1');
  await linkUp('R1', 'Gi0/0', 'SW1', 'Gi0/1');
  await linkUp('R1', 'Gi0/1', 'SW2', 'Gi0/1');
  await linkUp('PC1', 'Eth', 'SW2', 'Fa0/1');
  check('Relais : 4 câbles posés (SRV1–SW1–R1–SW2–PC1)', (await page.locator('line[data-link]').count()) === 4);
  await page.waitForTimeout(2700);
  await tapDevice('R1');
  await page.waitForSelector('.term');
  for (const c of ['enable', 'configure terminal', 'interface g0/0', 'ip address 192.168.1.1 255.255.255.0', 'no shutdown',
    'interface g0/1', 'ip address 192.168.2.1 255.255.255.0', 'no shutdown', 'ip helper-address 192.168.1.10', 'end']) await term(c);
  await back();
  await tapDevice('SRV1');
  await tab('Carte réseau');
  await page.getByLabel('Adresse IPv4').pressSequentially('192,168,1,10');
  await page.locator('.chip').first().tap();
  await page.getByLabel('Passerelle par défaut').pressSequentially('192,168,1,1');
  await tapText('Appliquer');
  await tab('Services');
  await page.getByLabel('Service DHCP').tap();
  await page.getByLabel('Nom du pool').fill('LAN2');
  await page.getByLabel('Passerelle par défaut').pressSequentially('192,168,2,1');
  await page.getByLabel('Première adresse distribuée').pressSequentially('192,168,2,100');
  await page.locator('.svc-box').first().locator('.chip', { hasText: '/24' }).tap();
  await page.getByLabel('Nombre maximal de clients').fill('20');
  await tapText('Ajouter le pool');
  await back();
  await tapDevice('PC1');
  await tab('Carte réseau');
  await page.locator('.radio label', { hasText: 'DHCP' }).tap();
  const lease = (await page.locator('.lease').innerText()).replace(/\n/g, ' ');
  check('Laptop derrière le routeur : adresse 192.168.2.100, passerelle 192.168.2.1, serveur DHCP 192.168.1.10',
    lease.includes('192.168.2.100') && lease.includes('192.168.2.1') && lease.includes('Serveur DHCP 192.168.1.10'), lease);
  await shot(page, '09-relais-laptop');
  await tab('Terminal');
  await term('ping 192.168.1.10');
  check('Le laptop pingue le serveur à travers le routeur', (await page.locator('.term-out').innerText()).includes('Réponse de 192.168.1.10'));
  await back();
  await tapDevice('SRV1');
  await tab('Services');
  const binds = await page.locator('.svc-box').first().innerText();
  check('Serveur : le bail du laptop est listé', binds.includes('192.168.2.100'), binds.replace(/\n/g, ' ').slice(-120));
  await back();

  check('Aucune erreur JavaScript', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  check('Scénario complet', false, String(e));
  await shot(page, 'zz-erreur');
} finally {
  await browser.close();
  server.httpServer.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} vérifications OK. Captures : ${OUT}/det-*.png`);
process.exit(failed.length ? 1 : 0);
