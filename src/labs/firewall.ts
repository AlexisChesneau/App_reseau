// Étape 5 : lab « Pare-feu à états » (nameif, security-level, route, PAT, NAT statique, ACL, show conn).

import {
  addLink, analyze, createDevice, echo, emptyNetwork, liveConns, routingTable, sameSubnet, saveConfig, sshConnect,
  type FirewallDevice, type IosDevice, type LaptopDevice, type Network, type SwitchDevice, hasConfig } from '../engine';
import { cloneNet, customCheck, dev, pingCheck, savedCheck } from './checks';
import type { CheckResult, Lab, LabCheck } from './types';

const MASK = '255.255.255.0';
const WAN_MASK = '255.255.255.248';
const missing = (n: string): CheckResult => ({ ok: false, detail: `${n} est introuvable sur le schéma.` });

const cable = (net: Network, a: string, pa: string, b: string, pb: string) => {
  const r = addLink(net, { device: a, port: pa }, { device: b, port: pb });
  if (typeof r === 'string') throw new Error(r);
};

/**
 * inside 192.168.1.0/24 (PC1, PC2 via SW1) — FW1 G0/1
 * dmz    172.16.1.0/24 (SRV)                — FW1 G0/2
 * outside 203.0.113.0/29                    — FW1 G0/0 — FAI — 198.51.100.0/24 (WEB)
 * Le pare-feu est neuf : interfaces éteintes, sans nameif ni adresse.
 */
export function firewallBase(): Network {
  const net = emptyNetwork();
  const fw = createDevice(net, 'firewall', 110, 90, { id: 'FW1', label: 'FW1' }) as FirewallDevice;
  const fai = createDevice(net, 'router', 285, 90, { id: 'FAI', label: 'FAI' }) as IosDevice;
  const sw = createDevice(net, 'switch', 70, 220, { id: 'SW1', label: 'SW1' }) as SwitchDevice;
  const lap = (id: string, x: number, y: number, ip: string, gw: string) => {
    const p = createDevice(net, 'laptop', x, y, { id, label: id }) as LaptopDevice;
    p.ipConfig = { mode: 'static', ip, mask: MASK, gateway: gw };
  };
  lap('PC1', 40, 340, '192.168.1.11', '192.168.1.1');
  lap('PC2', 130, 340, '192.168.1.12', '192.168.1.1');
  lap('SRV', 230, 230, '172.16.1.10', '172.16.1.1');
  lap('WEB', 320, 230, '198.51.100.10', '198.51.100.1');
  cable(net, 'FW1', 'GigabitEthernet0/0', 'FAI', 'GigabitEthernet0/1');
  cable(net, 'FW1', 'GigabitEthernet0/1', 'SW1', 'GigabitEthernet0/1');
  cable(net, 'FW1', 'GigabitEthernet0/2', 'SRV', 'Ethernet');
  cable(net, 'PC1', 'Ethernet', 'SW1', 'FastEthernet0/1');
  cable(net, 'PC2', 'Ethernet', 'SW1', 'FastEthernet0/2');
  cable(net, 'WEB', 'Ethernet', 'FAI', 'GigabitEthernet0/0');
  fw.running.hostname = 'FW1';
  sw.running.hostname = 'SW1';
  fai.running.hostname = 'FAI';
  fai.running.interfaces['GigabitEthernet0/0'] = { shutdown: false, description: 'Internet', ip: { ip: '198.51.100.1', mask: MASK } };
  fai.running.interfaces['GigabitEthernet0/1'] = { shutdown: false, description: 'Client FW1', ip: { ip: '203.0.113.1', mask: WAN_MASK } };
  for (const d of [fw, fai, sw]) saveConfig(d);
  return net;
}

/** Commandes de la correction (utilisées aussi par les tests). */
export const FIREWALL_SOLUTION = [
  'enable', '', 'configure terminal',
  'interface GigabitEthernet0/0', ' nameif outside', ' security-level 0', ' ip address 203.0.113.2 255.255.255.248', ' no shutdown',
  'interface GigabitEthernet0/1', ' nameif inside', ' security-level 100', ' ip address 192.168.1.1 255.255.255.0', ' no shutdown',
  'interface GigabitEthernet0/2', ' nameif dmz', ' security-level 50', ' ip address 172.16.1.1 255.255.255.0', ' no shutdown',
  'exit',
  'route outside 0.0.0.0 0.0.0.0 203.0.113.1',
  'object network LAN', ' subnet 192.168.1.0 255.255.255.0', ' nat (inside,outside) dynamic interface',
  'object network SRV', ' host 172.16.1.10', ' nat (dmz,outside) static 203.0.113.5',
  'exit',
  'access-list OUTSIDE-IN extended permit icmp any host 172.16.1.10 echo',
  'access-group OUTSIDE-IN in interface outside',
  'end', 'write memory',
];

