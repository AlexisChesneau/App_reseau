// Test de l'interface sur un écran de téléphone de 390 px de large (tactile).
// Construit l'appli, la sert localement, la pilote comme un utilisateur et prend des captures.
// Usage : npm run test:ui   (captures dans le dossier captures/)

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

const server = await preview({ preview: { port: 4317, strictPort: true }, logLevel: 'silent' });
const url = 'http://localhost:4317/';
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  locale: 'fr-FR',
  acceptDownloads: true,
});
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const shot = (name: string) => page.screenshot({ path: `${OUT}/${name}.png` });
const noOverflow = async (where: string) => {
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  check(`Pas de débordement horizontal (${where})`, w <= 390, `largeur ${w}px`);
};
const tapText = (p: Page, text: string) => p.getByRole('button', { name: text, exact: true }).first().tap();
const deviceAt = async (label: string) => {
  const box = await page.locator('g.dev', { has: page.locator(`text=${label}`) }).first().boundingBox();
  if (!box) throw new Error(`Équipement ${label} introuvable`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 - 10 };
};
const tapDevice = async (label: string) => {
  const p = await deviceAt(label);
  await page.touchscreen.tap(p.x, p.y);
};
const term = async (cmd: string) => {
  const input = page.getByLabel('Commande', { exact: true });
  await input.fill(cmd);
  await input.press('Enter');
  // Ping / traceroute s'affichent au rythme réel : on attend la fin, comme un utilisateur.
  await page.waitForFunction(() => !document.querySelector('.term[data-busy]'), null, { timeout: 60000 });
};
const termText = () => page.locator('.term-out').innerText();

