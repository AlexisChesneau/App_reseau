import { describe, expect, it } from 'vitest';
import {
  analyze, createDevice, echo, exportNetwork, ifState, importNetwork, isSaved, ping, reloadDevice,
  removeLink, routingTable, saveConfig, snapshotStatus, statusLogs, traceroute,
  type IosDevice, type RouterDevice, type SwitchDevice,
} from '../src/engine';
import { lan, link, net0, setIf, setPc } from './helpers';

describe('équipements par défaut', () => {
  it('routeur : 3 ports éteints ; switch : 26 ports actifs', () => {
    const net = net0();
    const r = createDevice(net, 'router', 0, 0) as RouterDevice;
    const s = createDevice(net, 'switch', 0, 0) as SwitchDevice;
    expect(r.ports.map((p) => p.name)).toEqual(['GigabitEthernet0/0', 'GigabitEthernet0/1', 'GigabitEthernet0/2']);
    expect(Object.values(r.running.interfaces).every((i) => i.shutdown)).toBe(true);
    expect(s.ports).toHaveLength(26);
    expect(s.ports.every((p) => !s.running.interfaces[p.name]!.shutdown)).toBe(true);
    const macs = new Set([...r.ports, ...s.ports].map((p) => p.mac));
    expect(macs.size).toBe(29);
  });

  it('lien rouge si un côté est éteint, vert sinon', () => {
    const net = net0();
    const r = createDevice(net, 'router', 0, 0) as RouterDevice;
    const s = createDevice(net, 'switch', 0, 0);
    const id = link(net, r, 'GigabitEthernet0/0', s, 'FastEthernet0/1');
    expect(analyze(net).links.get(id)?.up).toBe(false);
    expect(analyze(net).links.get(id)?.reason).toContain('shutdown');
    r.running.interfaces['GigabitEthernet0/0']!.shutdown = false;
    expect(analyze(net).links.get(id)?.up).toBe(true);
  });

  it('refuse un port déjà utilisé', () => {
    const { net, sw, pc1 } = lan();
    const pc4 = createDevice(net, 'laptop', 0, 0);
    expect(() => link(net, pc4, 'Ethernet', sw, 'FastEthernet0/1')).toThrow(/déjà utilisé/);
    expect(() => link(net, pc1, 'Ethernet', sw, 'FastEthernet0/9')).toThrow(/déjà utilisé/);
  });
});

describe('ARP et commutation', () => {
  it('ping dans le même réseau, tables ARP et MAC remplies', () => {
    const { net, pc1, pc2, sw } = lan();
    const r = ping(net, 'PC1', '192.168.10.12', 4);
    expect(r.success).toBe(4);
    expect(pc1.arp.map((e) => e.ip)).toContain('192.168.10.12');
    expect(pc2.arp.map((e) => e.ip)).toContain('192.168.10.11');
    const s = sw as SwitchDevice;
    expect(s.macTable.find((e) => e.mac === pc1.ports[0]!.mac)?.port).toBe('FastEthernet0/1');
    expect(s.macTable.find((e) => e.mac === pc2.ports[0]!.mac)?.port).toBe('FastEthernet0/2');
  });

  it('ARP sans réponse sur le réseau local : "impossible de joindre l\'hôte"', () => {
    const { net } = lan();
    const r = echo(net, 'PC1', '192.168.10.99');
    expect(r.status).toBe('local-unreachable');
    expect(r.diag?.reason).toContain('aucun équipement ne possède');
  });

  it('port de switch éteint : le diagnostic désigne le switch et le port', () => {
    const { net, sw } = lan();
    sw.running.interfaces['FastEthernet0/2']!.shutdown = true;
    const r = echo(net, 'PC1', '192.168.10.12');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.device).toBe('SW1');
    expect(r.diag?.iface).toBe('FastEthernet0/2');
    expect(r.diag?.hint).toContain('no shutdown');
  });

  it('câble débranché sur le laptop', () => {
    const { net } = lan();
    const l = Object.values(net.links).find((x) => x.a.device === 'PC1')!;
    removeLink(net, l.id);
    const r = echo(net, 'PC1', '192.168.10.12');
    expect(r.status).toBe('general-failure');
    expect(r.diag?.reason).toContain('débranché');
  });
});

