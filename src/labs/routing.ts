// Étape 3 : labs « Agences A/B » (routes statiques), « OSPF » et « Dépannage routage ».
// Réseau de référence : agence A (VLAN 10 et 20 derrière R1), agence B (VLAN 30 derrière R2),
// lien A-B en 10.0.0.0/30.

import {
  addLink, analyze, computeOspf, createDevice, emptyNetwork, routingTable, saveConfig,
  type IosDevice, type LaptopDevice, type Network, type SwitchDevice, hasConfig } from '../engine';
import { customCheck, dev, pingCheck, savedCheck } from './checks';
import type { AddressRow, Lab, LabState } from './types';

const MASK = '255.255.255.0';
const LINK_MASK = '255.255.255.252';

const cable = (net: Network, a: string, pa: string, b: string, pb: string) => {
  const r = addLink(net, { device: a, port: pa }, { device: b, port: pb });
  if (typeof r === 'string') throw new Error(r);
};

function laptop(net: Network, id: string, x: number, y: number, ip: string, gw: string) {
  const pc = createDevice(net, 'laptop', x, y, { id, label: id }) as LaptopDevice;
  pc.ipConfig = { mode: 'static', ip, mask: MASK, gateway: gw };
}

/**
 * Agences A et B configurées en local (VLAN, inter-VLAN, passerelles), enregistrées.
 * Le câble R1 G0/1 ↔ R2 G0/1 est posé, mais ses adresses ne sont pas configurées.
 */
export function agencesBase(): Network {
  const net = emptyNetwork();
  const r1 = createDevice(net, 'router', 105, 60, { id: 'R1', label: 'R1' }) as IosDevice;
  const r2 = createDevice(net, 'router', 285, 60, { id: 'R2', label: 'R2' }) as IosDevice;
  const sw1 = createDevice(net, 'switch', 105, 190, { id: 'SW1', label: 'SW1' }) as SwitchDevice;
  const sw2 = createDevice(net, 'switch', 285, 190, { id: 'SW2', label: 'SW2' }) as SwitchDevice;
  laptop(net, 'PC1', 50, 330, '192.168.10.11', '192.168.10.1');
  laptop(net, 'PC2', 160, 330, '192.168.20.11', '192.168.20.1');
  laptop(net, 'PC3', 285, 330, '192.168.30.11', '192.168.30.1');
  cable(net, 'R1', 'GigabitEthernet0/1', 'R2', 'GigabitEthernet0/1');
  cable(net, 'SW1', 'GigabitEthernet0/1', 'R1', 'GigabitEthernet0/0');
  cable(net, 'SW2', 'GigabitEthernet0/1', 'R2', 'GigabitEthernet0/0');
  cable(net, 'PC1', 'Ethernet', 'SW1', 'FastEthernet0/1');
  cable(net, 'PC2', 'Ethernet', 'SW1', 'FastEthernet0/2');
  cable(net, 'PC3', 'Ethernet', 'SW2', 'FastEthernet0/1');
  // Agence A : VLAN 10 et 20, router-on-a-stick.
  sw1.running.hostname = 'SW1';
  sw1.vlans = { 10: { name: 'ADMIN' }, 20: { name: 'COMPTA' } };
  sw1.running.interfaces['FastEthernet0/1'] = { shutdown: false, mode: 'access', accessVlan: 10 };
  sw1.running.interfaces['FastEthernet0/2'] = { shutdown: false, mode: 'access', accessVlan: 20 };
  sw1.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, mode: 'trunk' };
  r1.running.hostname = 'R1';
  r1.running.interfaces['GigabitEthernet0/0'] = { shutdown: false };
  r1.running.interfaces['GigabitEthernet0/0.10'] = { shutdown: false, encap: { vlan: 10 }, ip: { ip: '192.168.10.1', mask: MASK } };
  r1.running.interfaces['GigabitEthernet0/0.20'] = { shutdown: false, encap: { vlan: 20 }, ip: { ip: '192.168.20.1', mask: MASK } };
  // Agence B : VLAN 30.
  sw2.running.hostname = 'SW2';
  sw2.vlans = { 30: { name: 'AGENCE-B' } };
  sw2.running.interfaces['FastEthernet0/1'] = { shutdown: false, mode: 'access', accessVlan: 30 };
  sw2.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, mode: 'access', accessVlan: 30 };
  r2.running.hostname = 'R2';
  r2.running.interfaces['GigabitEthernet0/0'] = { shutdown: false, description: 'Agence B VLAN 30', ip: { ip: '192.168.30.1', mask: MASK } };
  for (const d of [r1, r2, sw1, sw2]) saveConfig(d);
  return net;
}

