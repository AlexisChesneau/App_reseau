// Étape 2 : VLAN, trunk 802.1Q, VLAN natif, sous-interfaces dot1Q (router-on-a-stick).

import { describe, expect, it } from 'vitest';
import {
  analyze, createDevice, echo, exportNetwork, importNetwork, parseVlanList, formatVlanList, reloadDevice, sendFrame, BROADCAST,
  type IosDevice, type LaptopDevice, type Network, type SwitchDevice,
} from '../src/engine';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';
import { link, net0, setPc } from './helpers';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function cli(net: Network, id: string) {
  const t = new IosTerminal({ net, deviceId: id });
  const run = (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
  return { t, run };
}

/** Ping « comme un élève » : on réessaie si le premier paquet est perdu pendant l'ARP. */
function pingOk(net: Network, from: string, to: string) {
  let r = echo(net, from, to);
  for (let i = 0; i < 3 && r.status !== 'ok'; i++) r = echo(net, from, to);
  return r;
}

/**
 * Agence A : R1 Gi0/0 — SW1 Gi0/1 ; SW1 Gi0/2 — SW2 Gi0/1.
 * PC1 (VLAN 10) SW1 Fa0/1, PC2 (VLAN 20) SW1 Fa0/2, PC3 (VLAN 10) SW2 Fa0/1, PC4 (VLAN 20) SW2 Fa0/2.
 */
function agence() {
  const net = net0();
  const r1 = createDevice(net, 'router', 0, 0, { id: 'R1', label: 'R1' }) as IosDevice;
  const sw1 = createDevice(net, 'switch', 0, 0, { id: 'SW1', label: 'SW1' }) as SwitchDevice;
  const sw2 = createDevice(net, 'switch', 0, 0, { id: 'SW2', label: 'SW2' }) as SwitchDevice;
  const pcs = ['PC1', 'PC2', 'PC3', 'PC4'].map((id) => createDevice(net, 'laptop', 0, 0, { id, label: id }) as LaptopDevice);
  const [pc1, pc2, pc3, pc4] = pcs as [LaptopDevice, LaptopDevice, LaptopDevice, LaptopDevice];
  link(net, r1, 'GigabitEthernet0/0', sw1, 'GigabitEthernet0/1');
  link(net, sw1, 'GigabitEthernet0/2', sw2, 'GigabitEthernet0/1');
  link(net, pc1, 'Ethernet', sw1, 'FastEthernet0/1');
  link(net, pc2, 'Ethernet', sw1, 'FastEthernet0/2');
  link(net, pc3, 'Ethernet', sw2, 'FastEthernet0/1');
  link(net, pc4, 'Ethernet', sw2, 'FastEthernet0/2');
  const M = '255.255.255.0';
  setPc(pc1, '192.168.10.11', M, '192.168.10.1');
  setPc(pc2, '192.168.20.11', M, '192.168.20.1');
  setPc(pc3, '192.168.10.12', M, '192.168.10.1');
  setPc(pc4, '192.168.20.12', M, '192.168.20.1');
  return { net, r1, sw1, sw2 };
}

function vlansAndAccess(net: Network) {
  for (const sw of ['SW1', 'SW2']) {
    cli(net, sw).run('en', 'conf t', 'vlan 10', 'name ADMIN', 'vlan 20', 'name COMPTA', 'exit',
      'int fa0/1', 'switchport mode access', 'switchport access vlan 10',
      'int fa0/2', 'switchport mode access', 'switchport access vlan 20', 'end');
  }
}

function trunks(net: Network) {
  cli(net, 'SW1').run('en', 'conf t', 'int g0/1', 'switchport mode trunk', 'int g0/2', 'switchport mode trunk', 'end');
  cli(net, 'SW2').run('en', 'conf t', 'int g0/1', 'switchport mode trunk', 'end');
}

function routerOnAStick(net: Network) {
  cli(net, 'R1').run('en', 'conf t', 'int g0/0', 'no shutdown',
    'int g0/0.10', 'encapsulation dot1Q 10', 'ip address 192.168.10.1 255.255.255.0',
    'int g0/0.20', 'encapsulation dot1Q 20', 'ip address 192.168.20.1 255.255.255.0', 'end');
}

function solved() {
  const a = agence();
  vlansAndAccess(a.net);
  trunks(a.net);
  routerOnAStick(a.net);
  return a;
}

describe('listes de VLAN', () => {
  it('lit et écrit le format IOS', () => {
    expect(parseVlanList('10,20-22')).toEqual([10, 20, 21, 22]);
    expect(parseVlanList('10,,20')).toBeNull();
    expect(parseVlanList('5000')).toBeNull();
    expect(formatVlanList([22, 1, 10, 20, 21])).toBe('1,10,20-22');
  });
});

describe('VLAN sur un switch', () => {
  it('création, nom, show vlan brief, mode (config-vlan)', () => {
    const { net } = agence();
    const { t, run } = cli(net, 'SW1');
    run('en', 'conf t');
    run('vlan 10');
    expect(t.prompt()).toBe('Switch(config-vlan)#');
    run('name ADMIN', 'exit');
    expect(t.prompt()).toBe('Switch(config)#');
    run('int fa0/1', 'switchport mode access');
    expect(run('switchport access vlan 30')).toContain('% Access VLAN does not exist. Creating vlan 30');
    run('int g0/2', 'switchport mode trunk', 'end');
    const out = run('show vlan brief');
    expect(out).toContain('VLAN Name                             Status    Ports');
    expect(out).toMatch(/^10   ADMIN +active\s*$/m);
    expect(out).toMatch(/^30   VLAN0030 +active    Fa0\/1$/m);
    expect(out).toMatch(/^1    default +active    Fa0\/2, Fa0\/3, Fa0\/4, Fa0\/5,$/m);
    expect(out).toContain('1002 fddi-default                     act/unsup');
    // Les trunks n'apparaissent pas dans show vlan brief.
    expect(out).toContain('Gi0/1');
    expect(out).not.toContain('Gi0/2');
  });

  it('VLAN 1 et VLAN réservés protégés ; plage étendue signalée', () => {
    const { net } = agence();
    const { run } = cli(net, 'SW1');
    run('en', 'conf t');
    expect(run('no vlan 1')).toContain('Default VLAN 1 may not be deleted.');
    expect(run('vlan 1', 'name X')).toContain('Default VLAN 1 may not have its name changed.');
    expect(run('vlan 1003')).toContain('réservés');
    expect(run('vlan 2000')).toContain('étendus');
  });

  it('une commande globale tapée en (config-vlan) ramène en (config)', () => {
    const { net } = agence();
    const { t, run } = cli(net, 'SW1');
    run('en', 'conf t', 'vlan 10', 'interface fa0/3');
    expect(t.prompt()).toBe('Switch(config-if)#');
    run('vlan 20');
    expect(t.prompt()).toBe('Switch(config-vlan)#');
    t.ctrlZ('');
    expect(t.prompt()).toBe('Switch#');
  });

  it('les VLAN restent après un redémarrage (vlan.dat), pas l\'affectation des ports non enregistrée', () => {
    const { net, sw1 } = agence();
    const { run } = cli(net, 'SW1');
    run('en', 'conf t', 'vlan 10', 'int fa0/1', 'switchport access vlan 10', 'end');
    reloadDevice(net, 'SW1');
    expect(sw1.vlans['10']).toBeDefined();
    expect(sw1.running.interfaces['FastEthernet0/1']!.accessVlan).toBeUndefined();
  });

  it('isolement : même réseau IP mais VLAN différents, le ping échoue et le diagnostic le dit', () => {
    const { net, sw1 } = agence();
    const pc2 = net.devices.PC2 as LaptopDevice;
    setPc(pc2, '192.168.10.13', '255.255.255.0', '192.168.10.1');
    cli(net, 'SW1').run('en', 'conf t', 'int fa0/2', 'switchport access vlan 20', 'end');
    expect(sw1.vlans['20']).toBeDefined();
    const r = echo(net, 'PC1', '192.168.10.13');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.device).toBe('SW1');
    expect(r.diag?.reason).toContain('VLAN 20');
    expect(r.diag?.hint).toContain('switchport access vlan 1');
    // Un broadcast de PC1 n'atteint plus PC2.
    const topo = analyze(net);
    const rx = sendFrame(topo, { device: 'PC1', iface: 'Ethernet' }, { srcMac: net.devices.PC1!.ports[0]!.mac, dstMac: BROADCAST });
    expect(rx.map((x) => x.device)).not.toContain('PC2');
  });

  it('table MAC par VLAN', () => {
    const { net, sw1 } = solved();
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
    const { run } = cli(net, 'SW1');
    const out = run('show mac address-table');
    expect(out).toMatch(/^ {2}10 {4}\S+ +DYNAMIC {5}Fa0\/1$/m);
    expect(sw1.macTable.every((e) => e.vlan === 10 || e.vlan === 20 || e.vlan === 1)).toBe(true);
  });
});