try {
  await page.goto(url);
  await page.waitForSelector('.toolbar');
  await shot('01-accueil-vide');
  await noOverflow('accueil');

  // Ajout d'équipements
  for (const [kind, n] of [['Routeur', 1], ['Switch L2', 1], ['Laptop', 2]] as const) {
    for (let i = 0; i < n; i++) {
      await tapText(page, 'Ajouter');
      await page.locator('.item', { hasText: kind }).tap();
    }
  }
  const count = await page.locator('g.dev').count();
  check('Ajout de 4 équipements', count === 4, `${count} trouvés`);

  // Déplacement (glisser) de PC2
  const before = await deviceAt('PC2');
  await page.mouse.move(before.x, before.y);
  await page.mouse.down();
  await page.mouse.move(before.x + 40, before.y + 60, { steps: 8 });
  await page.mouse.up();
  const after = await deviceAt('PC2');
  check('Déplacement par glisser', Math.abs(after.y - before.y) > 30);

  // Annuler le déplacement
  await tapText(page, 'Annuler');
  const undone = await deviceAt('PC2');
  check('Annuler remet l\'équipement en place', Math.abs(undone.y - before.y) < 3);

  // Liaisons avec choix du port
  const linkUp = async (a: string, pa: string, b: string, pb: string) => {
    await tapText(page, 'Relier');
    await tapDevice(a);
    await page.locator('.port', { hasText: pa }).first().tap();
    await tapDevice(b);
    await page.locator('.port', { hasText: pb }).first().tap();
  };
  await linkUp('PC1', 'Eth', 'SW1', 'Fa0/1');
  await linkUp('PC2', 'Eth', 'SW1', 'Fa0/2');
  await linkUp('SW1', 'Gi0/1', 'R1', 'Gi0/0');
  const lines = await page.locator('line[data-link]').count();
  check('3 câbles posés', lines === 3);
  const red = await page.locator('line[stroke="var(--red)"]').count();
  check('Lien vers le routeur rouge (port éteint par défaut)', red === 1, `${red} lien(s) rouge(s)`);
  await shot('02-schema-relie');

  // Tap sur le lien rouge : explication
  const redLine = await page.locator('line[stroke="var(--red)"]').first().boundingBox();
  if (redLine) await page.touchscreen.tap(redLine.x + redLine.width / 2, redLine.y + redLine.height / 2);
  const linkInfo = await page.locator('.sheet').innerText().catch(() => '');
  check('Le lien rouge explique la cause', linkInfo.includes('shutdown'), linkInfo.split('\n').slice(1, 3).join(' | '));
  await shot('03-lien-rouge');
  await page.getByLabel('Fermer').tap();

  // Terminal du routeur
  await tapDevice('R1');
  await page.waitForSelector('.term');
  await shot('04-terminal-routeur');
  for (const c of ['en', 'conf t', 'hostname R1', 'int g0/0', 'ip address 192.168.10.1 255.255.255.0', 'description LAN', 'no shutdown']) await term(c);
  // Touche ? (bouton rapide)
  await page.getByLabel('Commande', { exact: true }).fill('ip ');
  await page.locator('.key', { hasText: '?' }).tap();
  // Touche Tab
  await page.getByLabel('Commande', { exact: true }).fill('sh');
  await page.locator('.key', { hasText: 'Tab' }).tap();
  const tabbed = await page.getByLabel('Commande', { exact: true }).inputValue();
  check('Touche Tab complète « sh » en « shutdown »', tabbed === 'shutdown ', `« ${tabbed} »`);
  await page.getByLabel('Commande', { exact: true }).fill('');
  await page.locator('.key', { hasText: '^Z' }).tap();
  await term('show ip interface brief');
  const t1 = await termText();
  check('IOS : interface up/up après no shutdown', /GigabitEthernet0\/0 +192\.168\.10\.1 +YES manual up +up/.test(t1));
  check('Messages console %LINK affichés', t1.includes('%LINEPROTO-5-UPDOWN'));
  check('Aide ? affichée', t1.includes('Set the IP address of an interface'));
  check('Prompt mis à jour', (await page.locator('.prompt').innerText()) === 'R1#');
  await shot('05-terminal-show-ip-int-brief');
  await noOverflow('terminal');
  await page.getByLabel('Retour au schéma').tap();
  const green = await page.locator('line[stroke="var(--green)"]').count();
  check('Tous les liens verts', green === 3);

  // Laptop : carte réseau puis ping
  await tapDevice('PC1');
  await tapText(page, 'Carte réseau');
  await page.getByLabel('Adresse IPv4').fill('192.168.10.11');
  await page.locator('.chip').first().tap();
  await page.getByLabel('Passerelle par défaut').fill('192.168.10.1');
  await tapText(page, 'Appliquer');
  await shot('06-laptop-carte-reseau');
  await tapText(page, 'Terminal');
  // Le ping n'est pas instantané : une réponse par seconde, comme sous Windows.
  {
    const input = page.getByLabel('Commande', { exact: true });
    await input.fill('ping 192.168.10.1');
    await input.press('Enter');
    await page.waitForTimeout(400);
    const early = await termText();
    const replies = (t: string) => t.split('Réponse de 192.168.10.1').length - 1;
    const busy = await page.locator('.term[data-busy]').count();
    const promptHidden = (await page.locator('.prompt').innerText()).trim() === '';
    check('Ping progressif : après 0,4 s, une seule réponse et ping en cours', busy === 1 && replies(early) === 1 && !early.includes('Statistiques'), `réponses=${replies(early)}`);
    check('Ping progressif : invite masquée pendant le ping', promptHidden);
    await shot('06b-ping-en-cours');
    await page.waitForTimeout(1200);
    check('Ping progressif : 2e réponse une seconde plus tard', replies(await termText()) === 2);
    await page.waitForFunction(() => !document.querySelector('.term[data-busy]'), null, { timeout: 10000 });
  }
  const t2 = await termText();
  check('Ping progressif : 4 réponses puis statistiques à la fin', t2.split('Réponse de 192.168.10.1').length - 1 === 4 && t2.includes('Statistiques Ping'));
  check('Laptop : ping de la passerelle réussi', t2.includes('Réponse de 192.168.10.1 : octets=32'));
  await term('ping 192.168.10.12');
  const t3 = await termText();
  check('Laptop : ping vers PC2 non configuré → diagnostic', t3.includes('Raison :') && t3.includes('Indice :'));
  await shot('07-laptop-ping-diagnostic');
  await page.getByLabel('Retour au schéma').tap();

  // Persistance : recharger la page
  await page.waitForTimeout(700);
  await page.reload();
  await page.waitForSelector('g.dev');
  const kept = await page.locator('g.dev').count();
  check('Sauvegarde automatique (après rechargement)', kept === 4, `${kept} équipements`);
  await tapDevice('R1');
  await term('enable');
  await term('show running-config');
  check('running-config conservée après rechargement de l\'appli', (await termText()).includes('hostname R1'));
  await page.getByLabel('Retour au schéma').tap();

  // Export JSON
  await tapText(page, 'Menu');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('.item', { hasText: 'Exporter' }).tap()]);
  check('Export JSON', download.suggestedFilename().endsWith('.json'), download.suggestedFilename());

  // Lab LAN
  await tapText(page, 'Menu');
  await page.locator('.item', { hasText: 'Labs' }).tap();
  await shot('08-liste-labs');
  await page.locator('.item', { hasText: 'Bac à sable' }).first().isVisible();
  await page.locator('.item', { hasText: /^LAN/ }).tap();
  await page.waitForSelector('.sheet h2:has-text("Lab LAN")');
  await shot('09-lab-consigne');
  await tapText(page, 'Adressage');
  await shot('10-lab-adressage');
  await tapText(page, 'Vérifier');
  await tapText(page, 'Vérifier mon réseau');
  const verif = await page.locator('.sheet').innerText();
  check('Lab : vérification affichée', verif.includes('points validés'));
  await shot('11-lab-verification');
  await noOverflow('lab');
  await page.getByLabel('Fermer').tap();
  await shot('12-lab-schema');

  // Lab dépannage : diagnostic depuis un laptop
  await tapText(page, 'Menu');
  await page.locator('.item', { hasText: 'Labs' }).tap();
  await page.locator('.item', { hasText: 'Dépannage LAN' }).tap();
  await page.waitForSelector('.sheet h2:has-text("Lab Dépannage LAN")');
  await page.getByLabel('Fermer').tap();
  await tapDevice('PC1');
  await term('ping 192.168.10.12');
  const dep = await termText();
  check('Dépannage : le ping donne un résultat avec statistiques', dep.includes('Statistiques Ping'));
  await page.getByRole('button', { name: 'Taille du texte' }).tap();
  await shot('13-depannage-ping-petit-texte');
  await page.getByLabel('Retour au schéma').tap();

  // Bac à sable : boucle de switchs signalée
  await tapText(page, 'Menu');
  await page.locator('.item', { hasText: 'Labs' }).tap();
  await page.locator('.item', { hasText: 'Bac à sable' }).tap();
  await page.waitForSelector('g.dev');
  await tapText(page, 'Ajouter');
  await page.locator('.item', { hasText: 'Switch L2' }).tap();
  await page.waitForTimeout(300);
  await linkUp('SW1', 'Gi0/2', 'SW2', 'Gi0/1');
  await linkUp('SW1', 'Fa0/24', 'SW2', 'Fa0/24');
  const loop = await page.locator('.banner.warn').innerText().catch(() => '');
  check('Boucle de switchs détectée et signalée', loop.includes('STP simplifié'));
  await shot('14-boucle-switchs');
  await page.waitForTimeout(3000);
  check('Le message temporaire disparaît seul', (await page.locator('.toast').count()) === 0);

  // --- Étape 2 : lab VLAN au terminal ---------------------------------------
  const openLab = async (name: RegExp, title: string) => {
    await tapText(page, 'Menu');
    await page.locator('.item', { hasText: 'Labs' }).tap();
    await page.locator('.item', { hasText: name }).tap();
    await page.waitForSelector(`.sheet h2:has-text("Lab ${title}")`);
  };
  await openLab(/^VLAN/, 'VLAN');
  await shot('15-lab-vlan-consigne');
  await tapText(page, 'Adressage');
  await shot('16-lab-vlan-adressage');
  await noOverflow('adressage VLAN');
  await page.getByLabel('Fermer').tap();
  const swCmds = ['en', 'conf t', 'vlan 10', 'name ADMIN', 'vlan 20', 'name COMPTA', 'vlan 99', 'exit',
    'int fa0/1', 'switchport mode access', 'switchport access vlan 10',
    'int fa0/2', 'switchport mode access', 'switchport access vlan 20'];
  await tapDevice('SW1');
  await page.waitForSelector('.term');
  for (const c of swCmds.slice(0, 3)) await term(c);
  check('Invite (config-vlan)#', (await page.locator('.prompt').innerText()) === 'Switch(config-vlan)#');
  for (const c of swCmds.slice(3)) await term(c);
  for (const c of ['int g0/1', 'switchport mode trunk', 'switchport trunk native vlan 99', 'end', 'show vlan brief']) await term(c);
  const vb = await termText();
  check('show vlan brief : VLAN et ports en accès', /10 +ADMIN +active +Fa0\/1/.test(vb) && /20 +COMPTA +active +Fa0\/2/.test(vb));
  await shot('17-show-vlan-brief');
  await noOverflow('show vlan brief');
  await term('show interfaces trunk');
  const it = await termText();
  check('show interfaces trunk : Gi0/1 en trunk, natif 99', /Gi0\/1 +on +802\.1q +trunking +99/.test(it));
  await shot('18-show-interfaces-trunk');
  await page.getByLabel('Retour au schéma').tap();
  // SW2 n'est pas encore configuré : trunk négocié mais VLAN natif différent → pastille d'avertissement.
  const warnBadge = page.locator('.link-warn circle').first();
  check('Pastille d\'avertissement sur le trunk incohérent', await warnBadge.isVisible().catch(() => false));
  const wb = await warnBadge.boundingBox();
  if (wb) await page.touchscreen.tap(wb.x + wb.width / 2, wb.y + wb.height / 2);
  await page.waitForTimeout(400);
  const sheetTxt = await page.locator('.sheet').innerText().catch(() => '');
  check('Le câble explique l\'incohérence de VLAN natif', sheetTxt.includes('VLAN natif') && sheetTxt.includes('trunk 802.1Q'), sheetTxt.split('\n').slice(2, 4).join(' | '));
  await shot('19-cable-vlan-natif');
  await page.getByLabel('Fermer').tap();
  await tapDevice('SW2');
  await page.waitForSelector('.term');
  for (const c of [...swCmds, 'int g0/1', 'switchport mode trunk', 'switchport trunk native vlan 99', 'end', 'copy running-config startup-config', '']) await term(c);
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('SW1');
  await term('copy running-config startup-config');
  await term('');
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('PC1');
  await term('ping 192.168.10.12');
  check('PC1 joint PC3 à travers le trunk', (await termText()).includes('Réponse de 192.168.10.12 : octets=32'));
  await page.getByLabel('Retour au schéma').tap();
  await page.locator('.labcard button').tap();
  await tapText(page, 'Vérifier');
  await tapText(page, 'Vérifier mon réseau');
  const v2 = await page.locator('.sheet').innerText();
  check('Lab VLAN entièrement validé', v2.includes('Bravo, tout fonctionne'), v2.split('\n').find((l) => l.includes('points')) ?? '');
  await shot('20-lab-vlan-valide');
  await page.getByLabel('Fermer').tap();

  // --- Étape 2 : inter-VLAN, sous-interface et diagnostic ----------------------
  await openLab(/^Inter-VLAN/, 'Inter-VLAN');
  await page.getByLabel('Fermer').tap();
  await tapDevice('R1');
  await page.waitForSelector('.term');
  for (const c of ['en', 'conf t', 'int g0/0', 'no shutdown', 'int g0/0.10']) await term(c);
  check('Invite (config-subif)#', (await page.locator('.prompt').innerText()) === 'Router(config-subif)#');
  await term('ip address 192.168.10.1 255.255.255.0');
  check('IP refusée avant l\'encapsulation (message IOS)', (await termText()).includes('only allowed if that subinterface is already configured'));
  for (const c of ['encapsulation dot1Q 10', 'ip address 192.168.10.1 255.255.255.0', 'end']) await term(c);
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('PC1');
  await term('ping 192.168.10.1');
  const d2 = await termText();
  check('Diagnostic VLAN : le port du switch vers R1 doit être en trunk', d2.includes('Raison :') && d2.includes('switchport mode trunk'));
  await shot('21-diagnostic-trunk-manquant');
  await page.getByLabel('Retour au schéma').tap();

  // --- Étape 3 : agences A/B, route retour manquante puis OSPF ----------------
  await openLab(/^Agences A\/B/, 'Agences A/B');
  await page.getByLabel('Fermer').tap();
  await tapDevice('R1');
  await page.waitForSelector('.term');
  for (const c of ['en', 'conf t', 'int g0/1', 'ip address 10.0.0.1 255.255.255.252', 'no shutdown', 'exit', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'end']) await term(c);
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('R2');
  await page.waitForSelector('.term');
  for (const c of ['en', 'conf t', 'int g0/1', 'ip address 10.0.0.2 255.255.255.252', 'no shutdown', 'end']) await term(c);
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('PC1');
  await term('ping 192.168.30.11');
  const ret = await termText();
  check('Sans route retour : blocage au retour expliqué sur R2', ret.includes('Blocage au retour') && ret.includes('R2 n\'a aucune route vers 192.168.10.11') && ret.includes('ip route 192.168.10.0 255.255.255.0 10.0.0.1'));
  await shot('22-route-retour-manquante');
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('R2');
  for (const c of ['conf t', 'router ospf 1']) await term(c);
  check('Invite (config-router)#', (await page.locator('.prompt').innerText()) === 'R2(config-router)#');
  for (const c of ['network 10.0.0.0 0.0.0.3 area 0', 'network 192.168.30.0 0.0.0.255 area 0', 'end']) await term(c);
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('R1');
  for (const c of ['conf t', 'router ospf 1', 'network 10.0.0.0 0.0.0.3 area 0', 'network 192.168.10.0 0.0.0.255 area 0', 'network 192.168.20.0 0.0.0.255 area 0', 'end']) await term(c);
  check('Message %OSPF-5-ADJCHG ... FULL', (await termText()).includes('from LOADING to FULL'));
  await term('show ip route');
  const rt = await termText();
  check('show ip route : route statique S et réseaux connectés', rt.includes('S     192.168.30.0/24 [1/0] via 10.0.0.2') && rt.includes('C        10.0.0.0/30'));
  await shot('23-show-ip-route');
  await term('show ip ospf neighbor');
  check('show ip ospf neighbor : voisin FULL', /FULL\/(DR|BDR)/.test(await termText()));
  await shot('24-ospf-neighbor');
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('PC1');
  await term('ping 192.168.30.11');
  check('PC1 joint l\'agence B (OSPF fournit la route retour)', (await termText()).includes('Réponse de 192.168.30.11 : octets=32'));
  await page.getByLabel('Retour au schéma').tap();

  // --- Étape 4 : DHCP et enable secret ---------------------------------------
  await openLab(/^DHCP/, 'DHCP');
  await page.getByLabel('Fermer').tap();
  await tapDevice('PC1');
  await page.waitForSelector('.term');
  await term('ipconfig');
  check('Laptop en DHCP sans serveur : adresse APIPA', (await termText()).includes('169.254.'));
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('R1');
  await page.waitForSelector('.term');
  for (const c of ['en', 'conf t', 'ip dhcp excluded-address 192.168.10.1 192.168.10.10', 'ip dhcp pool V10']) await term(c);
  check('Invite (dhcp-config)#', (await page.locator('.prompt').innerText()).trim() === 'R1(dhcp-config)#');
  for (const c of ['network 192.168.10.0 255.255.255.0', 'default-router 192.168.10.1', 'exit', 'enable secret Test1', 'end', 'disable', 'enable']) await term(c);
  const cmdInput = page.getByLabel('Commande', { exact: true });
  check('Mot de passe enable masqué à la saisie', (await cmdInput.getAttribute('type')) === 'password');
  await term('Test1');
  check('enable secret accepté', (await page.locator('.prompt').innerText()).trim() === 'R1#');
  // « enable secret Test1 » s'affiche (comme sur IOS) ; la saisie au prompt Password:, elle, ne doit pas s'afficher.
  check('Le mot de passe saisi n\'apparaît pas à l\'écran', (await termText()).split('Test1').length - 1 === 1);
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('PC1');
  await term('ipconfig /renew');
  const renew = await termText();
  check('ipconfig /renew : bail DHCP 192.168.10.11 reçu de R1', renew.includes('192.168.10.11'));
  await shot('25-dhcp-renew');
  await page.getByLabel('Retour au schéma').tap();

  // --- Étape 5 : pare-feu ----------------------------------------------------
  await tapText(page, 'Ajouter');
  const fwItem = page.locator('.item', { hasText: 'Pare-feu' });
  check('Le pare-feu peut être ajouté', await fwItem.isEnabled());
  await shot('26-ajout-pare-feu');
  await page.getByLabel('Fermer').tap();
  await openLab(/^Pare-feu/, 'Pare-feu à états');
  await shot('27-lab-pare-feu');
  await page.getByLabel('Fermer').tap();
  await shot('28-schema-pare-feu');
  await tapDevice('FW1');
  await page.waitForSelector('.term');
  await term('enable');
  check('Pare-feu : invite Password: masquée', (await cmdInput.getAttribute('type')) === 'password');
  await term('');
  const fwCmds = ['configure terminal',
    'interface GigabitEthernet0/0', 'nameif outside', 'ip address 203.0.113.2 255.255.255.248', 'no shutdown',
    'interface GigabitEthernet0/1', 'nameif inside', 'ip address 192.168.1.1 255.255.255.0', 'no shutdown',
    'interface GigabitEthernet0/2', 'nameif dmz', 'security-level 50', 'ip address 172.16.1.1 255.255.255.0', 'no shutdown', 'exit',
    'route outside 0.0.0.0 0.0.0.0 203.0.113.1',
    'object network LAN', 'subnet 192.168.1.0 255.255.255.0', 'nat (inside,outside) dynamic interface',
    'object network SRV', 'host 172.16.1.10', 'nat (dmz,outside) static 203.0.113.5', 'exit',
    'access-list OUTSIDE-IN extended permit icmp any host 172.16.1.10 echo', 'access-group OUTSIDE-IN in interface outside', 'end', 'write memory'];
  for (const c of fwCmds.slice(0, 3)) await term(c);
  check('Invite du pare-feu FW1(config-if)#', (await page.locator('.prompt').innerText()).trim() === 'FW1(config-if)#');
  for (const c of fwCmds.slice(3)) await term(c);
  check('nameif inside : niveau 100 par défaut', (await termText()).includes('Security level for "inside" set to 100 by default'));
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('PC1');
  await term('ping 198.51.100.10');
  check('PC1 (inside) joint WEB sur Internet à travers le pare-feu', (await termText()).includes('Réponse de 198.51.100.10 : octets=32'));
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('SRV');
  await term('ping 192.168.1.11');
  const fwDiag = await termText();
  check('SRV (dmz) → PC1 (inside) refusé et expliqué', fwDiag.includes('security-level 50') && fwDiag.includes('Raison :'));
  await shot('29-pare-feu-refus');
  await noOverflow('diagnostic pare-feu');
  await page.getByLabel('Retour au schéma').tap();
  await tapDevice('FW1');
  await term('show conn');
  check('show conn : connexion ICMP inside → outside', /ICMP outside {2}198\.51\.100\.10:\d+ inside {2}192\.168\.1\.11:\d+/.test(await termText()));
  await term('show xlate');
  check('show xlate : PAT vers 203.0.113.2', (await termText()).includes('to outside:203.0.113.2'));
  await shot('30-show-xlate');
  await page.getByLabel('Retour au schéma').tap();
  await page.locator('.labcard button').tap();
  await tapText(page, 'Vérifier');
  await tapText(page, 'Vérifier mon réseau');
  const v5 = await page.locator('.sheet').innerText();
  check('Lab pare-feu entièrement validé', v5.includes('Bravo, tout fonctionne'), v5.split('\n').find((l) => l.includes('points')) ?? '');
  await shot('31-lab-pare-feu-valide');
  await page.getByLabel('Fermer').tap();

  // Hors ligne : le service worker doit servir l'appli sans réseau
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForSelector('.toolbar');
  await context.setOffline(true);
  await page.reload();
  const offlineOk = await page.waitForSelector('.toolbar', { timeout: 5000 }).then(() => true).catch(() => false);
  check('Fonctionne hors ligne (rechargement sans réseau)', offlineOk);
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
console.log(`\n${results.length - failed.length}/${results.length} vérifications OK. Captures : ${OUT}/`);
process.exit(failed.length ? 1 : 0);
