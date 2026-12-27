// Étape 4 : labs « DHCP », « ACL et SSH », « NAT ».

import {
  addLink, createDevice, echo, emptyNetwork, renewLaptop, routingTable, analyze, saveConfig, sameSubnet, shortIf, sshConnect, vtyOf,
  type IosDevice, type LaptopDevice, type Network, type SwitchDevice,
} from '../engine';
import { cloneNet, customCheck, dev, pingCheck, savedCheck } from './checks';
import { solvedAgencesStatic } from './routing';
import type { AddressRow, CheckResult, Lab, LabCheck } from './types';

const MASK = '255.255.255.0';
const LINK_MASK = '255.255.255.252';
const missing = (n: string): CheckResult => ({ ok: false, detail: `${n} est introuvable sur le schéma.` });

const AGENCES: AddressRow[] = [
  { device: 'R1', iface: 'Gi0/0.10', ip: '192.168.10.1', mask: MASK, vlan: '10' },
  { device: 'R1', iface: 'Gi0/0.20', ip: '192.168.20.1', mask: MASK, vlan: '20' },
  { device: 'R1', iface: 'Gi0/1 → R2', ip: '10.0.0.1', mask: LINK_MASK },
  { device: 'R2', iface: 'Gi0/1 → R1', ip: '10.0.0.2', mask: LINK_MASK },
  { device: 'R2', iface: 'Gi0/0', ip: '192.168.30.1', mask: MASK, vlan: '30' },
];

// --- DHCP ----------------------------------------------------------------------

/** Le laptop obtient un bail (simulé sur une copie : ipconfig /renew), dans le bon réseau, avec passerelle ; puis le ping passe. */
function dhcpCheck(pcId: string, network: string, target: string, via?: string): LabCheck {
  return customCheck(`${pcId} obtient par DHCP une adresse du réseau ${network}/24 (hors .1 à .10) et joint ${target}${via ? ` (${via})` : ''}`, (net) => {
    const sim = cloneNet(net);
    const pc = dev(sim, pcId);
    if (!pc || pc.kind !== 'laptop') return missing(pcId);
    if (pc.ipConfig.mode !== 'dhcp') return { ok: false, detail: `${pcId} est en IP fixe : choisissez DHCP dans l'onglet « Carte réseau ».` };
    const r = renewLaptop(sim, pc.id);
    if (r.noMedia) return { ok: false, detail: `${pcId} : câble débranché ou lien inactif.` };
    if (!r.lease) return { ok: false, detail: r.diag ? `${r.diag.device}${r.diag.iface ? ' ' + shortIf(r.diag.iface) : ''} : ${r.diag.reason} Indice : ${r.diag.hint}` : 'Aucun serveur DHCP n\'a répondu.' };
    const ip = r.lease.ip;
    if (!sameSubnet(ip, network, MASK)) return { ok: false, detail: `${pcId} reçoit ${ip}, hors du réseau ${network}/24 : vérifiez la commande network du pool.` };
    if (Number(ip.split('.')[3]) <= 10) return { ok: false, detail: `${pcId} reçoit ${ip}, dans la plage réservée .1 à .10 : ip dhcp excluded-address ${network.replace(/0$/, '1')} ${network.replace(/0$/, '10')}.` };
    if (!r.lease.gateway) return { ok: false, detail: `Le bail de ${pcId} n'a pas de passerelle : default-router dans le pool.` };
    let last = echo(sim, pc.id, target);
    for (let i = 0; i < 3 && last.status !== 'ok'; i++) last = echo(sim, pc.id, target);
    if (last.status === 'ok') return { ok: true };
    const d = last.diag;
    return { ok: false, detail: `Adresse ${ip} obtenue, mais le ping vers ${target} échoue. ${d ? `${d.device} : ${d.reason} Indice : ${d.hint}` : ''}` };
  });
}

function dhcpBase(): Network {
  const net = solvedAgencesStatic();
  for (const id of ['PC1', 'PC2', 'PC3']) {
    const pc = net.devices[id] as LaptopDevice;
    pc.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
  }
  // Sans serveur, les laptops ont pris une adresse APIPA.
  for (const id of ['PC1', 'PC2', 'PC3']) renewLaptop(net, id);
  return net;
}