/** Agences reliées par routes statiques (base du dépannage). */
export function solvedAgencesStatic(): Network {
  const net = agencesBase();
  const r1 = net.devices.R1 as IosDevice;
  const r2 = net.devices.R2 as IosDevice;
  r1.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, description: 'Lien agence B', ip: { ip: '10.0.0.1', mask: LINK_MASK } };
  r2.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, description: 'Lien agence A', ip: { ip: '10.0.0.2', mask: LINK_MASK } };
  r1.running.routes = [{ network: '192.168.30.0', mask: MASK, nextHop: '10.0.0.2' }];
  r2.running.routes = [{ network: '0.0.0.0', mask: '0.0.0.0', nextHop: '10.0.0.1' }];
  saveConfig(r1);
  saveConfig(r2);
  return net;
}

const ADRESSAGE: AddressRow[] = [
  { device: 'R1', iface: 'Gi0/0.10', ip: '192.168.10.1', mask: MASK, vlan: '10' },
  { device: 'R1', iface: 'Gi0/0.20', ip: '192.168.20.1', mask: MASK, vlan: '20' },
  { device: 'R1', iface: 'Gi0/1 → R2', ip: '10.0.0.1', mask: LINK_MASK },
  { device: 'R2', iface: 'Gi0/1 → R1', ip: '10.0.0.2', mask: LINK_MASK },
  { device: 'R2', iface: 'Gi0/0', ip: '192.168.30.1', mask: MASK, vlan: '30' },
  { device: 'PC1', iface: 'Agence A', ip: '192.168.10.11', mask: MASK, gateway: '192.168.10.1', vlan: '10' },
  { device: 'PC2', iface: 'Agence A', ip: '192.168.20.11', mask: MASK, gateway: '192.168.20.1', vlan: '20' },
  { device: 'PC3', iface: 'Agence B', ip: '192.168.30.11', mask: MASK, gateway: '192.168.30.1', vlan: '30' },
];

const PINGS = () => [
  pingCheck('PC1 (VLAN 10) joint PC2 (VLAN 20)', 'PC1', '192.168.20.11'),
  pingCheck('PC1 (agence A) joint PC3 (agence B)', 'PC1', '192.168.30.11'),
  pingCheck('PC2 (agence A) joint PC3 (agence B)', 'PC2', '192.168.30.11'),
  pingCheck('PC3 (agence B) joint PC1 (agence A)', 'PC3', '192.168.10.11'),
];

const LINK_CMDS = (r: 'R1' | 'R2') => [
  'enable', 'configure terminal', 'interface GigabitEthernet0/1', ` description Lien agence ${r === 'R1' ? 'B' : 'A'}`,
  ` ip address ${r === 'R1' ? '10.0.0.1' : '10.0.0.2'} 255.255.255.252`, ' no shutdown', ' exit',
];

