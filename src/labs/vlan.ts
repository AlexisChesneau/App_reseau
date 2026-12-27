// Étape 2 : labs « VLAN », « Inter-VLAN » et « Dépannage VLAN ».

import {
  addLink, createDevice, emptyNetwork, saveConfig,
  type IfConfig, type IosDevice, type LaptopDevice, type Network, type SwitchDevice,
} from '../engine';
import { isolationCheck, pingCheck, savedCheck, trunkCheck } from './checks';
import type { AddressRow, Lab, LabState } from './types';

const MASK = '255.255.255.0';
const GROUPS = [['PC1', 'PC3'], ['PC2', 'PC4']];

function laptop(net: Network, id: string, x: number, y: number, ip: string, gw: string): LaptopDevice {
  const pc = createDevice(net, 'laptop', x, y, { id, label: id }) as LaptopDevice;
  pc.ipConfig = { mode: 'static', ip, mask: MASK, gateway: gw };
  return pc;
}

const cable = (net: Network, a: string, pa: string, b: string, pb: string) => {
  const r = addLink(net, { device: a, port: pa }, { device: b, port: pb });
  if (typeof r === 'string') throw new Error(r);
};

// --- Lab VLAN : deux switchs reliés par un trunk ------------------------------

function vlanNetwork(): Network {
  const net = emptyNetwork();
  createDevice(net, 'switch', 105, 190, { id: 'SW1', label: 'SW1' });
  createDevice(net, 'switch', 285, 190, { id: 'SW2', label: 'SW2' });
  laptop(net, 'PC1', 50, 340, '192.168.10.11', '192.168.10.1');
  laptop(net, 'PC2', 150, 340, '192.168.20.11', '192.168.20.1');
  laptop(net, 'PC3', 240, 340, '192.168.10.12', '192.168.10.1');
  laptop(net, 'PC4', 340, 340, '192.168.20.12', '192.168.20.1');
  cable(net, 'PC1', 'Ethernet', 'SW1', 'FastEthernet0/1');
  cable(net, 'PC2', 'Ethernet', 'SW1', 'FastEthernet0/2');
  cable(net, 'PC3', 'Ethernet', 'SW2', 'FastEthernet0/1');
  cable(net, 'PC4', 'Ethernet', 'SW2', 'FastEthernet0/2');
  cable(net, 'SW1', 'GigabitEthernet0/1', 'SW2', 'GigabitEthernet0/1');
  return net;
}

const PCS_ADDR: AddressRow[] = [
  { device: 'PC1', iface: 'Ethernet', ip: '192.168.10.11', mask: MASK, gateway: '192.168.10.1', vlan: '10' },
  { device: 'PC2', iface: 'Ethernet', ip: '192.168.20.11', mask: MASK, gateway: '192.168.20.1', vlan: '20' },
  { device: 'PC3', iface: 'Ethernet', ip: '192.168.10.12', mask: MASK, gateway: '192.168.10.1', vlan: '10' },
  { device: 'PC4', iface: 'Ethernet', ip: '192.168.20.12', mask: MASK, gateway: '192.168.20.1', vlan: '20' },
];

const SWITCH_VLAN_CMDS = [
  'enable',
  'configure terminal',
  'vlan 10',
  ' name ADMIN',
  'vlan 20',
  ' name COMPTA',
  'vlan 99',
  ' name NATIF',
  ' exit',
  'interface FastEthernet0/1',
  ' switchport mode access',
  ' switchport access vlan 10',
  'interface FastEthernet0/2',
  ' switchport mode access',
  ' switchport access vlan 20',
];