export const dhcpLab: Lab = {
  id: 'dhcp',
  title: 'DHCP',
  step: 4,
  summary: 'Un serveur DHCP sur R1 pour les deux agences, avec un relais sur R2.',
  consigne: [
    'Les agences A et B sont reliées (routes statiques). Les trois laptops sont en DHCP, mais aucun serveur ne répond : ils ont une adresse 169.254.x.x (APIPA).',
    'Sur R1, créez un pool pour le VLAN 10, un pour le VLAN 20 et un pour l\'agence B (192.168.30.0/24), avec la passerelle (.1) de chaque réseau.',
    'Dans chaque réseau, les adresses .1 à .10 sont réservées (équipements) : excluez-les.',
    'R2 ne doit pas être serveur DHCP : il relaie les demandes de l\'agence B vers R1 (ip helper-address).',
    'Sur chaque laptop : ipconfig /renew, puis ipconfig /all et ping. Vérifiez show ip dhcp binding sur R1.',
    'Enregistrez R1 et R2.',
  ],
  adressage: [
    ...AGENCES,
    { device: 'PC1', iface: 'VLAN 10', ip: 'DHCP', mask: MASK, gateway: '192.168.10.1', vlan: '10' },
    { device: 'PC2', iface: 'VLAN 20', ip: 'DHCP', mask: MASK, gateway: '192.168.20.1', vlan: '20' },
    { device: 'PC3', iface: 'Agence B', ip: 'DHCP', mask: MASK, gateway: '192.168.30.1', vlan: '30' },
  ],
  indices: [
    'ip dhcp excluded-address 192.168.10.1 192.168.10.10 (en mode config, avant ou après le pool).',
    'ip dhcp pool VLAN10 fait passer en (dhcp-config)# : network 192.168.10.0 255.255.255.0, puis default-router 192.168.10.1.',
    'Le pool de l\'agence B se crée aussi sur R1 : R1 choisit le pool d\'après l\'adresse du relais (giaddr = 192.168.30.1).',
    'Sur R2 : interface g0/0, puis ip helper-address 10.0.0.1 (l\'adresse de R1 sur le lien).',
    'La réponse du serveur doit revenir au relais : R1 doit avoir une route vers 192.168.30.0 (c\'est déjà le cas ici).',
    'Une adresse 169.254.x.x signifie « aucun serveur DHCP n\'a répondu » : ipconfig /renew affiche la raison.',
  ],
  setup: () => ({ net: dhcpBase(), state: {} }),
  checks: () => [
    dhcpCheck('PC1', '192.168.10.0', '192.168.30.1'),
    dhcpCheck('PC2', '192.168.20.0', '192.168.30.1'),
    dhcpCheck('PC3', '192.168.30.0', '192.168.10.1', 'via le relais de R2'),
    customCheck('R2 n\'est pas serveur DHCP (il relaie vers R1)', (net) => {
      const r2 = dev(net, 'R2');
      if (!r2 || r2.kind === 'laptop') return missing('R2');
      if (Object.keys(r2.running.dhcpPools ?? {}).length) return { ok: false, detail: 'R2 a un pool DHCP : supprimez-le (no ip dhcp pool <nom>) et utilisez ip helper-address 10.0.0.1 sur G0/0.' };
      const relay = Object.values(r2.running.interfaces).some((i) => i.helpers?.length);
      return relay ? { ok: true } : { ok: false, detail: 'Aucune interface de R2 n\'a ip helper-address.' };
    }),
    savedCheck(['R1', 'R2']),
  ],
  correction: () => [
    {
      title: 'R1 (serveur)',
      lines: [
        'enable', 'configure terminal',
        'ip dhcp excluded-address 192.168.10.1 192.168.10.10',
        'ip dhcp excluded-address 192.168.20.1 192.168.20.10',
        'ip dhcp excluded-address 192.168.30.1 192.168.30.10',
        'ip dhcp pool VLAN10', ' network 192.168.10.0 255.255.255.0', ' default-router 192.168.10.1', ' dns-server 8.8.8.8', ' exit',
        'ip dhcp pool VLAN20', ' network 192.168.20.0 255.255.255.0', ' default-router 192.168.20.1', ' dns-server 8.8.8.8', ' exit',
        'ip dhcp pool AGENCE-B', ' network 192.168.30.0 255.255.255.0', ' default-router 192.168.30.1', ' dns-server 8.8.8.8', ' end',
        'copy running-config startup-config',
      ],
    },
    { title: 'R2 (relais)', lines: ['enable', 'configure terminal', 'interface GigabitEthernet0/0', ' ip helper-address 10.0.0.1', ' end', 'copy running-config startup-config'] },
    { title: 'Vérification', lines: ['Sur chaque laptop : ipconfig /renew puis ipconfig /all', 'R1 : show ip dhcp binding', 'PC3 : ping 192.168.10.1'] },
  ],
};

