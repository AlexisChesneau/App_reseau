// Bugs trouvés lors de la recette (test exigeant de toute l'appli) : un test par bug, pour qu'ils ne reviennent pas.

import { describe, expect, it } from 'vitest';
import type { Network } from '../src/engine';
import { labById, runChecks } from '../src/labs';
import { FIREWALL_SOLUTION } from '../src/labs/firewall';
import { agencesBase, solvedAgencesStatic as solvedAgencesStaticNet } from '../src/labs/routing';
import { FirewallTerminal, IosTerminal, LaptopTerminal, type OutLine, type Terminal } from '../src/terminal';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');
const run = (t: Terminal, ...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
const ios = (net: Network, id: string) => new IosTerminal({ net, deviceId: id });
const pc = (net: Network, id: string) => new LaptopTerminal(net, id);

describe('recette : pare-feu', () => {
  it('un ping raté avant la NAT ne bloque plus les pings une fois la NAT configurée (et le lab est validé)', () => {
    const lab = labById('pare-feu')!;
    const net = lab.setup().net;
    const before = FIREWALL_SOLUTION.slice(0, FIREWALL_SOLUTION.indexOf('object network LAN'));
    run(new FirewallTerminal(net, 'FW1'), ...before);
    // L'élève pingue avant d'avoir configuré la NAT : le retour échoue (normal).
    expect(run(pc(net, 'PC1'), 'ping -n 3 198.51.100.10')).not.toContain('octets=32');
    // Il ajoute la NAT et l'ACL : le ping doit passer, sans clear conn.
    run(new FirewallTerminal(net, 'FW1'), 'en', '', 'configure terminal',
      ...FIREWALL_SOLUTION.slice(FIREWALL_SOLUTION.indexOf('object network LAN')));
    expect(run(pc(net, 'PC1'), 'ping -n 3 198.51.100.10')).toContain('Réponse de 198.51.100.10 : octets=32');
    for (const r of runChecks(lab.checks({}), net)) expect(r, r.label).toMatchObject({ result: { ok: true } });
  });

  it('show conn n\'affiche plus une connexion créée avec une ancienne configuration', () => {
    const net = labById('pare-feu')!.setup().net;
    run(new FirewallTerminal(net, 'FW1'), ...FIREWALL_SOLUTION);
    run(pc(net, 'PC1'), 'ping -n 3 198.51.100.10');
    const fw = new FirewallTerminal(net, 'FW1');
    expect(run(fw, 'en', '', 'show conn')).toContain('1 in use');
    run(fw, 'conf t', 'no access-group OUTSIDE-IN in interface outside', 'end');
    expect(run(fw, 'show conn')).toContain('0 in use');
  });

  it('show interface (commande réelle non gérée) : le dire, pas « Incomplete command »', () => {
    const net = labById('pare-feu')!.setup().net;
    const out = run(new FirewallTerminal(net, 'FW1'), 'en', '', 'show interface');
    expect(out).toContain('non gérée');
    expect(out).not.toContain('Incomplete');
    // « show » seul reste incomplet, comme sur un vrai pare-feu.
    expect(run(new FirewallTerminal(net, 'FW1'), 'en', '', 'show')).toContain('Incomplete');
  });

  it('filtre « | grep » sur le pare-feu : signalé comme non géré', () => {
    const net = labById('pare-feu')!.setup().net;
    expect(run(new FirewallTerminal(net, 'FW1'), 'en', '', 'show running-config | grep route')).toContain('ne sont pas gérés');
  });
});

describe('recette : terminal IOS', () => {
  it('filtre « | include » : signalé comme non géré (pas « Invalid input »)', () => {
    const net = agencesBase();
    const t = ios(net, 'R1');
    const out = run(t, 'en', 'show running-config | include hostname');
    expect(out).toContain('ne sont pas gérés');
    expect(out).not.toContain('Invalid input');
    // Une commande fausse avant le « | » reste une erreur de saisie.
    expect(run(t, 'shwo run | include host')).toContain('Invalid input');
  });

  it('show running-config interface … : signalé comme non géré, y compris avec do', () => {
    const net = agencesBase();
    const t = ios(net, 'R1');
    expect(run(t, 'en', 'show running-config interface g0/1')).toContain('n\'est pas géré');
    expect(run(t, 'conf t', 'int g0/1', 'do sh run int g0/1')).toContain('n\'est pas géré');
    // show running-config seul fonctionne toujours, et Tab complète encore.
    expect(run(t, 'end', 'show running-config')).toContain('hostname R1');
    expect(t.complete('sh run')).toBe('sh running-config ');
  });
});

describe('recette : explications', () => {
  it('route statique configurée mais inactive (lien coupé) : l\'explication le dit, au lieu de « ajoutez une route »', () => {
    const net = agencesBase();
    run(ios(net, 'R1'), 'en', 'conf t', 'int g0/1', 'ip add 10.0.0.1 255.255.255.252', 'no shut', 'exit', 'ip route 192.168.30.0 255.255.255.0 10.0.0.2', 'end');
    // R2 G0/1 est encore éteint : le lien est down.
    const out = run(pc(net, 'PC1'), 'ping -n 2 192.168.30.11');
    expect(out).toContain('« ip route 192.168.30.0 255.255.255.0 10.0.0.2 » est bien configurée, mais inactive');
    expect(out).toContain('Gi0/1');
    expect(out).not.toContain('Ajoutez une route');
  });

  it('route statique vers une passerelle hors des réseaux du routeur : expliqué', () => {
    const net = agencesBase();
    run(ios(net, 'R1'), 'en', 'conf t', 'int g0/1', 'ip add 10.0.0.1 255.255.255.252', 'no shut', 'exit', 'ip route 192.168.30.0 255.255.255.0 10.9.9.9', 'end');
    run(ios(net, 'R2'), 'en', 'conf t', 'int g0/1', 'ip add 10.0.0.2 255.255.255.252', 'no shut', 'end');
    expect(run(pc(net, 'PC1'), 'ping -n 2 192.168.30.11')).toContain('la passerelle 10.9.9.9 n\'est dans aucun des réseaux de R1');
  });

  it('passerelle de route inexistante (10.0.0.3) : l\'indice vise la route, pas « l\'adresse de destination »', () => {
    const net = agencesBase();
    run(ios(net, 'R1'), 'en', 'conf t', 'int g0/1', 'ip add 10.0.0.1 255.255.255.252', 'no shut', 'exit', 'ip route 192.168.30.0 255.255.255.0 10.0.0.3', 'end');
    run(ios(net, 'R2'), 'en', 'conf t', 'int g0/1', 'ip add 10.0.0.2 255.255.255.252', 'no shut', 'end');
    const out = run(pc(net, 'PC1'), 'ping 192.168.30.11');
    expect(out).toContain('la passerelle d\'une route « ip route » de R1');
    expect(out).not.toContain('Vérifiez l\'adresse de destination');
  });

  it('ip helper-address vers une adresse qui n\'existe pas : l\'indice vise le relais, pas le routage', () => {
    const net = labById('dhcp')!.setup().net;
    run(ios(net, 'R1'), 'en', 'conf t', 'ip dhcp pool B', 'network 192.168.30.0 255.255.255.0', 'default-router 192.168.30.1', 'end');
    run(ios(net, 'R2'), 'en', 'conf t', 'int g0/0', 'ip helper-address 10.0.0.9', 'end');
    const out = run(pc(net, 'PC3'), 'ipconfig /renew');
    expect(out).toContain('Aucun équipement n\'a l\'adresse 10.0.0.9');
    expect(out).toContain('Vérifiez l\'adresse de ip helper-address sur R2');
    // Avec la bonne adresse, le bail est obtenu.
    run(ios(net, 'R2'), 'en', 'conf t', 'int g0/0', 'no ip helper-address 10.0.0.9', 'ip helper-address 10.0.0.1', 'end');
    expect(run(pc(net, 'PC3'), 'ipconfig /renew')).toMatch(/Adresse IPv4[ .]+: 192\.168\.30\.\d+/);
  });
});

describe('recette : corrections des labs, tapées telles qu\'affichées', () => {
  // Les lignes « ! … Entrée » signifient : appuyer sur Entrée ; les autres « ! » sont des commentaires.
  const typeCorrection = (labId: string) => {
    const lab = labById(labId)!;
    const { net, state } = lab.setup();
    const terms = new Map<string, Terminal>();
    // « SW1 et SW2 (mêmes commandes) » : le bloc se tape sur chacun.
    for (const block of lab.correction(state)) for (const id of block.title.split(/[ ,()]+/).filter((w) => net.devices[w])) {
      const d = net.devices[id]!;
      if (d.kind === 'laptop') continue;
      let t = terms.get(id);
      if (!t) {
        t = d.kind === 'firewall' ? new FirewallTerminal(net, id) : ios(net, id);
        terms.set(id, t);
      }
      for (const l of block.lines) {
        if (l.trim().startsWith('!')) {
          if (/Entrée/.test(l)) t.submit('');
          continue;
        }
        const out = t.submit(l);
        expect(out.filter((o) => o.kind === 'err').map((o) => o.text), `${id} « ${l} »`).toEqual([]);
        if (/\[startup-config\]\?/.test(t.prompt())) t.submit('');
      }
    }
    return runChecks(lab.checks(state), net);
  };

  it('pare-feu : la correction indique d\'appuyer sur Entrée au mot de passe, et elle est validée', () => {
    const lines = labById('pare-feu')!.correction({})[0]!.lines;
    expect(lines[1]).toContain('Password: appuyez simplement sur Entrée');
    for (const r of typeCorrection('pare-feu')) expect(r, r.label).toMatchObject({ result: { ok: true } });
  });

  it('ACL et SSH : le bloc SSH se tape à la suite du bloc ACL de R1 (le titre le dit), et tout est validé', () => {
    expect(labById('acl')!.correction({}).map((b) => b.title).join()).toContain('à la suite du bloc précédent');
    for (const r of typeCorrection('acl')) expect(r, r.label).toMatchObject({ result: { ok: true } });
  });

  for (const id of ['vlan', 'inter-vlan', 'agences', 'ospf', 'dhcp', 'nat']) {
    it(`${id} : la correction tapée telle qu'affichée est validée`, () => {
      for (const r of typeCorrection(id)) expect(r, r.label).toMatchObject({ result: { ok: true } });
    });
  }
});

describe('recette : boucle de routage', () => {
  it('port éteint côté destination + route par défaut : la boucle est expliquée avec sa cause', () => {
    const net = solvedAgencesStaticNet();
    run(ios(net, 'R2'), 'en', 'conf t', 'int g0/0', 'shutdown', 'end');
    const out = run(pc(net, 'PC1'), 'ping 192.168.30.11');
    expect(out).toContain('le paquet tourne en boucle');
    expect(out).toContain('Gi0/0 de R2, qui n\'est pas active (shutdown)');
    expect(out).toContain('Sur R2 : interface GigabitEthernet0/0, puis no shutdown.');
  });
});

describe('recette : commande globale tapée dans un sous-mode', () => {
  it('« ip dhcp pool », « ip route », « ip nat inside source » tapés en (config-if) sont acceptés comme sur IOS', async () => {
    const { createDevice, emptyNetwork } = await import('../src/engine');
    const net = emptyNetwork();
    const r = createDevice(net, 'router', 0, 0, { id: 'R1', label: 'R1' }) as import('../src/engine').RouterDevice;
    const t = ios(net, 'R1');
    const out = run(t, 'enable', 'configure terminal', 'interface g0/0', 'ip address 192.168.1.1 255.255.255.0',
      'ip dhcp pool LAN', 'network 192.168.1.0 255.255.255.0', 'default-router 192.168.1.1',
      'interface g0/1', 'ip route 0.0.0.0 0.0.0.0 10.0.0.2',
      'interface g0/1', 'ip nat inside source list 1 interface g0/1 overload', 'end');
    expect(out).not.toContain('Invalid input');
    expect(r.running.dhcpPools?.LAN).toMatchObject({ network: '192.168.1.0', defaultRouter: '192.168.1.1' });
    expect(r.running.routes).toEqual([expect.objectContaining({ network: '0.0.0.0', nextHop: '10.0.0.2' })]);
    expect(r.running.nat?.overload).toEqual([{ acl: '1', iface: 'GigabitEthernet0/1' }]);
    // Une vraie erreur reste signalée là où elle est (pas de repli si la commande n'existe pas non plus en global).
    const bad = run(t, 'configure terminal', 'interface g0/0', 'ip adress 1.1.1.1 255.0.0.0');
    expect(bad).toContain('% Invalid input detected at \'^\' marker.');
    expect(bad).toContain('Router(config-if)#ip adress');
  });
});