export const agencesLab: Lab = {
  id: 'agences',
  title: 'Agences A/B',
  step: 3,
  summary: 'Relier deux agences par des routes statiques, et comprendre la route retour.',
  consigne: [
    'Chaque agence fonctionne déjà en local (VLAN 10 et 20 dans l\'agence A, VLAN 30 dans l\'agence B).',
    'Configurez le lien R1 G0/1 ↔ R2 G0/1 selon le plan d\'adressage (10.0.0.0/30).',
    'Sur R1, ajoutez une route statique vers le réseau de l\'agence B.',
    'Pingez PC3 depuis PC1 : ça échoue. Lisez le diagnostic, il explique ce qui manque.',
    'Sur R2, ajoutez la route retour (statique ou route par défaut).',
    'Vérifiez avec show ip route, ping et tracert, puis enregistrez R1 et R2.',
  ],
  adressage: ADRESSAGE,
  indices: [
    'Un /30 se note 255.255.255.252 : deux adresses utilisables, une par routeur.',
    'Route statique : ip route <réseau> <masque> <passerelle>, ici ip route 192.168.30.0 255.255.255.0 10.0.0.2 sur R1.',
    'Un ping doit faire l\'aller ET le retour : R2 doit savoir joindre 192.168.10.0 et 192.168.20.0.',
    'Côté R2, une seule route par défaut suffit : ip route 0.0.0.0 0.0.0.0 10.0.0.1.',
    'show ip route : S = statique, C = connecté, L = adresse locale du routeur, S* = route par défaut.',
  ],
  setup: () => ({ net: agencesBase(), state: {} }),
  checks: () => [...PINGS(), savedCheck(['R1', 'R2'])],
  correction: () => [
    { title: 'R1', lines: [...LINK_CMDS('R1'), 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'end', 'copy running-config startup-config'] },
    { title: 'R2', lines: [...LINK_CMDS('R2'), 'ip route 0.0.0.0 0.0.0.0 10.0.0.1', 'end', 'copy running-config startup-config'] },
    { title: 'Vérification', lines: ['R1 : show ip route', 'PC1 : ping 192.168.30.11', 'PC1 : tracert 192.168.30.11 (192.168.10.1 puis 10.0.0.2 puis PC3)'] },
    { title: 'Autre solution acceptée', lines: ['Sur R2, deux routes au lieu de la route par défaut :', 'ip route 192.168.10.0 255.255.255.0 10.0.0.1', 'ip route 192.168.20.0 255.255.255.0 10.0.0.1'] },
  ],
};

const neighborsCheck = customCheck('R1 et R2 sont voisins OSPF (état FULL)', (net) => {
  const r1 = dev(net, 'R1');
  const r2 = dev(net, 'R2');
  if (!r1 || !r2) return { ok: false, detail: 'R1 ou R2 introuvable.' };
  const st = computeOspf(analyze(net));
  const ok = (st.neighbors.get(r1.id) ?? []).some((n) => n.device === r2.id && n.state === 'FULL');
  if (ok) return { ok: true };
  const issue = st.issues.find((i) => [r1.label, r2.label].includes(i.device));
  return { ok: false, detail: issue ? `${issue.reason} ${issue.hint}` : 'Pas de voisinage : vérifiez router ospf et les commandes network des deux côtés (show ip ospf neighbor).' };
});

const learnedCheck = customCheck('R1 apprend le réseau de l\'agence B par OSPF', (net) => {
  const r1 = dev(net, 'R1');
  if (!r1 || !hasConfig(r1)) return { ok: false, detail: 'R1 introuvable.' };
  const rt = routingTable(analyze(net), r1).find((r) => r.network === '192.168.30.0');
  if (rt?.type === 'O') return { ok: true };
  if (rt?.type === 'S') return { ok: false, detail: 'La route vers 192.168.30.0 est statique : dans ce lab, retirez-la (no ip route ...) et laissez OSPF faire.' };
  return { ok: false, detail: 'Pas de route O vers 192.168.30.0/24 dans show ip route : R2 doit annoncer ce réseau (network 192.168.30.0 0.0.0.255 area 0).' };
});