export const vlanLab: Lab = {
  id: 'vlan',
  title: 'VLAN',
  step: 2,
  summary: 'Séparer deux services sur deux switchs, avec un trunk 802.1Q entre eux.',
  consigne: [
    'Les câbles et les adresses des laptops sont déjà en place.',
    'Sur SW1 et SW2, créez les VLAN 10, 20 et 99 (noms au choix, par exemple ADMIN, COMPTA et NATIF).',
    'Mettez chaque port de laptop en mode accès, dans le VLAN indiqué par le plan d\'adressage.',
    'Configurez le lien SW1 ↔ SW2 en trunk 802.1Q, avec le VLAN natif 99 des deux côtés.',
    'Vérifiez : show vlan brief, show interfaces trunk, puis ping de PC1 vers PC3 et de PC2 vers PC4.',
    'Enregistrez les configurations de SW1 et SW2.',
  ],
  adressage: [
    ...PCS_ADDR,
    { device: 'SW1 / SW2', iface: 'Fa0/1', ip: 'accès', mask: '—', vlan: '10' },
    { device: 'SW1 / SW2', iface: 'Fa0/2', ip: 'accès', mask: '—', vlan: '20' },
    { device: 'SW1 / SW2', iface: 'Gi0/1 (trunk)', ip: 'trunk 802.1Q', mask: '—', vlan: 'natif 99' },
  ],
  indices: [
    'Un VLAN se crée en mode (config) : vlan 10, puis name ADMIN.',
    'Port d\'un laptop : interface fa0/1, switchport mode access, switchport access vlan 10.',
    'Lien entre switchs : interface g0/1, switchport mode trunk, puis switchport trunk native vlan 99. Des deux côtés !',
    'Le VLAN natif doit être le même aux deux bouts du trunk. Sinon, touchez le câble sur le schéma pour lire l\'avertissement.',
    'show vlan brief n\'affiche pas les ports en trunk : c\'est normal. Utilisez show interfaces trunk.',
    'PC1 et PC2 sont dans des réseaux IP différents et dans des VLAN différents : sans routeur, ils ne se joignent pas (c\'est le but).',
  ],
  setup: () => ({ net: vlanNetwork(), state: {} }),
  checks: () => [
    pingCheck('PC1 joint PC3 (VLAN 10, à travers le trunk)', 'PC1', '192.168.10.12'),
    pingCheck('PC2 joint PC4 (VLAN 20, à travers le trunk)', 'PC2', '192.168.20.12'),
    isolationCheck('Les VLAN 10 et 20 sont séparés (domaines de diffusion distincts)', GROUPS),
    trunkCheck('SW1', 'SW2', [10, 20], 99),
    savedCheck(['SW1', 'SW2']),
  ],
  correction: () => [
    { title: 'SW1 et SW2 (mêmes commandes)', lines: [...SWITCH_VLAN_CMDS, 'interface GigabitEthernet0/1', ' switchport mode trunk', ' switchport trunk native vlan 99', ' end', 'copy running-config startup-config'] },
    { title: 'Vérification', lines: ['show vlan brief', 'show interfaces trunk', 'PC1 : ping 192.168.10.12', 'PC2 : ping 192.168.20.12', 'SW1 : show mac address-table'] },
    { title: 'À savoir', lines: ['Les VLAN sont stockés dans vlan.dat : ils restent après un redémarrage, même sans copy run start.', 'L\'affectation des ports, elle, est dans la running-config : à enregistrer.'] },
  ],
};

// --- Lab Inter-VLAN : router-on-a-stick ---------------------------------------

function interVlanNetwork(): Network {
  const net = emptyNetwork();
  createDevice(net, 'router', 195, 70, { id: 'R1', label: 'R1' });
  createDevice(net, 'switch', 195, 210, { id: 'SW1', label: 'SW1' });
  laptop(net, 'PC1', 95, 360, '192.168.10.11', '192.168.10.1');
  laptop(net, 'PC2', 295, 360, '192.168.20.11', '192.168.20.1');
  cable(net, 'PC1', 'Ethernet', 'SW1', 'FastEthernet0/1');
  cable(net, 'PC2', 'Ethernet', 'SW1', 'FastEthernet0/2');
  cable(net, 'SW1', 'GigabitEthernet0/1', 'R1', 'GigabitEthernet0/0');
  return net;
}