describe('trunk 802.1Q', () => {
  it('sans trunk (ports en dynamic auto des deux côtés), le VLAN 10 ne traverse pas', () => {
    const { net } = agence();
    vlansAndAccess(net);
    const r = pingOk(net, 'PC1', '192.168.10.12');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('SW1 Gi0/2');
    expect(r.diag?.reason).toContain('en accès dans le VLAN 1');
    expect(r.diag?.hint).toContain('switchport mode trunk');
  });

  it('trunk configuré d\'un seul côté : négocié par l\'autre (DTP), show interfaces trunk', () => {
    const { net } = agence();
    vlansAndAccess(net);
    cli(net, 'SW1').run('en', 'conf t', 'int g0/2', 'switchport mode trunk', 'end');
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
    expect(pingOk(net, 'PC2', '192.168.20.12').status).toBe('ok');
    const sh1 = cli(net, 'SW1').run('show interfaces trunk');
    expect(sh1).toMatch(/^Gi0\/2 +on +802\.1q +trunking +1$/m);
    expect(sh1).toMatch(/^Gi0\/2 +1-4094$/m);
    expect(sh1).toMatch(/^Gi0\/2 +1,10,20$/m);
    const sh2 = cli(net, 'SW2').run('show interfaces trunk');
    expect(sh2).toMatch(/^Gi0\/1 +auto +n-802\.1q +trunking +1$/m);
  });

  it('mode access face à un trunk : bloqué et expliqué', () => {
    const { net } = agence();
    vlansAndAccess(net);
    cli(net, 'SW1').run('en', 'conf t', 'int g0/2', 'switchport mode trunk', 'end');
    cli(net, 'SW2').run('en', 'conf t', 'int g0/1', 'switchport mode access', 'end');
    const st = [...analyze(net).links.values()].find((s) => s.warning);
    expect(st?.warning).toContain('SW2 Gi0/1 est en accès');
    const r = pingOk(net, 'PC1', '192.168.10.12');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('trames étiquetées VLAN 10');
    expect(r.diag?.hint).toContain('switchport mode trunk');
  });

  it('VLAN natif différent : avertissement, le VLAN natif est bloqué, les autres passent', () => {
    const { net } = agence();
    vlansAndAccess(net);
    trunks(net);
    cli(net, 'SW1').run('en', 'conf t', 'vlan 99', 'int g0/2', 'switchport trunk native vlan 99', 'end');
    cli(net, 'SW2').run('en', 'conf t', 'vlan 99', 'end');
    const topo = analyze(net);
    const l = Object.values(net.links).find((x) => x.a.device === 'SW1' && x.b.device === 'SW2')!;
    const st = topo.links.get(l.id)!;
    expect(st.mismatch).toEqual({ a: 99, b: 1 });
    expect(st.warning).toContain('VLAN natif');
    expect(st.vlans).not.toContain(1);
    expect(st.vlans).toContain(10);
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
    // Les deux côtés en VLAN natif 99 : plus d'avertissement.
    cli(net, 'SW2').run('en', 'conf t', 'int g0/1', 'switchport trunk native vlan 99', 'end');
    expect(analyze(net).links.get(l.id)!.warning).toBeUndefined();
  });

  it('VLAN non autorisé sur le trunk', () => {
    const { net } = solved();
    cli(net, 'SW1').run('en', 'conf t', 'int g0/2', 'switchport trunk allowed vlan 1,20', 'end');
    expect(cli(net, 'SW1').run('en', 'show running-config')).toContain(' switchport trunk allowed vlan 1,20\n switchport mode trunk');
    const r = pingOk(net, 'PC1', '192.168.10.12');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('n\'autorise pas le VLAN 10');
    expect(r.diag?.hint).toContain('allowed vlan add 10');
    cli(net, 'SW1').run('en', 'conf t', 'int g0/2', 'switchport trunk allowed vlan add 10', 'end');
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
    cli(net, 'SW1').run('en', 'conf t', 'int g0/2', 'switchport trunk allowed vlan remove 10', 'end');
    expect((net.devices.SW1 as SwitchDevice).running.interfaces['GigabitEthernet0/2']!.allowedVlans).toBe('1,20');
  });

  it('VLAN absent d\'un switch : les trames de ce VLAN sont jetées', () => {
    const { net, sw2 } = solved();
    cli(net, 'SW2').run('en', 'conf t', 'no vlan 10', 'end');
    expect(sw2.vlans['10']).toBeUndefined();
    const r = pingOk(net, 'PC1', '192.168.10.12');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.device).toBe('SW2');
    expect(r.diag?.reason).toMatch(/VLAN 10/);
  });

  it('switchport trunk encapsulation : n\'existe pas sur ce modèle, et c\'est dit', () => {
    const { net } = agence();
    const { run } = cli(net, 'SW1');
    run('en', 'conf t', 'int g0/1');
    expect(run('switchport trunk encapsulation dot1q')).toContain('ne gère que l\'encapsulation 802.1Q');
    expect(run('switchport port-security')).toContain('non gérée');
  });
});

