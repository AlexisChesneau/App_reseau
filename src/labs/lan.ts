// Étape 1 : lab « LAN » et lab « Dépannage LAN ».

import {
  addLink, createDevice, emptyNetwork, saveConfig, upIpInterfaces, analyze,
  type IosDevice, type LaptopDevice, type Network, hasConfig } from '../engine';
import { customCheck, dev, hostnameCheck, linkedCheck, pingCheck, savedCheck } from './checks';
import type { Lab, LabState } from './types';

const MASK = '255.255.255.0';

function baseDevices(net: Network) {
  const r1 = createDevice(net, 'router', 195, 80, { id: 'R1', label: 'R1' }) as IosDevice;
  const sw = createDevice(net, 'switch', 195, 220, { id: 'SW1', label: 'SW1' }) as IosDevice;
  const pc1 = createDevice(net, 'laptop', 95, 370, { id: 'PC1', label: 'PC1' }) as LaptopDevice;
  const pc2 = createDevice(net, 'laptop', 295, 370, { id: 'PC2', label: 'PC2' }) as LaptopDevice;
  return { r1, sw, pc1, pc2 };
}

/** LAN entièrement configuré (base du dépannage). */
export function solvedLan(): Network {
  const net = emptyNetwork();
  const { r1, sw, pc1, pc2 } = baseDevices(net);
  addLink(net, { device: 'PC1', port: 'Ethernet' }, { device: 'SW1', port: 'FastEthernet0/1' });
  addLink(net, { device: 'PC2', port: 'Ethernet' }, { device: 'SW1', port: 'FastEthernet0/2' });
  addLink(net, { device: 'SW1', port: 'GigabitEthernet0/1' }, { device: 'R1', port: 'GigabitEthernet0/0' });
  r1.running.hostname = 'R1';
  r1.running.interfaces['GigabitEthernet0/0'] = { shutdown: false, description: 'LAN', ip: { ip: '192.168.10.1', mask: MASK } };
  sw.running.hostname = 'SW1';
  sw.running.interfaces['Vlan1'] = { shutdown: false, ip: { ip: '192.168.10.2', mask: MASK } };
  pc1.ipConfig = { mode: 'static', ip: '192.168.10.11', mask: MASK, gateway: '192.168.10.1' };
  pc2.ipConfig = { mode: 'static', ip: '192.168.10.12', mask: MASK, gateway: '192.168.10.1' };
  saveConfig(r1);
  saveConfig(sw);
  return net;
}

const ADRESSAGE = [
  { device: 'R1', iface: 'port relié à SW1', ip: '192.168.10.1', mask: MASK },
  { device: 'SW1', iface: 'Vlan1 (gestion)', ip: '192.168.10.2', mask: MASK, gateway: '—' },
  { device: 'PC1', iface: 'Ethernet', ip: '192.168.10.11', mask: MASK, gateway: '192.168.10.1' },
  { device: 'PC2', iface: 'Ethernet', ip: '192.168.10.12', mask: MASK, gateway: '192.168.10.1' },
];

export const lanLab: Lab = {
  id: 'lan',
  title: 'LAN',
  step: 1,
  summary: 'Câbler et configurer un petit réseau local : un routeur, un switch, deux laptops.',
  consigne: [
    'Reliez PC1 et PC2 au switch SW1, puis SW1 au routeur R1 (ports au choix).',
    'Donnez au routeur le hostname R1 et au switch le hostname SW1.',
    'Sur R1, configurez l\'interface reliée au switch selon le plan d\'adressage, ajoutez la description « LAN » et activez-la.',
    'Sur SW1, donnez l\'adresse de gestion à l\'interface Vlan1 et activez-la.',
    'Configurez PC1 et PC2 (onglet « Carte réseau » du laptop).',
    'Vérifiez avec ping, puis enregistrez les configurations de R1 et SW1.',
  ],
  adressage: ADRESSAGE,
  indices: [
    'Un port de routeur est éteint par défaut : il faut « no shutdown ».',
    'Sur R1 : enable → configure terminal → interface g0/0 → ip address 192.168.10.1 255.255.255.0.',
    'Sur un switch L2, l\'adresse IP se met sur « interface vlan 1 », pas sur un port.',
    'La passerelle d\'un laptop est l\'adresse du routeur dans son réseau.',
    '« show ip interface brief » montre d\'un coup l\'état et l\'adresse de chaque interface.',
    'Enregistrer : copy running-config startup-config (puis Entrée).',
  ],
  setup: () => {
    const net = emptyNetwork();
    baseDevices(net);
    return { net, state: {} };
  },
  checks: () => [
    linkedCheck('PC1', 'SW1'),
    linkedCheck('PC2', 'SW1'),
    linkedCheck('R1', 'SW1'),
    hostnameCheck('R1', 'R1'),
    hostnameCheck('SW1', 'SW1'),
    customCheck('R1 : interface active en 192.168.10.1/24 avec une description', (net) => {
      const r = dev(net, 'R1');
      if (!r || !hasConfig(r)) return { ok: false, detail: 'R1 introuvable.' };
      const i = upIpInterfaces(analyze(net), r).find((x) => x.ip === '192.168.10.1' && x.mask === MASK);
      if (!i) return { ok: false, detail: 'Aucune interface de R1 n\'est à la fois active (up/up) et en 192.168.10.1 255.255.255.0. Vérifiez « show ip interface brief ».' };
      if (!r.running.interfaces[i.iface]?.description) return { ok: false, detail: `Ajoutez une description sur ${i.iface} : description LAN` };
      return { ok: true };
    }),
    pingCheck('PC1 joint PC2', 'PC1', '192.168.10.12'),
    pingCheck('PC1 joint sa passerelle (192.168.10.1)', 'PC1', '192.168.10.1'),
    pingCheck('PC2 joint sa passerelle (192.168.10.1)', 'PC2', '192.168.10.1'),
    pingCheck('PC1 joint le switch (192.168.10.2)', 'PC1', '192.168.10.2'),
    savedCheck(['R1', 'SW1']),
  ],
  correction: () => [
    { title: 'Câblage', lines: ['PC1 Ethernet ↔ SW1 Fa0/1', 'PC2 Ethernet ↔ SW1 Fa0/2', 'SW1 Gi0/1 ↔ R1 Gi0/0', '(d\'autres ports conviennent aussi)'] },
    {
      title: 'R1',
      lines: ['enable', 'configure terminal', 'hostname R1', 'interface GigabitEthernet0/0', ' description LAN', ' ip address 192.168.10.1 255.255.255.0', ' no shutdown', ' end', 'copy running-config startup-config'],
    },
    {
      title: 'SW1',
      lines: ['enable', 'configure terminal', 'hostname SW1', 'interface vlan 1', ' ip address 192.168.10.2 255.255.255.0', ' no shutdown', ' end', 'copy running-config startup-config'],
    },
    { title: 'PC1 / PC2 (Carte réseau)', lines: ['PC1 : 192.168.10.11 / 255.255.255.0 / passerelle 192.168.10.1', 'PC2 : 192.168.10.12 / 255.255.255.0 / passerelle 192.168.10.1'] },
    { title: 'Vérification', lines: ['PC1 : ping 192.168.10.12', 'PC1 : ping 192.168.10.1', 'R1 : show ip interface brief', 'SW1 : show mac address-table'] },
  ],
};