/** Le ping échoue, et c'est bien le pare-feu qui le refuse (pas une erreur d'adressage). */
function fwBlockedCheck(label: string, from: string, to: string): LabCheck {
  return customCheck(label, (net) => {
    const sim = cloneNet(net);
    const src = dev(sim, from);
    const fw = dev(sim, 'FW1');
    if (!src) return missing(from);
    if (!fw) return missing('FW1');
    let last = echo(sim, src.id, to);
    for (let i = 0; i < 3 && last.arpPending; i++) last = echo(sim, src.id, to);
    if (last.status === 'ok') return { ok: false, detail: `Le ping de ${from} vers ${to} passe : le pare-feu devrait le refuser (security-level, ou une ACL trop large).` };
    if (last.diag?.device === fw.label && /refuse/.test(last.diag.reason)) return { ok: true };
    return { ok: false, detail: `Le ping échoue, mais pas à cause d'une règle du pare-feu : ${last.diag ? `${last.diag.device} : ${last.diag.reason}` : 'pas de réponse'}` };
  });
}

export const firewallLab: Lab = {
  id: 'pare-feu',
  title: 'Pare-feu à états',
  step: 5,
  summary: 'Trois zones (inside, dmz, outside) : niveaux de sécurité, PAT, NAT statique et ACL.',
  consigne: [
    'FW1 est neuf : ses trois interfaces sont éteintes, sans nom ni adresse. Tant qu\'une interface n\'a pas de nameif, aucun trafic ne la traverse.',
    'Nommez les zones : G0/0 outside (niveau 0), G0/1 inside (niveau 100), G0/2 dmz (niveau 50). Donnez les adresses du plan, puis allumez les interfaces.',
    'Ajoutez une route par défaut vers le FAI (203.0.113.1). Le FAI n\'a aucune route vers les adresses privées : n\'en ajoutez pas.',
    'Le LAN inside sort sur Internet avec l\'adresse de l\'interface outside (PAT). SRV est publié en 203.0.113.5 (NAT statique).',
    'Depuis Internet, seul le ping vers SRV (203.0.113.5) est autorisé. La DMZ ne doit pas pouvoir joindre le LAN inside.',
    'Vérifiez : ping depuis les laptops, show conn, show xlate, show access-list. Enregistrez FW1 (write memory).',
  ],
  adressage: [
    { device: 'FW1', iface: 'Gi0/0 (outside, 0)', ip: '203.0.113.2', mask: WAN_MASK },
    { device: 'FW1', iface: 'Gi0/1 (inside, 100)', ip: '192.168.1.1', mask: MASK },
    { device: 'FW1', iface: 'Gi0/2 (dmz, 50)', ip: '172.16.1.1', mask: MASK },
    { device: 'FAI', iface: 'Gi0/1', ip: '203.0.113.1', mask: WAN_MASK },
    { device: 'FAI', iface: 'Gi0/0', ip: '198.51.100.1', mask: MASK },
    { device: 'PC1', iface: 'inside', ip: '192.168.1.11', mask: MASK, gateway: '192.168.1.1' },
    { device: 'PC2', iface: 'inside', ip: '192.168.1.12', mask: MASK, gateway: '192.168.1.1' },
    { device: 'SRV', iface: 'dmz (publié en 203.0.113.5)', ip: '172.16.1.10', mask: MASK, gateway: '172.16.1.1' },
    { device: 'WEB', iface: 'Internet', ip: '198.51.100.10', mask: MASK, gateway: '198.51.100.1' },
  ],
  indices: [
    'interface g0/1, puis nameif inside : le niveau 100 est mis tout seul (0 pour les autres noms). security-level 50 pour la dmz.',
    'Route par défaut : route outside 0.0.0.0 0.0.0.0 203.0.113.1 (le nom de l\'interface vient en premier).',
    'Sans ACL, le trafic passe d\'un niveau élevé vers un niveau plus bas, jamais l\'inverse. Les réponses reviennent seules : le pare-feu mémorise chaque connexion (show conn).',
    'PAT : object network LAN, subnet 192.168.1.0 255.255.255.0, nat (inside,outside) dynamic interface.',
    'NAT statique : object network SRV, host 172.16.1.10, nat (dmz,outside) static 203.0.113.5.',
    'L\'ACL d\'entrée sur outside vise l\'adresse réelle du serveur (172.16.1.10), pas l\'adresse publiée : access-list OUTSIDE-IN extended permit icmp any host 172.16.1.10, puis access-group OUTSIDE-IN in interface outside.',
  ],
  setup: () => ({ net: firewallBase(), state: {} }),
  checks: () => [
    customCheck('Le FAI n\'a aucune route vers les réseaux privés', (net) => {
      const fai = dev(net, 'FAI');
      if (!fai || !hasConfig(fai)) return missing('FAI');
      const priv = routingTable(analyze(net), fai).find((r) => r.type !== 'C' && (sameSubnet(r.network, '192.168.0.0', '255.255.0.0') || sameSubnet(r.network, '172.16.0.0', '255.240.0.0')));
      return priv ? { ok: false, detail: `Le FAI a une route vers ${priv.network} : supprimez-la, c'est la NAT du pare-feu qui doit faire le travail.` } : { ok: true };
    }),
    pingCheck('PC1 joint WEB sur Internet', 'PC1', '198.51.100.10'),
    pingCheck('PC2 joint SRV dans la DMZ', 'PC2', '172.16.1.10'),
    customCheck('PC1 sort avec l\'adresse outside du pare-feu (PAT)', (net) => {
      const sim = cloneNet(net);
      const pc1 = dev(sim, 'PC1');
      const fw = dev(sim, 'FW1');
      if (!pc1) return missing('PC1');
      if (!fw || fw.kind !== 'firewall') return missing('FW1');
      for (let i = 0; i < 4; i++) echo(sim, pc1.id, '198.51.100.10');
      const c = liveConns(fw).find((x) => x.a === '192.168.1.11' && x.b === '198.51.100.10');
      if (!c) return { ok: false, detail: 'Aucune connexion de PC1 vers WEB dans la table du pare-feu (show conn).' };
      const outIp = fw.running.interfaces[c.outIf]?.ip?.ip;
      return c.aOut === outIp ? { ok: true } : { ok: false, detail: `PC1 sort avec ${c.aOut} : attendu l'adresse de l'interface outside (${outIp ?? '?'}), avec nat (inside,outside) dynamic interface.` };
    }),
    pingCheck('WEB joint SRV par son adresse publique 203.0.113.5', 'WEB', '203.0.113.5'),
    fwBlockedCheck('SRV (dmz) ne peut pas joindre PC1 (inside)', 'SRV', '192.168.1.11'),
    customCheck('Depuis Internet, seul le ping vers SRV est ouvert (une connexion TCP de WEB vers 203.0.113.5 est refusée)', (net) => {
      const sim = cloneNet(net);
      const web = dev(sim, 'WEB');
      const fw = dev(sim, 'FW1');
      if (!web) return missing('WEB');
      if (!fw) return missing('FW1');
      const r = sshConnect(sim, web.id, '203.0.113.5');
      if (r.diag?.device === fw.label && /refuse/.test(r.diag.reason)) return { ok: true };
      return { ok: false, detail: r.diag?.device === 'SRV' || r.status === 'refused'
        ? 'Une connexion TCP (port 22) de WEB atteint SRV : l\'ACL de l\'interface outside est trop large. N\'autorisez que icmp vers 172.16.1.10.'
        : `La connexion TCP de WEB vers 203.0.113.5 échoue, mais pas à cause d'une règle du pare-feu : ${r.diag ? `${r.diag.device} : ${r.diag.reason}` : 'pas de réponse'}` };
    }),
    savedCheck(['FW1']),
  ],
  correction: () => [
    { title: 'FW1', lines: FIREWALL_SOLUTION.map((l) => (l === '' ? '! Password: appuyez simplement sur Entrée (aucun mot de passe)' : l)) },
    {
      title: 'Explications',
      lines: [
        '! nameif donne un nom (une zone) à l\'interface ; security-level fixe sa confiance (100 = la plus sûre).',
        '! Sans ACL : inside (100) → dmz (50) → outside (0) passe ; l\'inverse est refusé.',
        '! L\'ACL OUTSIDE-IN ouvre seulement le ping vers SRV, en visant son adresse réelle.',
        '! Les réponses ne demandent aucune règle : elles correspondent à une connexion de show conn.',
      ],
    },
    { title: 'Vérification', lines: ['PC1 : ping 198.51.100.10', 'WEB : ping 203.0.113.5', 'SRV : ping 192.168.1.11 (doit échouer)', 'FW1 : show conn, show xlate, show access-list'] },
  ],
};
