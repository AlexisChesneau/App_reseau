// Point d'accès et Wi-Fi : association (SSID, sécurité, clé), pont Wi-Fi ↔ Ethernet, VLAN du SSID,
// DHCP en Wi-Fi, câble désactivé en Wi-Fi, terminal (ipconfig, netsh wlan), export / import.
import { describe, expect, it } from 'vitest';
import {
  analyze, createDevice, echo, emptyNetwork, exportNetwork, importNetwork, ping, renewLaptop, visibleNetworks, wifiClients, wifiStatus,
  type ApDevice, type HostDevice, type IosDevice, type Network,
} from '../src/engine';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';
import { link, setPc } from './helpers';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function cli(net: Network, id: string) {
  const t = new IosTerminal({ net, deviceId: id });
  return (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
}

/**
 * R1 G0/0 (192.168.1.1) — SW1 Gi0/1 ; SW1 Fa0/1 — PC1 (poste fixe 192.168.1.10) ; SW1 Fa0/5 — AP1 (Gi0).
 * LAP1 : laptop, en Wi-Fi.
 */
function office() {
  const net = emptyNetwork();
  const r1 = createDevice(net, 'router', 0, 0, { id: 'R1', label: 'R1' }) as IosDevice;
  const sw = createDevice(net, 'switch', 0, 0, { id: 'SW1', label: 'SW1' }) as IosDevice;
  const pc = createDevice(net, 'pc', 0, 0, { id: 'PC1', label: 'PC1' }) as HostDevice;
  const ap = createDevice(net, 'ap', 0, 0, { id: 'AP1', label: 'AP1' }) as ApDevice;
  const lap = createDevice(net, 'laptop', 0, 0, { id: 'LAP1', label: 'LAP1' }) as HostDevice;
  link(net, sw, 'GigabitEthernet0/1', r1, 'GigabitEthernet0/0');
  link(net, pc, 'Ethernet', sw, 'FastEthernet0/1');
  link(net, ap, 'GigabitEthernet0', sw, 'FastEthernet0/5');
  cli(net, 'R1')('enable', 'configure terminal', 'interface g0/0', 'ip address 192.168.1.1 255.255.255.0', 'no shutdown', 'end');
  setPc(pc, '192.168.1.10', '255.255.255.0', '192.168.1.1');
  setPc(lap, '192.168.1.50', '255.255.255.0', '192.168.1.1');
  ap.wifi = { ssid: 'Bureau', security: 'wpa2', key: 'Secret2026', vlan: 1 };
  lap.wifi = { ...lap.wifi!, on: true, ssid: 'Bureau', key: 'Secret2026' };
  return { net, r1, sw, pc, ap, lap };
}

describe('équipements', () => {
  it('point d\'accès d\'usine : un port GigabitEthernet0, aucun SSID, WPA2 sans clé, VLAN 1', () => {
    const net = emptyNetwork();
    const ap = createDevice(net, 'ap', 0, 0) as ApDevice;
    expect(ap.label).toBe('AP1');
    expect(ap.ports.map((p) => p.name)).toEqual(['GigabitEthernet0']);
    expect(ap.wifi).toEqual({ ssid: '', security: 'wpa2', key: '', vlan: 1 });
    expect(visibleNetworks(net)).toEqual([]);
  });

  it('laptop : carte Wi-Fi désactivée avec sa propre adresse MAC ; le poste fixe et le serveur n\'en ont pas', () => {
    const net = emptyNetwork();
    const lap = createDevice(net, 'laptop', 0, 0) as HostDevice;
    expect(lap.wifi).toMatchObject({ on: false, ssid: '', key: '' });
    expect(lap.wifi!.mac).not.toBe(lap.ports[0]!.mac);
    expect((createDevice(net, 'pc', 0, 0) as HostDevice).wifi).toBeUndefined();
    expect((createDevice(net, 'server', 0, 0) as HostDevice).wifi).toBeUndefined();
  });
});

describe('association', () => {
  it('bonne clé WPA2 : associé au point d\'accès', () => {
    const { net, lap } = office();
    const s = wifiStatus(net, lap);
    expect(s.state).toBe('ok');
    expect(wifiClients(net, 'AP1').map((d) => d.id)).toEqual(['LAP1']);
  });

  it('mauvaise clé, clé vide : authentification refusée et expliquée', () => {
    const { net, lap } = office();
    lap.wifi!.key = 'secret2026';
    const s = wifiStatus(net, lap);
    expect(s.state).toBe('bad-key');
    if (s.state === 'bad-key') {
      expect(s.diag.reason).toContain('ne correspond pas');
      expect(s.diag.hint).toContain('majuscules');
    }
    lap.wifi!.key = '';
    const v = wifiStatus(net, lap);
    expect(v.state === 'bad-key' && v.diag.reason).toContain('aucune clé n\'a été saisie');
  });

  it('réseau ouvert : pas de clé demandée', () => {
    const { net, ap, lap } = office();
    ap.wifi.security = 'open';
    lap.wifi!.key = '';
    expect(wifiStatus(net, lap).state).toBe('ok');
  });

  it('SSID inconnu, majuscules différentes, WPA2 sans clé valide : expliqués', () => {
    const { net, ap, lap } = office();
    lap.wifi!.ssid = 'bureau';
    const a = wifiStatus(net, lap);
    expect(a.state === 'not-found' && a.diag.reason).toContain('tient compte des majuscules');
    lap.wifi!.ssid = 'Bureau';
    ap.wifi.key = 'court';
    const b = wifiStatus(net, lap);
    expect(b.state === 'not-found' && b.diag.reason).toContain('n\'a pas de clé valide');
    expect(visibleNetworks(net)).toEqual([]);
    lap.wifi!.ssid = '';
    expect(wifiStatus(net, lap).state).toBe('no-ssid');
  });

  it('deux points d\'accès avec le même SSID : un seul réseau visible, le laptop s\'associe au premier', () => {
    const { net, sw, lap } = office();
    const ap2 = createDevice(net, 'ap', 0, 0, { id: 'AP2', label: 'AP2' }) as ApDevice;
    link(net, ap2, 'GigabitEthernet0', sw, 'FastEthernet0/6');
    ap2.wifi = { ssid: 'Bureau', security: 'wpa2', key: 'Secret2026', vlan: 1 };
    expect(visibleNetworks(net)).toEqual([{ ssid: 'Bureau', security: 'wpa2', aps: ['AP1', 'AP2'] }]);
    const s = wifiStatus(net, lap);
    expect(s.state === 'ok' && s.ap.id).toBe('AP1');
  });
});

describe('trafic à travers le point d\'accès', () => {
  it('le laptop en Wi-Fi pingue la passerelle et le poste fixe ; le poste fixe pingue le laptop', () => {
    const { net, r1, lap } = office();
    expect(ping(net, 'LAP1', '192.168.1.1', 4).success).toBeGreaterThanOrEqual(3);
    expect(ping(net, 'LAP1', '192.168.1.10', 4).success).toBe(4);
    expect(ping(net, 'PC1', '192.168.1.50', 4).success).toBe(4);
    // Le routeur a appris l'adresse MAC de la carte Wi-Fi (pas celle de la carte Ethernet).
    expect(r1.arp.find((e) => e.ip === '192.168.1.50')?.mac).toBe(lap.wifi!.mac);
  });

  it('deux laptops sur le même point d\'accès, sans câble sur le point d\'accès : ils communiquent', () => {
    const net = emptyNetwork();
    const ap = createDevice(net, 'ap', 0, 0, { id: 'AP1', label: 'AP1' }) as ApDevice;
    ap.wifi = { ssid: 'Salle', security: 'open', key: '', vlan: 1 };
    const a = createDevice(net, 'laptop', 0, 0, { id: 'A', label: 'A' }) as HostDevice;
    const b = createDevice(net, 'laptop', 0, 0, { id: 'B', label: 'B' }) as HostDevice;
    for (const [d, ip] of [[a, '10.0.0.1'], [b, '10.0.0.2']] as const) {
      setPc(d, ip, '255.0.0.0');
      d.wifi = { ...d.wifi!, on: true, ssid: 'Salle' };
    }
    expect(ping(net, 'A', '10.0.0.2', 4).success).toBe(4);
  });

  it('mauvaise clé : le ping échoue avec la raison Wi-Fi', () => {
    const { net, lap } = office();
    lap.wifi!.key = 'faux-mot-de-passe';
    const r = echo(net, 'LAP1', '192.168.1.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('ne correspond pas');
    const t = new LaptopTerminal(net, 'LAP1');
    const out = text(t.submit('ping 192.168.1.1'));
    expect(out).toContain('ne correspond pas');
  });

  it('en Wi-Fi, le câble du laptop est désactivé (expliqué) ; retour au câble : il refonctionne', () => {
    const { net, sw, lap } = office();
    const cable = link(net, lap, 'Ethernet', sw, 'FastEthernet0/2');
    const st = analyze(net).links.get(cable);
    expect(st?.up).toBe(false);
    expect(st?.reason).toContain('utilise le Wi-Fi');
    lap.wifi!.on = false;
    expect(analyze(net).links.get(cable)?.up).toBe(true);
    expect(ping(net, 'LAP1', '192.168.1.10', 4).success).toBe(4);
  });
});

describe('VLAN du réseau Wi-Fi', () => {
  /** Routeur sur un bâton : VLAN 10 (filaire) et VLAN 20 (Wi-Fi). */
  function vlans() {
    const o = office();
    cli(o.net, 'SW1')('enable', 'configure terminal', 'vlan 10', 'vlan 20', 'interface f0/1', 'switchport access vlan 10',
      'interface g0/1', 'switchport mode trunk', 'end');
    cli(o.net, 'R1')('enable', 'configure terminal', 'interface g0/0', 'no ip address',
      'interface g0/0.10', 'encapsulation dot1Q 10', 'ip address 192.168.10.1 255.255.255.0',
      'interface g0/0.20', 'encapsulation dot1Q 20', 'ip address 192.168.20.1 255.255.255.0', 'end');
    setPc(o.pc, '192.168.10.10', '255.255.255.0', '192.168.10.1');
    setPc(o.lap, '192.168.20.50', '255.255.255.0', '192.168.20.1');
    o.ap.wifi.vlan = 20;
    return o;
  }

  it('SSID en VLAN 20 (étiqueté) face à un port en accès : bloqué, il faut un trunk', () => {
    const { net } = vlans();
    const r = echo(net, 'LAP1', '192.168.20.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('étiquetées VLAN 20');
    expect(r.diag?.hint).toContain('switchport mode trunk');
  });

  it('port du switch en trunk : le laptop Wi-Fi (VLAN 20) joint sa passerelle et le poste fixe du VLAN 10', () => {
    const { net } = vlans();
    cli(net, 'SW1')('enable', 'configure terminal', 'interface f0/5', 'switchport mode trunk', 'end');
    expect(ping(net, 'LAP1', '192.168.20.1', 4).success).toBeGreaterThanOrEqual(3);
    expect(ping(net, 'LAP1', '192.168.10.10', 4).success).toBeGreaterThanOrEqual(2);
  });

  it('VLAN 20 absent du switch : expliqué', () => {
    const { net } = vlans();
    cli(net, 'SW1')('enable', 'configure terminal', 'no vlan 20', 'interface f0/5', 'switchport mode trunk', 'end');
    const r = echo(net, 'LAP1', '192.168.20.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toMatch(/VLAN 20/);
  });

  it('point d\'accès en VLAN 1 (sans étiquette) sur un port en accès VLAN 20 : le Wi-Fi est dans le VLAN 20', () => {
    const { net, ap } = vlans();
    ap.wifi.vlan = 1;
    cli(net, 'SW1')('enable', 'configure terminal', 'interface f0/5', 'switchport access vlan 20', 'end');
    expect(ping(net, 'LAP1', '192.168.20.1', 4).success).toBeGreaterThanOrEqual(3);
  });

  it('SSID en VLAN 30 sur un trunk, réseau du laptop en VLAN 20 : la passerelle n\'est pas joignable, expliqué', () => {
    const { net, ap } = vlans();
    ap.wifi.vlan = 30;
    cli(net, 'SW1')('enable', 'configure terminal', 'vlan 30', 'interface f0/5', 'switchport mode trunk', 'end');
    const r = echo(net, 'LAP1', '192.168.20.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toMatch(/VLAN 30/);
  });
});

describe('DHCP en Wi-Fi', () => {
  it('le laptop en Wi-Fi obtient une adresse du routeur ; le bail est au nom de la carte Wi-Fi', () => {
    const { net, r1, lap } = office();
    cli(net, 'R1')('enable', 'configure terminal', 'ip dhcp pool WIFI', 'network 192.168.1.0 255.255.255.0', 'default-router 192.168.1.1', 'end');
    lap.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    const r = renewLaptop(net, 'LAP1');
    expect(r.lease?.gateway).toBe('192.168.1.1');
    expect(r1.state?.dhcpBindings?.find((b) => b.ip === lap.ipConfig.ip)?.mac).toBe(lap.wifi!.mac);
  });

  it('pas associé : ipconfig /renew dit que le média est déconnecté et pourquoi', () => {
    const { net, lap } = office();
    lap.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    lap.wifi!.ssid = 'Inconnu';
    const out = text(new LaptopTerminal(net, 'LAP1').submit('ipconfig /renew'));
    expect(out).toContain('Aucune opération ne peut être effectuée sur Wi-Fi tant que son média est déconnecté.');
    expect(out).toContain('Aucun point d\'accès ne diffuse le réseau « Inconnu »');
  });
});

describe('terminal du laptop', () => {
  it('ipconfig : carte réseau sans fil en Wi-Fi, adresse physique de la carte Wi-Fi', () => {
    const { net, lap } = office();
    const t = new LaptopTerminal(net, 'LAP1');
    const out = text(t.submit('ipconfig /all'));
    expect(out).toContain('Carte réseau sans fil Wi-Fi :');
    expect(out).toContain(lap.wifi!.mac.replace(/\./g, '').match(/../g)!.join('-').toUpperCase());
    lap.wifi!.ssid = 'Inconnu';
    expect(text(t.submit('ipconfig'))).toContain('Média déconnecté');
  });

  it('netsh wlan show interfaces / networks', () => {
    const { net } = office();
    const t = new LaptopTerminal(net, 'LAP1');
    const i = text(t.submit('netsh wlan show interfaces'));
    expect(i).toContain('État                   : connecté');
    expect(i).toContain('SSID                   : Bureau');
    expect(i).toContain('Authentification       : WPA2 - Personnel');
    const n = text(t.submit('netsh wlan show networks'));
    expect(n).toContain('Il y a actuellement 1 réseau visible.');
    expect(n).toContain('SSID 1 : Bureau');
  });

  it('netsh : laptop au câble, poste fixe, formes non gérées', () => {
    const { net, lap } = office();
    lap.wifi!.on = false;
    expect(text(new LaptopTerminal(net, 'LAP1').submit('netsh wlan show interfaces'))).toContain('Il n\'y a aucune interface sans fil sur le système.');
    expect(text(new LaptopTerminal(net, 'PC1').submit('netsh wlan show interfaces'))).toContain('wlansvc');
    const t = new LaptopTerminal(net, 'LAP1');
    expect(text(t.submit('netsh wlan connect name=Bureau'))).toContain('onglet « Carte réseau »');
    expect(text(t.submit('netsh interface ip show config'))).toContain('n\'est pas gérée par le simulateur');
  });
});

describe('fichiers', () => {
  it('export puis import : point d\'accès et carte Wi-Fi conservés', () => {
    const { net } = office();
    const back = importNetwork(exportNetwork(net));
    expect(typeof back).not.toBe('string');
    const n = back as Network;
    expect((n.devices.AP1 as ApDevice).wifi).toEqual({ ssid: 'Bureau', security: 'wpa2', key: 'Secret2026', vlan: 1 });
    expect((n.devices.LAP1 as HostDevice).wifi).toMatchObject({ on: true, ssid: 'Bureau' });
    expect(ping(n, 'LAP1', '192.168.1.10', 2).success).toBe(2);
  });

  it('ancien fichier (laptop sans carte Wi-Fi) : carte ajoutée, adresse MAC unique', () => {
    const { net } = office();
    const old = JSON.parse(exportNetwork(net));
    delete old.devices.LAP1.wifi;
    const n = importNetwork(JSON.stringify(old)) as Network;
    const lap = n.devices.LAP1 as HostDevice;
    expect(lap.wifi?.on).toBe(false);
    const macs = Object.values(n.devices).flatMap((d) => [...d.ports.map((p) => p.mac), ...(d.kind === 'laptop' ? [d.wifi!.mac] : [])]);
    expect(new Set(macs).size).toBe(macs.length);
  });

  it('réglages Wi-Fi invalides refusés', () => {
    const { net } = office();
    const bad = JSON.parse(exportNetwork(net));
    bad.devices.AP1.wifi.vlan = 5000;
    expect(importNetwork(JSON.stringify(bad))).toContain('Réglages Wi-Fi invalides');
    const bad2 = JSON.parse(exportNetwork(net));
    bad2.devices.PC1.wifi = { mac: 'x', on: true, ssid: '', key: '' };
    expect(importNetwork(JSON.stringify(bad2))).toContain('Carte Wi-Fi invalide');
  });
});
