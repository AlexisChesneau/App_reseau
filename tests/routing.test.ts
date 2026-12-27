// Étape 3 : routes statiques, route par défaut, OSPF aire 0 — réseau de référence agences A/B.

import { describe, expect, it } from 'vitest';
import { analyze, computeOspf, echo, routingTable, traceroute, type IosDevice, type Network } from '../src/engine';
import { agencesBase } from '../src/labs/routing';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function cli(net: Network, id: string) {
  const t = new IosTerminal({ net, deviceId: id });
  const run = (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
  return { t, run };
}

function pingOk(net: Network, from: string, to: string) {
  let r = echo(net, from, to);
  for (let i = 0; i < 3 && r.status !== 'ok'; i++) r = echo(net, from, to);
  return r;
}

/** Agences A et B avec le lien 10.0.0.0/30 configuré, sans aucune route. */
function linked() {
  const net = agencesBase();
  cli(net, 'R1').run('en', 'conf t', 'int g0/1', 'ip address 10.0.0.1 255.255.255.252', 'no shut', 'end');
  cli(net, 'R2').run('en', 'conf t', 'int g0/1', 'ip address 10.0.0.2 255.255.255.252', 'no shut', 'end');
  return net;
}

describe('réseau de référence', () => {
  it('le laptop du VLAN 10 joint le VLAN 20 sans routage supplémentaire', () => {
    const net = linked();
    expect(pingOk(net, 'PC1', '192.168.20.11').status).toBe('ok');
  });

  it('sans route : R1 ne connaît pas l\'agence B, et l\'appli propose la commande', () => {
    const net = linked();
    const r = pingOk(net, 'PC1', '192.168.30.11');
    expect(r.status).toBe('unreachable');
    expect(r.diag?.device).toBe('R1');
    expect(r.diag?.reason).toContain('R1 n\'a aucune route vers 192.168.30.11');
    expect(r.diag?.reason).toContain('réseau 192.168.30.0/24, côté PC3');
    expect(r.diag?.hint).toContain('ip route 192.168.30.0 255.255.255.0 10.0.0.2');
  });

  it('route sur R1 seulement : le ping échoue AU RETOUR et l\'appli dit pourquoi', () => {
    const net = linked();
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'end');
    const r = pingOk(net, 'PC1', '192.168.30.11');
    expect(r.status).toBe('timeout');
    expect(r.direction).toBe('retour');
    expect(r.diag?.device).toBe('R2');
    expect(r.diag?.reason).toContain('Aller OK jusqu\'à PC3');
    expect(r.diag?.reason).toContain('R2 n\'a aucune route vers 192.168.10.11');
    expect(r.diag?.hint).toContain('ip route 192.168.10.0 255.255.255.0 10.0.0.1');
    const t = new LaptopTerminal(net, 'PC1');
    const out = text(t.submit('ping 192.168.30.11'));
    expect(out).toContain('Délai d\'attente de la demande dépassé');
    expect(out).toContain('Blocage au retour — R2');
  });

  it('avec la route retour (route par défaut sur R2) : tout passe, tracert en 3 sauts', () => {
    const net = linked();
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'end');
    cli(net, 'R2').run('en', 'conf t', 'ip route 0.0.0.0 0.0.0.0 10.0.0.1', 'end');
    expect(pingOk(net, 'PC1', '192.168.30.11').status).toBe('ok');
    expect(pingOk(net, 'PC2', '192.168.30.11').status).toBe('ok');
    expect(pingOk(net, 'PC3', '192.168.10.11').status).toBe('ok');
    const hops = traceroute(net, 'PC1', '192.168.30.11');
    expect(hops.map((h) => h.probes.find((p) => p.from)?.from)).toEqual(['192.168.10.1', '10.0.0.2', '192.168.30.11']);
  });
});

describe('show ip route', () => {
  it('codes, groupes par réseau, L, S, S* et passerelle de dernier recours', () => {
    const net = linked();
    const { run } = cli(net, 'R2');
    run('en', 'conf t', 'ip route 0.0.0.0 0.0.0.0 10.0.0.1', 'ip route 192.168.10.0 255.255.255.0 10.0.0.1', 'end');
    const out = run('show ip route');
    expect(out).toContain('Codes: L - local, C - connected, S - static');
    expect(out).toContain('Gateway of last resort is 10.0.0.1 to network 0.0.0.0');
    expect(out).toContain('      10.0.0.0/8 is variably subnetted, 2 subnets, 2 masks');
    expect(out).toContain('C        10.0.0.0/30 is directly connected, GigabitEthernet0/1');
    expect(out).toContain('L        10.0.0.2/32 is directly connected, GigabitEthernet0/1');
    expect(out).toContain('S     192.168.10.0/24 [1/0] via 10.0.0.1');
    expect(out).toContain('S*    0.0.0.0/0 [1/0] via 10.0.0.1');
    expect(run('show ip route static')).not.toContain('C        ');
    expect(run('show running-config')).toContain('ip route 0.0.0.0 0.0.0.0 10.0.0.1\nip route 192.168.10.0 255.255.255.0 10.0.0.1\n!');
  });

  it('show ip route est refusé sur un switch L2, et c\'est dit', () => {
    const net = linked();
    expect(cli(net, 'SW1').run('en', 'show ip route')).toContain('Switch de niveau 2');
  });
});