// --- ACL et SSH --------------------------------------------------------------------

/** Le ping doit échouer, et c'est bien une ACL qui le bloque (pas une panne). */
function blockedCheck(label: string, from: string, to: string): LabCheck {
  return customCheck(label, (net) => {
    const sim = cloneNet(net);
    const src = dev(sim, from);
    if (!src) return missing(from);
    let last = echo(sim, src.id, to);
    for (let i = 0; i < 3 && last.arpPending; i++) last = echo(sim, src.id, to);
    if (last.status === 'ok') return { ok: false, detail: `Le ping de ${from} vers ${to} passe encore : aucune ACL ne le bloque.` };
    const byAcl = last.prohibited || /ACL/.test(last.diag?.reason ?? '');
    return byAcl ? { ok: true } : { ok: false, detail: `Le ping échoue, mais pas à cause d'une ACL : ${last.diag?.reason ?? 'pas de réponse'}` };
  });
}

function sshTo(net: Network, from: string, ip: string) {
  const sim = cloneNet(net);
  const src = dev(sim, from);
  return src ? sshConnect(sim, src.id, ip) : undefined;
}

const sshChecks = (): LabCheck[] => [
  customCheck('R1 : enable secret configuré', (net) => {
    const r1 = dev(net, 'R1');
    if (!r1 || r1.kind === 'laptop') return missing('R1');
    return r1.running.enableSecret ? { ok: true } : { ok: false, detail: 'enable secret <mot de passe> en mode config.' };
  }),
  customCheck('R1 : SSH seulement (pas de Telnet), avec des comptes locaux', (net) => {
    const r1 = dev(net, 'R1');
    if (!r1 || r1.kind === 'laptop') return missing('R1');
    const vty = vtyOf(r1);
    if (!r1.running.rsaBits) return { ok: false, detail: 'Pas de clés RSA : ip domain-name <domaine>, puis crypto key generate rsa (1024).' };
    if (vty.login !== 'local') return { ok: false, detail: 'line vty 0 4, puis login local.' };
    if (!r1.running.users?.length) return { ok: false, detail: 'Créez un compte : username <nom> secret <mot de passe>.' };
    if (vty.transport !== 'ssh') return { ok: false, detail: 'Les lignes vty acceptent encore Telnet : transport input ssh.' };
    return { ok: true };
  }),
  customCheck('PC1 (administrateur) se connecte en SSH à R1 (192.168.10.1)', (net) => {
    const r = sshTo(net, 'PC1', '192.168.10.1');
    if (!r) return missing('PC1');
    if (r.status === 'ok') return { ok: true };
    return { ok: false, detail: r.diag ? `${r.diag.reason} Indice : ${r.diag.hint}` : `Connexion impossible (${r.status}).` };
  }),
  customCheck('PC2 ne peut pas se connecter en SSH à R1 (access-class)', (net) => {
    const r = sshTo(net, 'PC2', '192.168.20.1');
    if (!r) return missing('PC2');
    if (r.status === 'ok') return { ok: false, detail: 'PC2 peut ouvrir une session SSH sur R1 : appliquez une ACL standard aux lignes vty (access-class <acl> in) qui n\'autorise que PC1.' };
    return /access-class/.test(r.diag?.reason ?? '') ? { ok: true } : { ok: false, detail: `PC2 est bloqué, mais pas par access-class : ${r.diag?.reason ?? r.status}` };
  }),
];