describe('routage entre réseaux connectés', () => {
  it('PC1 joint PC3 à travers R1, TTL décrémenté', () => {
    const { net } = lan();
    const first = echo(net, 'PC1', '192.168.20.10');
    // R1 doit d'abord résoudre PC3 par ARP : le 1er paquet est perdu (comportement IOS).
    expect(first.status).toBe('timeout');
    expect(first.arpPending).toBe(true);
    const r = echo(net, 'PC1', '192.168.20.10');
    expect(r.status).toBe('ok');
    expect(r.ttl).toBe(127);
    expect(r.hops).toBe(1);
  });

  it('ping de la passerelle : TTL 255 (réponse IOS)', () => {
    const { net } = lan();
    const r = echo(net, 'PC1', '192.168.10.1');
    expect(r.status).toBe('ok');
    expect(r.ttl).toBe(255);
  });

  it('interface du routeur éteinte : plus de route connectée', () => {
    const { net, r1 } = lan();
    setIf(r1, 'GigabitEthernet0/1', undefined, undefined, false);
    expect(routingTable(analyze(net), r1 as RouterDevice).map((r) => r.network)).toEqual(['192.168.10.0']);
    const r = echo(net, 'PC1', '192.168.20.10');
    expect(r.status).toBe('unreachable');
    expect(r.from).toBe('192.168.10.1');
    expect(r.diag?.device).toBe('R1');
    expect(r.diag?.hint).toContain('no shutdown');
  });

  it('réseau inconnu : le routeur répond "injoignable" et explique', () => {
    const { net } = lan();
    const r = echo(net, 'PC1', '172.16.0.1');
    expect(r.status).toBe('unreachable');
    expect(r.diag?.reason).toContain('aucune route');
  });

  it('pas de passerelle sur le laptop', () => {
    const { net, pc1 } = lan();
    pc1.ipConfig.gateway = '';
    const r = echo(net, 'PC1', '192.168.20.10');
    expect(r.status).toBe('general-failure');
    expect(r.diag?.reason).toContain('aucune passerelle');
  });

  it('mauvaise passerelle : personne ne répond à l\'ARP', () => {
    const { net, pc1 } = lan();
    pc1.ipConfig.gateway = '192.168.10.254';
    const r = echo(net, 'PC1', '192.168.20.10');
    expect(r.status).toBe('local-unreachable');
    expect(r.diag?.hint).toContain('passerelle');
  });

  it('mauvais masque sur le routeur : l\'aller passe, le retour échoue', () => {
    const { net, r1 } = lan();
    setIf(r1, 'GigabitEthernet0/0', '192.168.10.1', '255.255.255.252');
    const r = echo(net, 'PC1', '192.168.10.1');
    expect(r.status).toBe('timeout');
    expect(r.direction).toBe('retour');
    expect(r.diag?.device).toBe('R1');
    expect(r.diag?.reason).toContain('la réponse ne revient pas');
    expect(r.diag?.hint).toContain('masque');
  });

  it('masque trop large sur le laptop (/16) : le proxy ARP du routeur rattrape, comme en vrai', () => {
    const { net, pc1 } = lan();
    pc1.ipConfig.mask = '255.255.0.0';
    const first = echo(net, 'PC1', '192.168.20.10');
    expect(first.arpPending).toBe(true); // R1 résout PC3 : premier paquet perdu
    expect(echo(net, 'PC1', '192.168.20.10').status).toBe('ok');
    const e = pc1.arp.find((x) => x.ip === '192.168.20.10');
    expect(e?.proxy).toBe(true);
    expect(e?.mac).toBe(net.devices.R1!.ports[0]!.mac);
  });

  it('masque trop large, sans route sur le routeur : il croit la destination locale', () => {
    const { net, pc1 } = lan();
    pc1.ipConfig.mask = '255.255.0.0';
    const r = echo(net, 'PC1', '192.168.99.10');
    expect(r.status).toBe('local-unreachable');
  });

  it('traceroute : passerelle puis destination', () => {
    const { net } = lan();
    echo(net, 'PC1', '192.168.20.10'); // remplit l'ARP de R1
    const hops = traceroute(net, 'PC1', '192.168.20.10');
    expect(hops).toHaveLength(2);
    expect(hops[0]!.probes[0]).toMatchObject({ status: 'ttl-exceeded', from: '192.168.10.1' });
    expect(hops[1]!.probes[0]).toMatchObject({ status: 'ok', from: '192.168.20.10' });
  });

  it('ping depuis le routeur : source = IP de l\'interface de sortie', () => {
    const { net } = lan();
    echo(net, 'R1', '192.168.20.10');
    const r = echo(net, 'R1', '192.168.20.10');
    expect(r.status).toBe('ok');
    expect(r.src).toBe('192.168.20.1');
  });
});

describe('switch : interface Vlan1', () => {
  it('ping depuis le switch via Vlan1, et hors réseau refusé', () => {
    const { net, sw } = lan();
    setIf(sw, 'Vlan1', '192.168.10.2', '255.255.255.0');
    expect(ifState(analyze(net), sw, 'Vlan1')).toBe('up');
    echo(net, 'SW1', '192.168.10.11');
    expect(echo(net, 'SW1', '192.168.10.11').status).toBe('ok');
    expect(echo(net, 'PC1', '192.168.10.2').status).toBe('ok');
    const far = echo(net, 'SW1', '192.168.20.10');
    expect(far.status).toBe('timeout');
    expect(far.diag?.hint).toContain('ip default-gateway');
  });

  it('Vlan1 éteinte par défaut', () => {
    const { net, sw } = lan();
    sw.running.interfaces['Vlan1']!.ip = { ip: '192.168.10.2', mask: '255.255.255.0' };
    const r = echo(net, 'PC1', '192.168.10.2');
    expect(r.status).toBe('local-unreachable');
    expect(r.diag?.reason).toContain('Vlan1');
  });
});