describe('routes statiques', () => {
  it('route par interface de sortie : fonctionne grâce au proxy ARP du routeur voisin', () => {
    const net = linked();
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 g0/1', 'end');
    cli(net, 'R2').run('en', 'conf t', 'ip route 192.168.0.0 255.255.0.0 10.0.0.1', 'end');
    expect(pingOk(net, 'PC1', '192.168.30.11').status).toBe('ok');
    expect(cli(net, 'R1').run('show ip route')).toContain('S     192.168.30.0/24 is directly connected, GigabitEthernet0/1');
  });

  it('une route dont la passerelle est injoignable n\'est pas installée', () => {
    const net = linked();
    const r1 = net.devices.R1 as IosDevice;
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 172.16.0.1', 'end');
    expect(routingTable(analyze(net), r1).some((r) => r.type === 'S')).toBe(false);
    // Elle apparaît dès que la passerelle devient joignable (résolution récursive).
    cli(net, 'R1').run('en', 'conf t', 'ip route 172.16.0.0 255.255.0.0 10.0.0.2', 'end');
    const s = routingTable(analyze(net), r1).find((r) => r.network === '192.168.30.0');
    expect(s?.via).toBe('10.0.0.2');
  });

  it('la route disparaît quand l\'interface de sortie tombe', () => {
    const net = linked();
    const r1 = net.devices.R1 as IosDevice;
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'int g0/1', 'shutdown', 'end');
    expect(routingTable(analyze(net), r1).some((r) => r.type === 'S')).toBe(false);
  });

  it('boucle de routage : le TTL s\'épuise et c\'est expliqué', () => {
    const net = linked();
    cli(net, 'R1').run('en', 'conf t', 'ip route 0.0.0.0 0.0.0.0 10.0.0.2', 'end');
    cli(net, 'R2').run('en', 'conf t', 'ip route 0.0.0.0 0.0.0.0 10.0.0.1', 'end');
    const r = pingOk(net, 'PC1', '8.8.8.8');
    expect(r.status).toBe('ttl-exceeded');
    expect(r.diag?.hint).toContain('boucle de routage');
  });

  it('erreurs IOS : masque incohérent, passerelle = ce routeur, suppression inexistante', () => {
    const net = linked();
    const { run } = cli(net, 'R1');
    run('en', 'conf t');
    expect(run('ip route 192.168.30.5 255.255.255.0 10.0.0.2')).toContain('%Inconsistent address and mask');
    expect(run('ip route 192.168.30.0 255.255.255.0 10.0.0.1')).toContain('%Invalid next hop address (it\'s this router)');
    expect(run('no ip route 1.0.0.0 255.0.0.0 10.0.0.2')).toContain('%No matching route to delete');
    run('ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'no ip route 192.168.30.0 255.255.255.0');
    expect((net.devices.R1 as IosDevice).running.routes).toBeUndefined();
  });

  it('route statique flottante (distance 120) : utilisée seulement si OSPF ne fournit rien', () => {
    const net = linked();
    for (const r of ['R1', 'R2']) cli(net, r).run('en', 'conf t', 'router ospf 1', 'network 10.0.0.0 0.0.0.3 area 0', 'network 192.168.0.0 0.0.255.255 area 0', 'end');
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2 120', 'end');
    const r1 = net.devices.R1 as IosDevice;
    expect(routingTable(analyze(net), r1).find((r) => r.network === '192.168.30.0')?.type).toBe('O');
    cli(net, 'R2').run('en', 'conf t', 'no router ospf 1', 'end');
    expect(routingTable(analyze(net), r1).find((r) => r.network === '192.168.30.0')?.type).toBe('S');
  });
});