export const aclLab: Lab = {
  id: 'acl',
  title: 'ACL et SSH',
  step: 4,
  summary: 'Filtrer le trafic entre services et agences, et sécuriser l\'administration de R1.',
  consigne: [
    'Les agences A et B communiquent (routes statiques). PC1 est le poste de l\'administrateur (VLAN 10), PC2 celui de la comptabilité (VLAN 20).',
    'ACL standard : le VLAN 20 ne doit pas joindre l\'agence B. Le VLAN 10 la joint toujours.',
    'ACL étendue : le VLAN 20 ne doit pas pinger le VLAN 10. Le VLAN 10 peut toujours pinger le VLAN 20.',
    'Administration de R1 : enable secret, SSH uniquement (login local, transport input ssh), et seul PC1 peut s\'y connecter (access-class).',
    'Vérifiez avec ping, ssh -l <utilisateur> 192.168.10.1 depuis PC1, et show access-lists. Enregistrez R1 et R2.',
  ],
  adressage: [
    ...AGENCES,
    { device: 'PC1', iface: 'Admin', ip: '192.168.10.11', mask: MASK, gateway: '192.168.10.1', vlan: '10' },
    { device: 'PC2', iface: 'Compta', ip: '192.168.20.11', mask: MASK, gateway: '192.168.20.1', vlan: '20' },
    { device: 'PC3', iface: 'Agence B', ip: '192.168.30.11', mask: MASK, gateway: '192.168.30.1', vlan: '30' },
  ],
  indices: [
    'Une ACL standard ne regarde que la source : placez-la près de la destination (R2, interface G0/0, en sortie).',
    'access-list 1 deny 192.168.20.0 0.0.0.255, puis access-list 1 permit any (sinon le deny implicite bloque tout).',
    'ACL étendue : deny icmp 192.168.20.0 0.0.0.255 192.168.10.0 0.0.0.255 echo, puis permit ip any any. Placez-la près de la source (R1 G0/0.20, en entrée).',
    'Le mot-clé echo ne bloque que les demandes de ping : les réponses (echo-reply) du VLAN 20 vers le VLAN 10 passent encore.',
    'SSH : hostname (déjà fait), ip domain-name lab.local, crypto key generate rsa (1024), username admin secret <mot de passe>.',
    'line vty 0 4 : login local, transport input ssh, access-class 10 in (avec access-list 10 permit host 192.168.10.11).',
  ],
  setup: () => ({ net: solvedAgencesStatic(), state: {} }),
  checks: () => [
    pingCheck('PC1 (VLAN 10) joint l\'agence B', 'PC1', '192.168.30.11'),
    blockedCheck('PC2 (VLAN 20) ne joint pas l\'agence B (bloqué par une ACL)', 'PC2', '192.168.30.11'),
    blockedCheck('PC2 (VLAN 20) ne peut pas pinger PC1 (bloqué par une ACL)', 'PC2', '192.168.10.11'),
    pingCheck('PC1 (VLAN 10) peut pinger PC2 (VLAN 20)', 'PC1', '192.168.20.11'),
    ...sshChecks(),
    savedCheck(['R1', 'R2']),
  ],
  correction: () => [
    { title: 'R2 (ACL standard, près de la destination)', lines: ['enable', 'configure terminal', 'access-list 1 deny 192.168.20.0 0.0.0.255', 'access-list 1 permit any', 'interface GigabitEthernet0/0', ' ip access-group 1 out', ' end', 'copy running-config startup-config'] },
    {
      title: 'R1 (ACL étendue, près de la source)',
      lines: ['enable', 'configure terminal', 'ip access-list extended COMPTA-IN', ' deny icmp 192.168.20.0 0.0.0.255 192.168.10.0 0.0.0.255 echo', ' permit ip any any', ' exit', 'interface GigabitEthernet0/0.20', ' ip access-group COMPTA-IN in', ' exit'],
    },
    {
      title: 'R1 (SSH, à la suite du bloc précédent : toujours en mode configuration)',
      lines: ['enable secret Cl@sse1', 'ip domain-name lab.local', 'crypto key generate rsa modulus 1024', 'username admin secret Adm1n!', 'ip ssh version 2', 'access-list 10 permit host 192.168.10.11', 'line vty 0 4', ' login local', ' transport input ssh', ' access-class 10 in', ' end', 'copy running-config startup-config'],
    },
    { title: 'Vérification', lines: ['PC2 : ping 192.168.30.11 (refusé par l\'ACL 1 de R2)', 'PC1 : ssh -l admin 192.168.10.1', 'R1 et R2 : show access-lists (compteurs « matches »)'] },
  ],
};