export const ospfLab: Lab = {
  id: 'ospf',
  title: 'OSPF',
  step: 3,
  summary: 'Relier les deux agences avec OSPF (aire 0) au lieu de routes statiques.',
  consigne: [
    'Même réseau que le lab Agences A/B, sans aucune route statique.',
    'Configurez le lien R1 G0/1 ↔ R2 G0/1 (10.0.0.0/30).',
    'Activez OSPF (processus 1, aire 0) sur R1 et R2, et annoncez tous les réseaux de chaque routeur.',
    'Vérifiez : show ip ospf neighbor (FULL), show ip route (routes O), ping de PC1 vers PC3.',
    'Enregistrez R1 et R2.',
  ],
  adressage: ADRESSAGE,
  indices: [
    'router ospf 1 fait passer en mode (config-router)#.',
    'network <réseau> <masque inverse> area 0. Masque inverse d\'un /24 : 0.0.0.255 ; d\'un /30 : 0.0.0.3.',
    'Sur R1 : network 10.0.0.0 0.0.0.3 area 0, network 192.168.10.0 0.0.0.255 area 0, network 192.168.20.0 0.0.0.255 area 0.',
    'Le voisin apparaît avec le message %OSPF-5-ADJCHG ... to FULL.',
    'Dans show ip route, [110/2] = distance administrative OSPF 110, coût 2.',
  ],
  setup: () => ({ net: agencesBase(), state: {} }),
  checks: () => [...PINGS(), neighborsCheck, learnedCheck, savedCheck(['R1', 'R2'])],
  correction: () => [
    { title: 'R1', lines: [...LINK_CMDS('R1'), 'router ospf 1', ' network 10.0.0.0 0.0.0.3 area 0', ' network 192.168.10.0 0.0.0.255 area 0', ' network 192.168.20.0 0.0.0.255 area 0', ' end', 'copy running-config startup-config'] },
    { title: 'R2', lines: [...LINK_CMDS('R2'), 'router ospf 1', ' network 10.0.0.0 0.0.0.3 area 0', ' network 192.168.30.0 0.0.0.255 area 0', ' end', 'copy running-config startup-config'] },
    { title: 'Vérification', lines: ['show ip ospf neighbor', 'show ip route ospf', 'PC1 : ping 192.168.30.11'] },
  ],
};

// --- Dépannage routage --------------------------------------------------------

interface Fault {
  id: string;
  apply: (net: Network) => void;
  fix: string[];
}

const ios = (net: Network, id: string) => net.devices[id] as IosDevice;

const ROUTING_FAULTS: Fault[] = [
  {
    id: 'route-retour',
    apply: (net) => { delete ios(net, 'R2').running.routes; },
    fix: ['R2 n\'avait plus de route retour vers l\'agence A : l\'aller passait, pas le retour.', 'Correction sur R2 : ip route 0.0.0.0 0.0.0.0 10.0.0.1, puis copy running-config startup-config.'],
  },
  {
    id: 'passerelle-route',
    apply: (net) => { ios(net, 'R1').running.routes = [{ network: '192.168.30.0', mask: MASK, nextHop: '10.0.0.6' }]; },
    fix: ['La route de R1 vers l\'agence B passait par 10.0.0.6, injoignable : elle n\'était pas installée.', 'Correction sur R1 : no ip route 192.168.30.0 255.255.255.0 10.0.0.6, puis ip route 192.168.30.0 255.255.255.0 10.0.0.2.'],
  },
  {
    id: 'reseau-route',
    apply: (net) => { ios(net, 'R1').running.routes = [{ network: '192.168.31.0', mask: MASK, nextHop: '10.0.0.2' }]; },
    fix: ['La route de R1 visait 192.168.31.0 au lieu de 192.168.30.0.', 'Correction sur R1 : no ip route 192.168.31.0 255.255.255.0 10.0.0.2, puis ip route 192.168.30.0 255.255.255.0 10.0.0.2.'],
  },
  {
    id: 'ip-lien',
    apply: (net) => { ios(net, 'R2').running.interfaces['GigabitEthernet0/1']!.ip = { ip: '10.0.0.5', mask: LINK_MASK }; },
    fix: ['R2 G0/1 était en 10.0.0.5/30, hors du réseau du lien (10.0.0.0/30).', 'Correction sur R2 : interface g0/1, ip address 10.0.0.2 255.255.255.252.'],
  },
  {
    id: 'lien-eteint',
    apply: (net) => { ios(net, 'R2').running.interfaces['GigabitEthernet0/1']!.shutdown = true; },
    fix: ['L\'interface G0/1 de R2 (lien vers R1) était éteinte.', 'Correction sur R2 : interface g0/1, no shutdown.'],
  },
  {
    id: 'passerelle-pc',
    apply: (net) => { (net.devices.PC3 as LaptopDevice).ipConfig.gateway = '192.168.30.254'; },
    fix: ['PC3 avait une mauvaise passerelle (192.168.30.254).', 'Correction : passerelle 192.168.30.1 dans « Carte réseau ».'],
  },
  {
    id: 'vlan',
    apply: (net) => { ios(net, 'SW1').running.interfaces['FastEthernet0/2']!.accessVlan = 10; },
    fix: ['Le port Fa0/2 de SW1 (PC2) était dans le VLAN 10 au lieu du VLAN 20.', 'Correction sur SW1 : interface fa0/2, switchport access vlan 20.'],
  },
  {
    id: 'trunk',
    apply: (net) => { ios(net, 'SW1').running.interfaces['GigabitEthernet0/1']!.mode = 'access'; },
    fix: ['Le port Gi0/1 de SW1 (vers R1) était en accès : les sous-interfaces de R1 ne recevaient rien.', 'Correction sur SW1 : interface g0/1, switchport mode trunk.'],
  },
];