describe('OSPF aire 0', () => {
  const ospfBoth = (net: Network) => {
    const a = cli(net, 'R1');
    const out = a.run('en', 'conf t', 'router ospf 1');
    expect(a.t.prompt()).toBe('R1(config-router)#');
    a.run('network 10.0.0.0 0.0.0.3 area 0', 'network 192.168.10.0 0.0.0.255 area 0', 'network 192.168.20.0 0.0.0.255 area 0', 'end');
    const b = cli(net, 'R2');
    const logB = b.run('en', 'conf t', 'router ospf 1', 'network 10.0.0.0 0.0.0.3 area 0', 'network 192.168.30.0 0.0.0.255 area 0', 'end');
    return { out, logB };
  };

  it('voisins FULL, routes O, ping entre agences, message ADJCHG', () => {
    const net = linked();
    const { logB } = ospfBoth(net);
    expect(logB).toContain('%OSPF-5-ADJCHG: Process 1, Nbr 192.168.20.1 on GigabitEthernet0/1 from LOADING to FULL, Loading Done');
    const nb = cli(net, 'R1').run('show ip ospf neighbor');
    expect(nb).toContain('Neighbor ID     Pri   State           Dead Time   Address         Interface');
    expect(nb).toMatch(/192\.168\.30\.1 +1 {3}FULL\/DR +00:00:3\d +10\.0\.0\.2 +GigabitEthernet0\/1/);
    expect(cli(net, 'R2').run('show ip ospf neighbor')).toContain('FULL/BDR');
    expect(cli(net, 'R1').run('show ip route')).toMatch(/O {5}192\.168\.30\.0\/24 \[110\/2\] via 10\.0\.0\.2, \d\d:\d\d:\d\d, GigabitEthernet0\/1/);
    expect(pingOk(net, 'PC1', '192.168.30.11').status).toBe('ok');
    expect(pingOk(net, 'PC3', '192.168.20.11').status).toBe('ok');
    expect(cli(net, 'R1').run('en', 'show running-config')).toContain('router ospf 1\n network 10.0.0.0 0.0.0.3 area 0\n');
  });

  it('router-id configuré, et message IOS quand il change', () => {
    const net = linked();
    ospfBoth(net);
    const out = cli(net, 'R1').run('en', 'conf t', 'router ospf 1', 'router-id 1.1.1.1', 'end');
    expect(out).toContain('clear ip ospf process');
    expect(computeOspf(analyze(net)).rids.get('R1')).toBe('1.1.1.1');
    expect(cli(net, 'R2').run('show ip ospf neighbor')).toContain('1.1.1.1');
  });

  it('lien sans commande network côté R2 : pas de voisin, et le diagnostic le dit', () => {
    const net = linked();
    cli(net, 'R1').run('en', 'conf t', 'router ospf 1', 'network 0.0.0.0 255.255.255.255 area 0', 'end');
    cli(net, 'R2').run('en', 'conf t', 'router ospf 1', 'network 192.168.30.0 0.0.0.255 area 0', 'end');
    expect(cli(net, 'R1').run('show ip ospf neighbor')).toContain('Aucun voisin OSPF');
    const r = pingOk(net, 'PC1', '192.168.30.11');
    expect(r.status).toBe('unreachable');
    expect(r.diag?.reason).toContain('n\'active pas OSPF sur GigabitEthernet0/1');
    expect(r.diag?.hint).toContain('network 10.0.0.0');
  });

  it('interface passive : pas de voisin sur ce lien', () => {
    const net = linked();
    ospfBoth(net);
    cli(net, 'R2').run('en', 'conf t', 'router ospf 1', 'passive-interface g0/1', 'end');
    expect(computeOspf(analyze(net)).neighbors.get('R1')).toEqual([]);
    expect(pingOk(net, 'PC1', '192.168.30.11').diag?.reason).toContain('passive');
  });

  it('router-id identique : voisinage refusé', () => {
    const net = linked();
    ospfBoth(net);
    for (const r of ['R1', 'R2']) cli(net, r).run('en', 'conf t', 'router ospf 1', 'router-id 9.9.9.9', 'end');
    expect(pingOk(net, 'PC1', '192.168.30.11').diag?.reason).toContain('Router ID identique');
  });

  it('le lien tombe : voisin perdu (message), routes O retirées', () => {
    const net = linked();
    ospfBoth(net);
    const out = cli(net, 'R1').run('en', 'conf t', 'int g0/1', 'shutdown', 'end');
    expect(out).toContain('from FULL to DOWN, Neighbor Down: Interface down or detached');
    expect(routingTable(analyze(net), net.devices.R1 as IosDevice).some((r) => r.type === 'O')).toBe(false);
  });

  it('seule l\'aire 0 et un seul processus : c\'est dit clairement', () => {
    const net = linked();
    const { run } = cli(net, 'R1');
    run('en', 'conf t', 'router ospf 1');
    expect(run('network 10.0.0.0 0.0.0.3 area 1')).toContain('Seule l\'aire 0');
    run('exit');
    expect(run('router ospf 2')).toContain('un seul processus OSPF');
    expect(run('router rip')).toContain('Seul OSPF');
    run('router ospf 1');
    expect(run('default-information originate')).toContain('non gérée');
  });

  it('statique prioritaire sur OSPF (distance 1 contre 110)', () => {
    const net = linked();
    ospfBoth(net);
    cli(net, 'R1').run('en', 'conf t', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'end');
    expect(routingTable(analyze(net), net.devices.R1 as IosDevice).find((r) => r.network === '192.168.30.0')?.type).toBe('S');
  });
});