export const interVlanLab: Lab = {
  id: 'inter-vlan',
  title: 'Inter-VLAN',
  step: 2,
  summary: 'Faire communiquer deux VLAN avec un seul câble vers le routeur (router-on-a-stick).',
  consigne: [
    'Les câbles et les adresses des laptops sont déjà en place.',
    'Sur SW1, créez les VLAN 10 et 20, et mettez PC1 dans le VLAN 10 et PC2 dans le VLAN 20.',
    'Le port de SW1 relié à R1 doit transporter les deux VLAN : configurez-le en trunk.',
    'Sur R1, activez G0/0, puis créez une sous-interface par VLAN (encapsulation dot1Q) avec l\'adresse de passerelle du plan.',
    'Vérifiez : chaque laptop joint sa passerelle, puis PC1 joint PC2.',
    'Enregistrez les configurations de R1 et SW1.',
  ],
  adressage: [
    { device: 'R1', iface: 'Gi0/0.10', ip: '192.168.10.1', mask: MASK, vlan: '10' },
    { device: 'R1', iface: 'Gi0/0.20', ip: '192.168.20.1', mask: MASK, vlan: '20' },
    { device: 'SW1', iface: 'Gi0/1 → R1', ip: 'trunk 802.1Q', mask: '—', vlan: '10, 20' },
    PCS_ADDR[0]!,
    PCS_ADDR[1]!,
  ],
  indices: [
    'Côté switch, c\'est comme au lab VLAN : vlan 10, vlan 20, puis switchport access vlan sur les ports des laptops.',
    'Le port vers le routeur : interface g0/1, puis switchport mode trunk.',
    'Côté routeur, l\'interface physique n\'a pas d\'adresse : interface g0/0, puis no shutdown.',
    'Sous-interface : interface g0/0.10, encapsulation dot1Q 10, ip address 192.168.10.1 255.255.255.0.',
    'L\'encapsulation doit être tapée avant l\'adresse IP, sinon IOS refuse l\'adresse.',
    'show ip interface brief sur R1 montre les sous-interfaces et leur état.',
  ],
  setup: () => ({ net: interVlanNetwork(), state: {} }),
  checks: () => [
    pingCheck('PC1 joint sa passerelle (192.168.10.1)', 'PC1', '192.168.10.1'),
    pingCheck('PC2 joint sa passerelle (192.168.20.1)', 'PC2', '192.168.20.1'),
    pingCheck('PC1 joint PC2 (routage inter-VLAN)', 'PC1', '192.168.20.11'),
    pingCheck('PC2 joint PC1 (routage inter-VLAN)', 'PC2', '192.168.10.11'),
    isolationCheck('PC1 et PC2 sont dans des VLAN séparés', [['PC1'], ['PC2']]),
    savedCheck(['R1', 'SW1']),
  ],
  correction: () => [
    {
      title: 'SW1',
      lines: ['enable', 'configure terminal', 'vlan 10', 'vlan 20', ' exit', 'interface FastEthernet0/1', ' switchport mode access', ' switchport access vlan 10',
        'interface FastEthernet0/2', ' switchport mode access', ' switchport access vlan 20', 'interface GigabitEthernet0/1', ' switchport mode trunk', ' end', 'copy running-config startup-config'],
    },
    {
      title: 'R1',
      lines: ['enable', 'configure terminal', 'interface GigabitEthernet0/0', ' no shutdown', 'interface GigabitEthernet0/0.10', ' encapsulation dot1Q 10', ' ip address 192.168.10.1 255.255.255.0',
        'interface GigabitEthernet0/0.20', ' encapsulation dot1Q 20', ' ip address 192.168.20.1 255.255.255.0', ' end', 'copy running-config startup-config'],
    },
    { title: 'Vérification', lines: ['PC1 : ping 192.168.20.11', 'PC1 : tracert 192.168.20.11 (passe par 192.168.10.1)', 'R1 : show ip interface brief', 'SW1 : show interfaces trunk'] },
    { title: 'Autre solution acceptée', lines: ['Deux câbles du routeur (G0/0 et G0/1) vers deux ports en accès du switch, un par VLAN, avec une adresse sur chaque interface physique.'] },
  ],
};

// --- Dépannage VLAN : agence A complète, deux pannes ---------------------------