// --- NAT -----------------------------------------------------------------------

const cable = (net: Network, a: string, pa: string, b: string, pb: string) => {
  const r = addLink(net, { device: a, port: pa }, { device: b, port: pb });
  if (typeof r === 'string') throw new Error(r);
};

/** LAN 192.168.1.0/24 — R1 — 203.0.113.0/29 — FAI — 198.51.100.0/24 (WEB, un poste sur Internet). */
function natBase(): Network {
  const net = emptyNetwork();
  const r1 = createDevice(net, 'router', 110, 70, { id: 'R1', label: 'R1' }) as IosDevice;
  const fai = createDevice(net, 'router', 285, 70, { id: 'FAI', label: 'FAI' }) as IosDevice;
  const sw = createDevice(net, 'switch', 110, 200, { id: 'SW1', label: 'SW1' }) as SwitchDevice;
  const lap = (id: string, x: number, y: number, ip: string, mask: string, gw: string) => {
    const p = createDevice(net, 'laptop', x, y, { id, label: id }) as LaptopDevice;
    p.ipConfig = { mode: 'static', ip, mask, gateway: gw };
  };
  lap('PC1', 55, 330, '192.168.1.11', MASK, '192.168.1.1');
  lap('PC2', 165, 330, '192.168.1.12', MASK, '192.168.1.1');
  lap('WEB', 285, 220, '198.51.100.10', MASK, '198.51.100.1');
  cable(net, 'SW1', 'GigabitEthernet0/1', 'R1', 'GigabitEthernet0/0');
  cable(net, 'PC1', 'Ethernet', 'SW1', 'FastEthernet0/1');
  cable(net, 'PC2', 'Ethernet', 'SW1', 'FastEthernet0/2');
  cable(net, 'R1', 'GigabitEthernet0/1', 'FAI', 'GigabitEthernet0/1');
  cable(net, 'WEB', 'Ethernet', 'FAI', 'GigabitEthernet0/0');
  sw.running.hostname = 'SW1';
  r1.running.hostname = 'R1';
  r1.running.interfaces['GigabitEthernet0/0'] = { shutdown: false, description: 'LAN', ip: { ip: '192.168.1.1', mask: MASK } };
  r1.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, description: 'Vers FAI', ip: { ip: '203.0.113.2', mask: '255.255.255.248' } };
  r1.running.routes = [{ network: '0.0.0.0', mask: '0.0.0.0', nextHop: '203.0.113.1' }];
  fai.running.hostname = 'FAI';
  fai.running.interfaces['GigabitEthernet0/0'] = { shutdown: false, description: 'Internet', ip: { ip: '198.51.100.1', mask: MASK } };
  fai.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, description: 'Client R1', ip: { ip: '203.0.113.1', mask: '255.255.255.248' } };
  for (const d of [r1, fai, sw]) saveConfig(d);
  return net;
}