export const troubleshootRoutingLab: Lab = {
  id: 'depannage-routage',
  title: 'Dépannage routage',
  step: 3,
  summary: 'Les agences A et B communiquaient. Deux pannes (route, lien, passerelle, VLAN ou trunk) ont été glissées.',
  consigne: [
    'Ce réseau fonctionnait : routes statiques entre les agences (route vers l\'agence B sur R1, route par défaut sur R2).',
    'Deux pannes ont été introduites au hasard : route absente ou fausse, lien, passerelle, VLAN ou trunk.',
    'Objectif : tous les laptops se joignent, dans les deux sens.',
    'Enregistrez les équipements que vous modifiez. Recommencer le lab tire de nouvelles pannes.',
  ],
  adressage: ADRESSAGE,
  indices: [
    'Lisez le diagnostic du ping : « Blocage à l\'aller » ou « au retour » indique déjà où chercher.',
    'show ip route sur R1 et R2 : une route statique dont la passerelle est injoignable n\'apparaît pas.',
    'show ip interface brief : le lien est-il up/up, avec la bonne adresse ?',
    'tracert depuis un laptop montre jusqu\'où les paquets vont.',
    'Côté agence A, pensez aux VLAN : show vlan brief et show interfaces trunk sur SW1.',
  ],
  setup: (rng = Math.random) => {
    const net = solvedAgencesStatic();
    const pool = [...ROUTING_FAULTS];
    const chosen: Fault[] = [];
    while (chosen.length < 2) chosen.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]!);
    for (const f of chosen) f.apply(net);
    for (const id of ['R1', 'R2', 'SW1', 'SW2']) saveConfig(ios(net, id));
    return { net, state: { faults: chosen.map((f) => f.id) } };
  },
  checks: () => [
    ...PINGS(),
    pingCheck('PC3 (agence B) joint PC2 (agence A)', 'PC3', '192.168.20.11'),
    savedCheck(['R1', 'R2', 'SW1', 'SW2']),
  ],
  correction: (state: LabState) =>
    (state.faults ?? []).map((id, i) => {
      const f = ROUTING_FAULTS.find((x) => x.id === id);
      return { title: `Panne ${i + 1}`, lines: f?.fix ?? [id] };
    }),
};

export const ROUTING_FAULT_IDS = ROUTING_FAULTS.map((f) => f.id);