/** Agence A configurée : VLAN 10 / 20, trunks en VLAN natif 99, router-on-a-stick. */
export function solvedAgence(): Network {
  const net = emptyNetwork();
  const r1 = createDevice(net, 'router', 195, 50, { id: 'R1', label: 'R1' }) as IosDevice;
  const sw1 = createDevice(net, 'switch', 105, 180, { id: 'SW1', label: 'SW1' }) as SwitchDevice;
  const sw2 = createDevice(net, 'switch', 285, 180, { id: 'SW2', label: 'SW2' }) as SwitchDevice;
  laptop(net, 'PC1', 50, 330, '192.168.10.11', '192.168.10.1');
  laptop(net, 'PC2', 150, 330, '192.168.20.11', '192.168.20.1');
  laptop(net, 'PC3', 240, 330, '192.168.10.12', '192.168.10.1');
  laptop(net, 'PC4', 340, 330, '192.168.20.12', '192.168.20.1');
  cable(net, 'SW1', 'GigabitEthernet0/1', 'R1', 'GigabitEthernet0/0');
  cable(net, 'SW1', 'GigabitEthernet0/2', 'SW2', 'GigabitEthernet0/1');
  cable(net, 'PC1', 'Ethernet', 'SW1', 'FastEthernet0/1');
  cable(net, 'PC2', 'Ethernet', 'SW1', 'FastEthernet0/2');
  cable(net, 'PC3', 'Ethernet', 'SW2', 'FastEthernet0/1');
  cable(net, 'PC4', 'Ethernet', 'SW2', 'FastEthernet0/2');
  const trunk: IfConfig = { shutdown: false, mode: 'trunk', nativeVlan: 99 };
  for (const [sw, name, trunks] of [[sw1, 'SW1', ['GigabitEthernet0/1', 'GigabitEthernet0/2']], [sw2, 'SW2', ['GigabitEthernet0/1']]] as const) {
    sw.running.hostname = name;
    sw.vlans = { 10: { name: 'ADMIN' }, 20: { name: 'COMPTA' }, 99: { name: 'NATIF' } };
    sw.running.interfaces['FastEthernet0/1'] = { shutdown: false, mode: 'access', accessVlan: 10 };
    sw.running.interfaces['FastEthernet0/2'] = { shutdown: false, mode: 'access', accessVlan: 20 };
    for (const p of trunks) sw.running.interfaces[p] = { ...trunk };
  }
  r1.running.hostname = 'R1';
  r1.running.interfaces['GigabitEthernet0/0'] = { shutdown: false };
  r1.running.interfaces['GigabitEthernet0/0.10'] = { shutdown: false, encap: { vlan: 10 }, ip: { ip: '192.168.10.1', mask: MASK } };
  r1.running.interfaces['GigabitEthernet0/0.20'] = { shutdown: false, encap: { vlan: 20 }, ip: { ip: '192.168.20.1', mask: MASK } };
  r1.running.interfaces['GigabitEthernet0/0.99'] = { shutdown: false, encap: { vlan: 99, native: true } };
  for (const d of [r1, sw1, sw2]) saveConfig(d);
  return net;
}

interface Fault {
  id: string;
  apply: (net: Network) => void;
  fix: string[];
}

const ios = (net: Network, id: string) => net.devices[id] as IosDevice;
const ifc = (net: Network, id: string, iface: string) => ios(net, id).running.interfaces[iface]!;

const VLAN_FAULTS: Fault[] = [
  {
    id: 'vlan-port',
    apply: (net) => { ifc(net, 'SW2', 'FastEthernet0/1').accessVlan = 20; },
    fix: ['Le port Fa0/1 de SW2 (PC3) était dans le VLAN 20 au lieu du VLAN 10.', 'Correction sur SW2 : interface fa0/1, switchport access vlan 10, puis copy running-config startup-config.'],
  },
  {
    id: 'trunk-mode',
    apply: (net) => { ifc(net, 'SW2', 'GigabitEthernet0/1').mode = 'access'; },
    fix: ['Le port Gi0/1 de SW2 (vers SW1) était en mode accès : le trunk ne se formait pas.', 'Correction sur SW2 : interface g0/1, switchport mode trunk, puis copy running-config startup-config.'],
  },
  {
    id: 'trunk-allowed',
    apply: (net) => { ifc(net, 'SW1', 'GigabitEthernet0/2').allowedVlans = '1,10,99'; },
    fix: ['Le trunk Gi0/2 de SW1 (vers SW2) n\'autorisait pas le VLAN 20.', 'Correction sur SW1 : interface g0/2, switchport trunk allowed vlan add 20 (ou switchport trunk allowed vlan all), puis copy running-config startup-config.'],
  },
  {
    id: 'encap',
    apply: (net) => { ifc(net, 'R1', 'GigabitEthernet0/0.20').encap = { vlan: 21 }; },
    fix: ['La sous-interface G0/0.20 de R1 était en encapsulation dot1Q 21 au lieu de 20.', 'Correction sur R1 : interface g0/0.20, encapsulation dot1Q 20, puis copy running-config startup-config.'],
  },
  {
    id: 'vlan-absent',
    apply: (net) => { delete (net.devices.SW2 as SwitchDevice).vlans['10']; },
    fix: ['Le VLAN 10 n\'existait pas sur SW2 : son port Fa0/1 était inactif et le trunk jetait les trames du VLAN 10.', 'Correction sur SW2 : configure terminal, vlan 10 (name ADMIN). Le VLAN est enregistré tout seul dans vlan.dat.'],
  },
  {
    id: 'masque',
    apply: (net) => { (net.devices.PC4 as LaptopDevice).ipConfig.mask = '255.255.255.252'; },
    fix: ['PC4 avait un mauvais masque (255.255.255.252) : sa passerelle était hors de son réseau.', 'Correction : masque 255.255.255.0 dans « Carte réseau ».'],
  },
  {
    id: 'passerelle',
    apply: (net) => { (net.devices.PC1 as LaptopDevice).ipConfig.gateway = '192.168.10.254'; },
    fix: ['PC1 avait une mauvaise passerelle (192.168.10.254, qui n\'existe pas).', 'Correction : passerelle 192.168.10.1.'],
  },
  {
    id: 'port-routeur',
    apply: (net) => { ifc(net, 'R1', 'GigabitEthernet0/0').shutdown = true; },
    fix: ['L\'interface G0/0 de R1 était éteinte : toutes les sous-interfaces étaient inactives.', 'Correction sur R1 : interface g0/0, no shutdown, puis copy running-config startup-config.'],
  },
];