export const natLab: Lab = {
  id: 'nat',
  title: 'NAT et PAT',
  step: 4,
  summary: 'Faire sortir un LAN privé sur Internet (PAT), et publier un poste en NAT statique.',
  consigne: [
    'Le LAN 192.168.1.0/24 est relié à Internet par R1. Le FAI ne connaît que les adresses publiques 203.0.113.0/29 : il n\'a aucune route vers les adresses privées, et vous ne devez pas en ajouter.',
    'Pingez WEB (198.51.100.10) depuis PC1 : l\'aller passe, pas le retour. Lisez le diagnostic.',
    'Sur R1 : G0/0 est inside, G0/1 outside. Faites sortir tout le LAN avec l\'adresse de G0/1 (PAT, overload).',
    'PC2 doit être joignable depuis Internet par l\'adresse publique 203.0.113.5 (NAT statique).',
    'Vérifiez avec ping, show ip nat translations, puis enregistrez R1.',
  ],
  adressage: [
    { device: 'R1', iface: 'Gi0/0 (inside)', ip: '192.168.1.1', mask: MASK },
    { device: 'R1', iface: 'Gi0/1 (outside)', ip: '203.0.113.2', mask: '255.255.255.248' },
    { device: 'FAI', iface: 'Gi0/1', ip: '203.0.113.1', mask: '255.255.255.248' },
    { device: 'FAI', iface: 'Gi0/0', ip: '198.51.100.1', mask: MASK },
    { device: 'PC1', iface: 'LAN', ip: '192.168.1.11', mask: MASK, gateway: '192.168.1.1' },
    { device: 'PC2', iface: 'LAN (publié en 203.0.113.5)', ip: '192.168.1.12', mask: MASK, gateway: '192.168.1.1' },
    { device: 'WEB', iface: 'Internet', ip: '198.51.100.10', mask: MASK, gateway: '198.51.100.1' },
  ],
  indices: [
    'interface g0/0 puis ip nat inside ; interface g0/1 puis ip nat outside.',
    'Une ACL standard désigne les adresses à traduire : access-list 1 permit 192.168.1.0 0.0.0.255.',
    'PAT : ip nat inside source list 1 interface g0/1 overload.',
    'NAT statique : ip nat inside source static 192.168.1.12 203.0.113.5.',
    'show ip nat translations : Inside local = adresse privée, Inside global = adresse publique.',
  ],
  setup: () => ({ net: natBase(), state: {} }),
  checks: () => [
    customCheck('Le FAI n\'a aucune route vers les réseaux privés', (net) => {
      const fai = dev(net, 'FAI');
      if (!fai || fai.kind === 'laptop') return missing('FAI');
      const priv = routingTable(analyze(net), fai).find((r) => r.type !== 'C' && sameSubnet(r.network, '192.168.0.0', '255.255.0.0'));
      return priv ? { ok: false, detail: `Le FAI a une route vers ${priv.network} : supprimez-la, c'est la NAT de R1 qui doit faire le travail.` } : { ok: true };
    }),
    pingCheck('PC1 joint WEB sur Internet', 'PC1', '198.51.100.10'),
    pingCheck('PC2 joint WEB sur Internet', 'PC2', '198.51.100.10'),
    pingCheck('WEB joint PC2 par son adresse publique 203.0.113.5', 'WEB', '203.0.113.5'),
    customCheck('PC1 sort avec l\'adresse publique de R1 (PAT)', (net) => {
      const sim = cloneNet(net);
      const pc1 = dev(sim, 'PC1');
      const r1 = dev(sim, 'R1');
      if (!pc1 || !r1 || r1.kind !== 'router') return missing('R1');
      for (let i = 0; i < 4; i++) echo(sim, pc1.id, '198.51.100.10');
      const e = r1.state?.nat?.find((x) => x.insideLocal === '192.168.1.11');
      if (!e) return { ok: false, detail: 'Aucune traduction pour 192.168.1.11 : vérifiez ip nat inside / outside et la règle « list … overload ».' };
      return e.insideGlobal === '203.0.113.2' ? { ok: true } : { ok: false, detail: `PC1 sort avec ${e.insideGlobal} : attendu l'adresse de G0/1 (203.0.113.2), avec overload.` };
    }),
    savedCheck(['R1']),
  ],
  correction: () => [
    {
      title: 'R1',
      lines: [
        'enable', 'configure terminal', 'interface GigabitEthernet0/0', ' ip nat inside', ' exit', 'interface GigabitEthernet0/1', ' ip nat outside', ' exit',
        'access-list 1 permit 192.168.1.0 0.0.0.255', 'ip nat inside source list 1 interface GigabitEthernet0/1 overload',
        'ip nat inside source static 192.168.1.12 203.0.113.5', 'end', 'copy running-config startup-config',
      ],
    },
    { title: 'Vérification', lines: ['PC1 : ping 198.51.100.10', 'WEB : ping 203.0.113.5', 'R1 : show ip nat translations'] },
  ],
};