// --- Dépannage --------------------------------------------------------------

interface Fault {
  id: string;
  apply: (net: Network) => void;
  fix: string[];
}

const FAULTS: Fault[] = [
  {
    id: 'masque',
    apply: (net) => { (net.devices.PC2 as LaptopDevice).ipConfig.mask = '255.255.255.252'; },
    fix: ['PC2 avait un mauvais masque (255.255.255.252) : sa passerelle était hors de son réseau.', 'Correction : masque 255.255.255.0 dans « Carte réseau ».'],
  },
  {
    id: 'passerelle',
    apply: (net) => { (net.devices.PC1 as LaptopDevice).ipConfig.gateway = '192.168.10.254'; },
    fix: ['PC1 avait une mauvaise passerelle (192.168.10.254, qui n\'existe pas).', 'Correction : passerelle 192.168.10.1.'],
  },
  {
    id: 'port-routeur',
    apply: (net) => { (net.devices.R1 as IosDevice).running.interfaces['GigabitEthernet0/0']!.shutdown = true; },
    fix: ['L\'interface G0/0 de R1 était éteinte.', 'Correction : interface g0/0 → no shutdown, puis copy running-config startup-config.'],
  },
  {
    id: 'port-switch',
    apply: (net) => { (net.devices.SW1 as IosDevice).running.interfaces['FastEthernet0/2']!.shutdown = true; },
    fix: ['Le port Fa0/2 de SW1 (vers PC2) était éteint.', 'Correction : interface fa0/2 → no shutdown, puis copy running-config startup-config.'],
  },
];

export const troubleshootLab: Lab = {
  id: 'depannage-lan',
  title: 'Dépannage LAN',
  step: 1,
  summary: 'Deux pannes ont été glissées dans un LAN qui marchait. Trouvez-les et réparez-les.',
  consigne: [
    'Ce réseau fonctionnait. Deux pannes ont été introduites au hasard (masque, passerelle ou port éteint).',
    'Objectif : PC1 et PC2 joignent leur passerelle et se joignent entre eux.',
    'Si vous modifiez R1 ou SW1, enregistrez leur configuration.',
    'Recommencer le lab tire de nouvelles pannes.',
  ],
  adressage: ADRESSAGE.map((r) => (r.device === 'R1' ? { ...r, iface: 'GigabitEthernet0/0' } : r)),
  indices: [
    'Commencez par un ping depuis chaque laptop vers 192.168.10.1 : lisez le diagnostic.',
    'Sur chaque laptop : ipconfig. Comparez avec le plan d\'adressage.',
    'Sur R1 et SW1 : show ip interface brief. Cherchez « administratively down ».',
    'Un lien rouge sur le schéma signale un port éteint : touchez-le pour voir lequel.',
  ],
  setup: (rng = Math.random) => {
    const net = solvedLan();
    const pool = [...FAULTS];
    const chosen: Fault[] = [];
    while (chosen.length < 2) chosen.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]!);
    for (const f of chosen) f.apply(net);
    // La panne est aussi dans la startup-config : un redémarrage ne la répare pas.
    saveConfig(net.devices.R1 as IosDevice);
    saveConfig(net.devices.SW1 as IosDevice);
    return { net, state: { faults: chosen.map((f) => f.id) } };
  },
  checks: () => [
    pingCheck('PC1 joint sa passerelle (192.168.10.1)', 'PC1', '192.168.10.1'),
    pingCheck('PC2 joint sa passerelle (192.168.10.1)', 'PC2', '192.168.10.1'),
    pingCheck('PC1 joint PC2', 'PC1', '192.168.10.12'),
    pingCheck('PC2 joint PC1', 'PC2', '192.168.10.11'),
    savedCheck(['R1', 'SW1']),
  ],
  correction: (state: LabState) =>
    (state.faults ?? []).map((id, i) => {
      const f = FAULTS.find((x) => x.id === id);
      return { title: `Panne ${i + 1}`, lines: f?.fix ?? [id] };
    }),
};
