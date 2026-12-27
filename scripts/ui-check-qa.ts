// Recette de l'interface (complément de ui-check.ts) sur un écran tactile de 390 px :
// renommer, supprimer + annuler, historique ↑ ↓, curseur ← →, Ctrl+C, redémarrage avec et sans sauvegarde,
// export puis import JSON (et fichier invalide), panneaux et dialogues.
// Usage : npm run test:ui   (captures dans captures/qa-*.png)

import { mkdirSync, writeFileSync } from 'node:fs';
import { preview } from 'vite';
import { launch } from './browser.ts';

const OUT = 'captures';
mkdirSync(OUT, { recursive: true });
const results: { name: string; ok: boolean; info?: string }[] = [];
const check = (name: string, ok: boolean, info?: string) => {
  results.push({ name, ok, info });
  console.log(`${ok ? '✔' : '✘'} ${name}${info ? ' — ' + info : ''}`);
};

const server = await preview({ preview: { port: 4318, strictPort: true }, logLevel: 'silent' });
const url = 'http://localhost:4318/';
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR', acceptDownloads: true,
});
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

// Petite attente : les panneaux glissent depuis le bas (animation) avant d'être à leur place.
const shot = async (name: string) => { await page.waitForTimeout(450); await page.screenshot({ path: `${OUT}/qa-${name}.png` }); };
const tapText = (text: string) => page.getByRole('button', { name: text, exact: true }).first().tap();
const item = (text: string | RegExp) => page.locator('.item', { hasText: text }).first();
const devices = () => page.locator('g.dev').count();
const labels = () => page.locator('g.dev text').allTextContents();
const deviceAt = async (label: string) => {
  const box = await page.locator('g.dev', { has: page.locator(`text="${label}"`) }).first().boundingBox();
  if (!box) throw new Error(`Équipement ${label} introuvable`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 - 10 };
};
const tapDevice = async (label: string) => {
  const p = await deviceAt(label);
  await page.touchscreen.tap(p.x, p.y);
};
const input = () => page.getByLabel('Commande', { exact: true });
const term = async (cmd: string) => {
  await input().fill(cmd);
  await input().press('Enter');
  // Ping / traceroute s'affichent au rythme réel : on attend la fin, comme un utilisateur.
  await page.waitForFunction(() => !document.querySelector('.term[data-busy]'), null, { timeout: 60000 });
};
const termText = () => page.locator('.term-out').innerText();
const prompt = async () => (await page.locator('.prompt').innerText()).trim();
const key = (label: string) => page.getByRole('button', { name: label, exact: true }).tap();
const back = () => page.getByLabel('Retour au schéma').tap();
const noOverflow = async (where: string) => {
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  check(`Pas de débordement horizontal (${where})`, w <= 390, `largeur ${w}px`);
};
/** Éléments dont le texte est coupé (dépasse de sa boîte sans défilement prévu). */
const clipped = () => page.evaluate(() => {
  const bad: string[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('button, .item .txt, h2, h3, label, .msg, .toast, .banner, small'))) {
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
  // Partir d'un bac à sable vide.
  await tapText('Menu');
  await item('Tout effacer').tap();
  await page.getByRole('button', { name: 'Effacer', exact: true }).tap();
  await page.waitForTimeout(200);
  check('Bac à sable vidé', (await devices()) === 0);

  for (const k of ['Routeur', 'Switch L2', 'Laptop', 'Laptop', 'Pare-feu']) {
    await tapText('Ajouter');
    await item(k).tap();
  }
  check('5 équipements ajoutés, dont le pare-feu', (await devices()) === 5, (await labels()).join(', '));
  await tapText('Ajouter');
  await shot('01-ajouter');
  // Un message temporaire ne doit pas recouvrir le panneau ouvert.
  await item('Laptop').tap();
  await tapText('Ajouter');
  await page.waitForTimeout(300);
  const overlap = await page.evaluate(() => {
    const t = document.querySelector('.toast')?.getBoundingClientRect();
    const s = document.querySelector('.sheet')?.getBoundingClientRect();
    return t && s ? t.bottom > s.top + 1 : null;
  });
  check('Message temporaire visible sans recouvrir le panneau ouvert', overlap === false, `chevauchement : ${overlap}`);
  await shot('01b-message-et-panneau');
  await page.getByLabel('Fermer').tap();
  await tapText('Annuler');
  await tapText('Ajouter');
  await noClip('panneau Ajouter');
  await page.getByLabel('Fermer').tap();

  // Relier PC1 ↔ SW1, PC2 ↔ SW1
  const linkUp = async (a: string, pa: string, b: string, pb: string) => {
    await tapText('Relier');
    await tapDevice(a);
    await page.locator('.port', { hasText: pa }).first().tap();
    await tapDevice(b);
    await page.locator('.port', { hasText: pb }).first().tap();
  };
  await linkUp('PC1', 'Eth', 'SW1', 'Fa0/1');
  await linkUp('PC2', 'Eth', 'SW1', 'Fa0/2');
  await linkUp('SW1', 'Gi0/1', 'R1', 'Gi0/0');
  check('3 câbles posés', (await page.locator('line[data-link]').count()) === 3);
  // Un port déjà pris n'est plus proposé.
  await tapText('Relier');
  await tapDevice('PC1');
  await page.waitForTimeout(600);
  const pcPorts = await page.locator('.port').allInnerTexts();
  await shot('02-port-occupe');
  check('Port déjà câblé : signalé comme occupé', pcPorts.length === 0 || (await page.locator('.port[disabled], .port.used').count()) > 0 || (await page.locator('.toast, .banner').innerText().catch(() => '')).length > 0, pcPorts.join(','));
  await page.getByLabel('Fermer').tap().catch(() => undefined);
  await tapText('Annuler').catch(() => undefined);
  await page.waitForTimeout(200);
  if ((await page.locator('line[data-link]').count()) !== 3) {
    // « Annuler » ci-dessus a pu défaire un câble : on le remet.
    await linkUp('SW1', 'Gi0/1', 'R1', 'Gi0/0');
  }
  check('Toujours 3 câbles', (await page.locator('line[data-link]').count()) === 3);

  // --- Carte réseau : pavé numérique de l'iPhone (virgule au lieu du point), aucune adresse d'exemple ---
  await tapDevice('PC1');
  await tapText('Carte réseau');
  const ipField = page.getByLabel('Adresse IPv4');
  check('Champs d\'adresse vides, sans adresse d\'exemple', (await page.locator('.nic input.input').evaluateAll((els) => els.every((e) => !(e as HTMLInputElement).placeholder))));
  await ipField.pressSequentially('192,168,10,11');
  check('Virgule tapée → point (pavé numérique iPhone)', (await ipField.inputValue()) === '192.168.10.11', await ipField.inputValue());
  check('Pavé numérique et pas de suggestions de contacts', (await ipField.getAttribute('inputmode')) === 'decimal' && (await ipField.getAttribute('autocomplete')) === 'off');
  await page.getByLabel('Masque de sous-réseau').pressSequentially('255,255,255,0');
  await tapText('Appliquer');
  await shot('02b-carte-reseau-virgule');
  await tapText('Terminal');
  await term('ipconfig');
  check('L\'adresse tapée avec des virgules est bien appliquée', (await termText()).includes('192.168.10.11'));
  // Terminal → Carte réseau → Terminal : la commande en cours de frappe, la sortie et le défilement sont gardés.
  for (let i = 0; i < 4; i++) await term('help');
  const out = page.locator('.term-out');
  const room = await out.evaluate((el) => el.scrollHeight - el.clientHeight);
  await out.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await input().fill('ping 192.168.10');
  await tapText('Carte réseau');
  await tapText('Terminal');
  check('Changer d\'onglet garde la commande en cours de frappe', (await input().inputValue()) === 'ping 192.168.10', await input().inputValue());
  check('Changer d\'onglet garde la sortie du terminal', (await termText()).includes('192.168.10.11'));
  const top = await out.evaluate((el) => el.scrollTop);
  check('Changer d\'onglet garde la position de défilement (remontée tout en haut)', room > 100 && top === 0, `scrollTop=${top}, marge=${room}`);
  await back();
  await tapDevice('PC1');
  await page.waitForSelector('.term');
  check('Revenir au schéma puis rouvrir le PC garde la commande en cours', (await input().inputValue()) === 'ping 192.168.10', await input().inputValue());
  await input().fill('');
  await back();

  // --- Renommer ---
  await tapDevice('R1');
  await page.waitForSelector('.term');
  await page.getByLabel('Actions').tap();
  await shot('03-menu-equipement');
  await noClip('menu équipement');
  await item('Renommer').tap();
  await page.locator('#rn').fill('PC1');
  await page.getByRole('button', { name: 'Valider', exact: true }).tap();
  const dupErr = await page.locator('.msg.err').innerText().catch(() => '');
  check('Renommer avec un nom déjà pris : refusé avec un message', dupErr.length > 0, dupErr);
  await shot('04-renommer-doublon');
  await page.locator('#rn').fill('ROUTEUR-AGENCE-NORD');
  await page.getByRole('button', { name: 'Valider', exact: true }).tap();
  await back();
  check('Renommer : le nouveau nom apparaît sur le schéma', (await labels()).includes('ROUTEUR-AGENCE-NORD'), (await labels()).join(', '));
  await shot('05-schema-nom-long');
  await tapText('Annuler');
  await page.waitForTimeout(150);
  check('Annuler un renommage remet l\'ancien nom', (await labels()).includes('R1'), (await labels()).join(', '));
  await page.locator('.toolbar button', { hasText: 'Rétablir' }).count(); // (pas de bouton Rétablir : normal)

  // --- Supprimer puis annuler ---
  await tapDevice('PC2');
  await page.getByLabel('Actions').tap();
  await item('Supprimer').tap();
  await shot('06-confirmer-suppression');
  await noClip('confirmation suppression');
  await page.getByRole('button', { name: 'Supprimer', exact: true }).last().tap();
  await page.waitForTimeout(200);
  check('Supprimer : l\'équipement et son câble disparaissent', (await devices()) === 4 && (await page.locator('line[data-link]').count()) === 2,
    `${await devices()} équipements, ${await page.locator('line[data-link]').count()} câbles`);
  await tapText('Annuler');
  await page.waitForTimeout(200);
  check('Annuler la suppression : équipement et câble reviennent', (await devices()) === 5 && (await page.locator('line[data-link]').count()) === 3);

  // --- Terminal : historique, curseur, Ctrl+C ---
  await tapDevice('R1');
  await page.waitForSelector('.term');
  await term('');
  await term('enable');
  await term('show ip interface brief');
  await key('Commande précédente');
  check('↑ rappelle la dernière commande', (await input().inputValue()) === 'show ip interface brief', await input().inputValue());
  await key('Commande précédente');
  check('↑ encore : la commande d\'avant', (await input().inputValue()) === 'enable', await input().inputValue());
  await key('Commande suivante');
  check('↓ revient à la suivante', (await input().inputValue()) === 'show ip interface brief', await input().inputValue());
  await input().fill('shw run');
  await input().evaluate((el: HTMLInputElement) => el.setSelectionRange(el.value.length, el.value.length));
  await key('Curseur à gauche');
  await key('Curseur à gauche');
  await key('Curseur à gauche');
  await key('Curseur à gauche');
  const pos = await input().evaluate((el: HTMLInputElement) => el.selectionStart);
  check('← déplace le curseur', pos === 3, `position ${pos}`);
  await key('Curseur à droite');
  const pos2 = await input().evaluate((el: HTMLInputElement) => el.selectionStart);
  check('→ déplace le curseur', pos2 === 4, `position ${pos2}`);
  await input().fill('conf');
  await page.locator('.key', { hasText: '^C' }).tap();
  check('Ctrl+C efface la ligne en cours', (await input().inputValue()) === '' && (await termText()).includes('conf^C'));
  // Ping IOS au rythme réel ; Ctrl+C pendant le ping affiche tout de suite la fin.
  await input().fill('ping 10.9.9.9');
  await input().press('Enter');
  await page.waitForTimeout(150);
  const during = await termText();
  check('Ping IOS : en cours après 0,15 s (pas instantané)', (await page.locator('.term[data-busy]').count()) === 1 && !during.includes('Success rate'));
  await page.locator('.key', { hasText: '^C' }).tap();
  await page.waitForTimeout(100);
  const after = await termText();
  check('Ctrl+C pendant le ping : résultat complet affiché tout de suite', (await page.locator('.term[data-busy]').count()) === 0 && after.includes('Success rate') && (await prompt()).endsWith('#'), await prompt());
  // Mauvaise commande, incomplète, ambiguë
  await term('shwo');
  await term('show');
  await term('c');
  const errs = await termText();
  check('Erreurs IOS : inconnue, incomplète, ambiguë', errs.includes('% Unknown command') || errs.includes('Invalid input'));
  check('Erreur « Incomplete command »', errs.includes('% Incomplete command.'));
  check('Erreur « Ambiguous command »', errs.includes('% Ambiguous command:  "c"'));
  await shot('07-terminal-erreurs');
  await noOverflow('terminal erreurs');

  // --- Redémarrage sans puis avec copy run start ---
  await term('conf t');
  await term('hostname PERDU');
  await term('end');
  await page.getByLabel('Actions').tap();
  await item('Redémarrer').tap();
  await shot('08-confirmer-redemarrage');
  await page.getByRole('button', { name: 'Redémarrer', exact: true }).last().tap();
  await page.waitForTimeout(200);
  await term('');
  check('Redémarrage sans copy run start : hostname perdu', (await prompt()) === 'Router>', await prompt());
  await term('enable');
  await term('conf t');
  await term('hostname GARDE');
  await term('end');
  await term('copy running-config startup-config');
  await term('');
  await page.getByLabel('Actions').tap();
  await item('Redémarrer').tap();
  await page.getByRole('button', { name: 'Redémarrer', exact: true }).last().tap();
  await page.waitForTimeout(200);
  await term('');
  check('Redémarrage après copy run start : hostname gardé', (await prompt()) === 'GARDE>', await prompt());
  await back();

  // --- Pare-feu : terminal ---
  await tapDevice('FW1');
  await page.waitForSelector('.term');
  await term('enable');
  await term('');
  await input().fill('');
  await page.locator('.key', { hasText: '?' }).tap();
  check('Pare-feu : ? liste les commandes', (await termText()).includes('configure'));
  await shot('09-terminal-pare-feu');
  await back();

  // --- Export puis import ---
  await page.waitForTimeout(700);
  await tapText('Menu');
  await shot('10-menu');
  await noClip('menu');
  const [download] = await Promise.all([page.waitForEvent('download'), item('Exporter').tap()]);
  const file = `${OUT}/qa-export.json`;
  await download.saveAs(file);
  check('Export JSON enregistré', download.suggestedFilename().endsWith('.json'));
  // Effacer, puis réimporter
  await tapText('Menu');
  await item('Tout effacer').tap();
  await page.getByRole('button', { name: 'Effacer', exact: true }).tap();
  await page.waitForTimeout(200);
  check('Réseau vidé avant import', (await devices()) === 0);
  await tapText('Menu');
  await page.locator('input[type=file]').setInputFiles(file);
  await page.getByRole('button', { name: 'Importer', exact: true }).tap();
  await page.waitForTimeout(400);
  const toast = await page.locator('.toast').innerText().catch(() => '');
  check('Import JSON : réseau restauré', (await devices()) === 5 && (await page.locator('line[data-link]').count()) === 3, `${await devices()} équipements — ${toast}`);
  check('Import JSON : message de confirmation', toast.includes('importé'), toast);
  await shot('11-apres-import');
  await tapDevice('R1');
  await term('enable');
  await term('show startup-config');
  check('Import JSON : la startup-config est conservée', (await termText()).includes('hostname GARDE'));
  await back();
  // Fichier invalide
  writeFileSync(`${OUT}/qa-invalide.json`, '{"pas": "un réseau"}');
  await tapText('Menu');
  await page.locator('input[type=file]').setInputFiles(`${OUT}/qa-invalide.json`);
  await page.getByRole('button', { name: 'Importer', exact: true }).tap();
  await page.waitForTimeout(400);
  const bad = await page.locator('.toast').innerText().catch(() => '');
  check('Import d\'un fichier invalide : refusé avec un message, réseau intact', bad.includes('Import impossible') && (await devices()) === 5, bad);
  await shot('12-import-invalide');

  // --- Rechargement : réseau conservé ---
  await page.waitForTimeout(700);
  await page.reload();
  await page.waitForSelector('g.dev');
  check('Rechargement : réseau conservé', (await devices()) === 5 && (await labels()).includes('FW1'), (await labels()).join(', '));

  // --- À propos (lisible jusqu'en bas) ---
  await tapText('Menu');
  await item('À propos').tap();
  await shot('13-a-propos-haut');
  await page.locator('.sheet .body, .sheet').last().evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.mouse.wheel(0, 5000);
  await shot('14-a-propos-bas');
  await noClip('À propos');
  await page.getByLabel('Fermer').tap();

  // --- Hors ligne après la première ouverture ---
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.reload();
  const offline = await page.waitForSelector('g.dev', { timeout: 5000 }).then(() => true).catch(() => false);
  check('Hors ligne : l\'appli s\'ouvre avec le réseau', offline && (await devices()) === 5);
  if (offline) {
    await tapDevice('PC1');
    await page.waitForSelector('.term');
    await term('ipconfig');
    check('Hors ligne : le terminal fonctionne', (await termText()).includes('Configuration IP'));
    await back();
  }
  await context.setOffline(false);

  check('Aucune erreur JavaScript', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  check('Scénario complet', false, String(e));
  await shot('zz-erreur');
} finally {
  await browser.close();
  server.httpServer.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} vérifications OK. Captures : ${OUT}/qa-*.png`);
process.exit(failed.length ? 1 : 0);