export const troubleshootVlanLab: Lab = {
  id: 'depannage-vlan',
  title: 'Dépannage VLAN',
  step: 2,
  summary: 'L\'agence A fonctionnait. Deux pannes (VLAN, trunk, encapsulation, adresse ou port) ont été glissées. Réparez.',
  consigne: [
    'Ce réseau fonctionnait : VLAN 10 et 20 sur deux switchs, trunks en VLAN natif 99, routage inter-VLAN par R1.',
    'Deux pannes ont été introduites au hasard : mauvais VLAN, trunk, encapsulation, masque, passerelle ou port éteint.',
    'Objectif : chaque laptop joint sa passerelle, et les deux VLAN se joignent à travers R1.',
    'Si vous modifiez R1, SW1 ou SW2, enregistrez leur configuration.',
    'Recommencer le lab tire de nouvelles pannes.',
  ],
  adressage: [
    { device: 'R1', iface: 'Gi0/0.10', ip: '192.168.10.1', mask: MASK, vlan: '10' },
    { device: 'R1', iface: 'Gi0/0.20', ip: '192.168.20.1', mask: MASK, vlan: '20' },
    { device: 'R1', iface: 'Gi0/0.99', ip: '—', mask: '—', vlan: '99 natif' },
    { device: 'SW1', iface: 'Gi0/1, Gi0/2', ip: 'trunk 802.1Q', mask: '—', vlan: 'natif 99' },
    { device: 'SW2', iface: 'Gi0/1', ip: 'trunk 802.1Q', mask: '—', vlan: 'natif 99' },
    ...PCS_ADDR,
  ],
  indices: [
    'Pingez la passerelle depuis chaque laptop et lisez le diagnostic : il nomme l\'équipement et l\'interface en cause.',
    'Sur chaque switch : show vlan brief (le VLAN existe-t-il ? le port est-il dans le bon VLAN ?).',
    'show interfaces trunk : le trunk apparaît-il des deux côtés ? Quels VLAN y sont autorisés ?',
    'Sur R1 : show ip interface brief et show running-config (encapsulation de chaque sous-interface).',
    'Touchez les câbles entre switchs : un avertissement s\'affiche si les deux côtés ne sont pas cohérents.',
  ],
  setup: (rng = Math.random) => {
    const net = solvedAgence();
    const pool = [...VLAN_FAULTS];
    const chosen: Fault[] = [];
    while (chosen.length < 2) chosen.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]!);
    for (const f of chosen) f.apply(net);
    // La panne est aussi dans la startup-config : un redémarrage ne la répare pas.
    for (const id of ['R1', 'SW1', 'SW2']) saveConfig(ios(net, id));
    return { net, state: { faults: chosen.map((f) => f.id) } };
  },
  checks: () => [
    pingCheck('PC1 joint sa passerelle (192.168.10.1)', 'PC1', '192.168.10.1'),
    pingCheck('PC2 joint sa passerelle (192.168.20.1)', 'PC2', '192.168.20.1'),
    pingCheck('PC3 joint sa passerelle (192.168.10.1)', 'PC3', '192.168.10.1'),
    pingCheck('PC4 joint sa passerelle (192.168.20.1)', 'PC4', '192.168.20.1'),
    pingCheck('PC1 joint PC4 (VLAN 10 → VLAN 20)', 'PC1', '192.168.20.12'),
    pingCheck('PC3 joint PC2 (VLAN 10 → VLAN 20)', 'PC3', '192.168.20.11'),
    isolationCheck('Les VLAN 10 et 20 restent séparés', GROUPS),
    savedCheck(['R1', 'SW1', 'SW2']),
  ],
  correction: (state: LabState) =>
    (state.faults ?? []).map((id, i) => {
      const f = VLAN_FAULTS.find((x) => x.id === id);
      return { title: `Panne ${i + 1}`, lines: f?.fix ?? [id] };
    }),
};

export const VLAN_FAULT_IDS = VLAN_FAULTS.map((f) => f.id);