describe('boucles entre switchs', () => {
  it('le lien qui ferme la boucle est bloqué, le trafic passe', () => {
    const net = net0();
    const s1 = createDevice(net, 'switch', 0, 0, { id: 'S1', label: 'S1' });
    const s2 = createDevice(net, 'switch', 0, 0, { id: 'S2', label: 'S2' });
    const s3 = createDevice(net, 'switch', 0, 0, { id: 'S3', label: 'S3' });
    const a = createDevice(net, 'laptop', 0, 0, { id: 'A', label: 'A' });
    const b = createDevice(net, 'laptop', 0, 0, { id: 'B', label: 'B' });
    const l1 = link(net, s1, 'FastEthernet0/1', s2, 'FastEthernet0/1');
    const l2 = link(net, s2, 'FastEthernet0/2', s3, 'FastEthernet0/2');
    const l3 = link(net, s3, 'FastEthernet0/3', s1, 'FastEthernet0/3');
    link(net, a, 'Ethernet', s1, 'FastEthernet0/10');
    link(net, b, 'Ethernet', s3, 'FastEthernet0/10');
    setPc(a as never, '10.1.1.1', '255.255.255.0');
    setPc(b as never, '10.1.1.2', '255.255.255.0');
    const topo = analyze(net);
    expect(topo.links.get(l1)?.blocked).toBe(false);
    expect(topo.links.get(l2)?.blocked).toBe(false);
    expect(topo.links.get(l3)?.blocked).toBe(true);
    expect(topo.links.get(l3)?.reason).toContain('STP simplifié');
    expect(ping(net, 'A', '10.1.1.2', 3).success).toBe(3);
    // Si on coupe un lien de l'arbre, le lien bloqué prend le relais.
    removeLink(net, l2);
    expect(analyze(net).links.get(l3)?.blocked).toBe(false);
    expect(ping(net, 'A', '10.1.1.2', 3).success).toBe(3);
  });

  it('deux câbles entre les mêmes switchs = boucle', () => {
    const net = net0();
    const s1 = createDevice(net, 'switch', 0, 0);
    const s2 = createDevice(net, 'switch', 0, 0);
    link(net, s1, 'GigabitEthernet0/1', s2, 'GigabitEthernet0/1');
    const l = link(net, s1, 'GigabitEthernet0/2', s2, 'GigabitEthernet0/2');
    expect(analyze(net).links.get(l)?.blocked).toBe(true);
  });
});

describe('configuration et redémarrage', () => {
  it('running-config perdue au redémarrage si non enregistrée', () => {
    const { net, r1 } = lan();
    r1.running.hostname = 'R1';
    reloadDevice(net, 'R1');
    expect(r1.running.hostname).toBe('Router');
    expect(r1.running.interfaces['GigabitEthernet0/0']!.shutdown).toBe(true);
  });

  it('configuration enregistrée conservée après redémarrage', () => {
    const { net, r1 } = lan();
    r1.running.hostname = 'R1';
    saveConfig(r1 as IosDevice);
    expect(isSaved(r1 as IosDevice)).toBe(true);
    r1.running.hostname = 'Autre';
    expect(isSaved(r1 as IosDevice)).toBe(false);
    reloadDevice(net, 'R1');
    expect(r1.running.hostname).toBe('R1');
    expect(echo(net, 'PC1', '192.168.10.1').status).toBe('ok');
  });

  it('messages %LINK quand un port change d\'état', () => {
    const { net, r1 } = lan();
    const before = snapshotStatus(net);
    r1.running.interfaces['GigabitEthernet0/2']!.shutdown = false;
    r1.running.interfaces['GigabitEthernet0/0']!.shutdown = true;
    const logs = statusLogs(net, before);
    const r = logs.find((l) => l.device === 'R1')!.lines;
    expect(r).toContain('%LINK-5-CHANGED: Interface GigabitEthernet0/0, changed state to administratively down');
    expect(r).toContain('%LINK-3-UPDOWN: Interface GigabitEthernet0/2, changed state to down');
    const s = logs.find((l) => l.device === 'SW1')!.lines;
    expect(s).toContain('%LINEPROTO-5-UPDOWN: Line protocol on Interface GigabitEthernet0/1, changed state to down');
  });
});

describe('export / import JSON', () => {
  it('aller-retour sans perte', () => {
    const { net } = lan();
    const back = importNetwork(exportNetwork(net));
    expect(typeof back).not.toBe('string');
    expect(back).toEqual(net);
  });

  it('refuse un fichier étranger ou abîmé', () => {
    expect(importNetwork('pas du json')).toMatch(/JSON/);
    expect(importNetwork('{"a":1}')).toMatch(/application/);
    const { net } = lan();
    const bad = JSON.parse(exportNetwork(net));
    bad.devices.R1.ports.pop();
    expect(importNetwork(JSON.stringify(bad))).toMatch(/Ports/);
  });
});