describe('router-on-a-stick (sous-interfaces dot1Q)', () => {
  it('inter-VLAN : PC1 (VLAN 10) joint PC4 (VLAN 20, autre switch)', () => {
    const { net } = solved();
    const r = pingOk(net, 'PC1', '192.168.20.12');
    expect(r.status).toBe('ok');
    expect(r.hops).toBe(1);
    const t = new LaptopTerminal(net, 'PC1');
    const tr = text(t.submit('tracert 192.168.20.12'));
    expect(tr).toMatch(/1 +<1 ms +<1 ms +<1 ms {2}192\.168\.10\.1/);
    expect(tr).toMatch(/2 +1 ms +1 ms +1 ms {2}192\.168\.20\.12/);
  });

  it('invite (config-subif), show ip interface brief et running-config', () => {
    const { net } = agence();
    const { t, run } = cli(net, 'R1');
    run('en', 'conf t', 'int g0/0.10');
    expect(t.prompt()).toBe('Router(config-subif)#');
    expect(run('ip address 192.168.10.1 255.255.255.0')).toContain('% Configuring IP routing on a LAN subinterface is only allowed');
    run('encapsulation dot1Q 10', 'ip address 192.168.10.1 255.255.255.0', 'int g0/0.20');
    expect(run('encapsulation dot1Q 10')).toContain('same VID (10) is not permitted');
    run('end');
    const br = run('show ip interface brief');
    expect(br).toMatch(/^GigabitEthernet0\/0\.10 +192\.168\.10\.1 +YES manual administratively down down$/m);
    run('conf t', 'int g0/0', 'no shut', 'end');
    expect(run('show ip interface brief')).toMatch(/^GigabitEthernet0\/0\.10 +192\.168\.10\.1 +YES manual up +up$/m);
    expect(run('show running-config')).toContain('interface GigabitEthernet0/0.10\n encapsulation dot1Q 10\n ip address 192.168.10.1 255.255.255.0\n!');
    run('conf t', 'no interface g0/0.20', 'end');
    expect(run('show running-config')).not.toContain('GigabitEthernet0/0.20');
  });

  it('port du switch vers le routeur en accès : expliqué', () => {
    const { net } = solved();
    cli(net, 'SW1').run('en', 'conf t', 'int g0/1', 'switchport mode access', 'end');
    const r = pingOk(net, 'PC1', '192.168.10.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('SW1 Gi0/1 (vers R1) est en accès dans le VLAN 1');
    expect(r.diag?.hint).toContain('switchport mode trunk');
  });

  it('mauvais numéro d\'encapsulation : expliqué', () => {
    const { net } = solved();
    cli(net, 'R1').run('en', 'conf t', 'int g0/0.20', 'encapsulation dot1Q 21', 'end');
    const r = pingOk(net, 'PC2', '192.168.20.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('dot1Q 21');
    expect(r.diag?.reason).toContain('VLAN 20');
  });

  it('poste dans le mauvais VLAN : le diagnostic désigne son port', () => {
    const { net } = solved();
    cli(net, 'SW1').run('en', 'conf t', 'int fa0/1', 'switchport access vlan 20', 'end');
    const r = pingOk(net, 'PC1', '192.168.10.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('SW1 Fa0/1 est en accès dans le VLAN 20');
  });

  it('VLAN natif sur une sous-interface (encapsulation dot1Q 1 native)', () => {
    const { net } = solved();
    const pc5 = createDevice(net, 'laptop', 0, 0, { id: 'PC5', label: 'PC5' }) as LaptopDevice;
    link(net, pc5, 'Ethernet', net.devices.SW1!, 'FastEthernet0/5');
    setPc(pc5, '192.168.1.10', '255.255.255.0', '192.168.1.1');
    cli(net, 'R1').run('en', 'conf t', 'int g0/0.1', 'encapsulation dot1Q 1 native', 'ip address 192.168.1.1 255.255.255.0', 'end');
    expect(pingOk(net, 'PC5', '192.168.1.1').status).toBe('ok');
    expect(pingOk(net, 'PC5', '192.168.10.11').status).toBe('ok');
  });
});

describe('STP simplifié par VLAN', () => {
  it('deux liens en accès dans des VLAN différents ne forment pas de boucle', () => {
    const { net } = agence();
    vlansAndAccess(net);
    // Second câble entre les switchs : Gi0/2 de SW1 en VLAN 10, Fa0/24 en VLAN 20.
    link(net, net.devices.SW1!, 'FastEthernet0/24', net.devices.SW2!, 'FastEthernet0/24');
    for (const sw of ['SW1', 'SW2']) cli(net, sw).run('en', 'conf t', `int ${sw === 'SW1' ? 'g0/2' : 'g0/1'}`, 'switchport mode access', 'switchport access vlan 10', 'int fa0/24', 'switchport mode access', 'switchport access vlan 20', 'end');
    const topo = analyze(net);
    expect([...topo.links.values()].some((s) => s.blocked || s.loopVlans?.length)).toBe(false);
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
    expect(pingOk(net, 'PC2', '192.168.20.12').status).toBe('ok');
  });

  it('deux trunks parallèles : le second est bloqué, et le chemin bascule si le premier tombe', () => {
    const { net } = solved();
    const l2 = link(net, net.devices.SW1!, 'FastEthernet0/24', net.devices.SW2!, 'FastEthernet0/24');
    for (const sw of ['SW1', 'SW2']) cli(net, sw).run('en', 'conf t', 'int fa0/24', 'switchport mode trunk', 'end');
    expect(analyze(net).links.get(l2)!.blocked).toBe(true);
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
    cli(net, 'SW1').run('en', 'conf t', 'int g0/2', 'shutdown', 'end');
    expect(analyze(net).links.get(l2)!.blocked).toBe(false);
    expect(pingOk(net, 'PC1', '192.168.10.12').status).toBe('ok');
  });
});

describe('interfaces VLAN (SVI) de gestion', () => {
  it('SVI dans le VLAN 10 joignable depuis PC1 ; up/down selon les ports', () => {
    const { net } = solved();
    const { run } = cli(net, 'SW2');
    run('en', 'conf t', 'int vlan 10', 'ip address 192.168.10.3 255.255.255.0', 'end');
    expect(pingOk(net, 'PC1', '192.168.10.3').status).toBe('ok');
    run('conf t', 'int vlan 30', 'end');
    expect(run('show ip interface brief')).toMatch(/^Vlan30 +unassigned +YES unset +down +down$/m);
    run('conf t', 'vlan 30', 'end');
    expect(run('show ip interface brief')).toMatch(/^Vlan30 +unassigned +YES unset +up +up$/m); // transporté par le trunk vers SW1
  });
});

describe('sauvegarde', () => {
  it('export / import conserve VLAN, modes et sous-interfaces ; anciens fichiers acceptés', () => {
    const { net } = solved();
    const back = importNetwork(exportNetwork(net));
    if (typeof back === 'string') throw new Error(back);
    expect(pingOk(back, 'PC1', '192.168.20.12').status).toBe('ok');
    const old = JSON.parse(exportNetwork(net));
    delete old.devices.SW1.vlans;
    const imported = importNetwork(JSON.stringify(old));
    if (typeof imported === 'string') throw new Error(imported);
    expect((imported.devices.SW1 as SwitchDevice).vlans).toEqual({});
  });
});

describe('aide, complétion et abréviations des commandes VLAN', () => {
  it('?, Tab, sh vl br, variantes non gérées signalées', () => {
    const { net } = agence();
    const { t, run } = cli(net, 'SW1');
    expect(run('sh vl br')).toContain('VLAN Name');
    expect(run('show vlan')).toContain('show vlan brief');
    expect(run('show vlan id 10')).toContain('cette variante de show vlan ne l\'est pas');
    expect(run('show interfaces trunk')).toContain('Aucun port ne fonctionne en trunk');
    expect(run('show interfaces fa0/1 switchport')).toContain('cette variante ne l\'est pas');
    run('en', 'conf t', 'int fa0/1');
    const h = text(t.help('switchport ').lines);
    expect(h).toContain('access');
    expect(h).toContain('mode');
    expect(h).toContain('trunk');
    expect(h).not.toContain('LINE');
    expect(t.complete('switchport mo')).toBe('switchport mode ');
    expect(t.complete('sw mode tr')).toBe('sw mode trunk ');
    expect(text(t.help('switchport trunk allowed vlan ').lines)).toContain('WORD');
    run('sw mo tr', 'sw tr na vl 99');
    expect(run('do show running-config')).toContain(' switchport trunk native vlan 99\n switchport mode trunk');
  });

  it('routeur : encapsulation refusée sur l\'interface physique, aide en sous-interface', () => {
    const { net } = agence();
    const { t, run } = cli(net, 'R1');
    run('en', 'conf t', 'int g0/0');
    expect(run('encapsulation dot1Q 10')).toContain('sous-interface');
    run('int g0/0.10');
    expect(text(t.help('encapsulation dot1Q 10 ').lines)).toContain('native');
    expect(t.complete('enc')).toBe('encapsulation ');
  });
});
