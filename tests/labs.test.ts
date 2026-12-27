import { describe, expect, it } from 'vitest';
import { addLink, type IosDevice, type LaptopDevice, type Network } from '../src/engine';
import { LABS, labById, runChecks } from '../src/labs';
import { solvedLan } from '../src/labs/lan';
import { IosTerminal } from '../src/terminal';

const allOk = (net: Network, id: string, state = {}) => runChecks(labById(id)!.checks(state), net).every((c) => c.result.ok);

function cli(net: Network, id: string, cmds: string[]) {
  const t = new IosTerminal({ net, deviceId: id });
  for (const c of cmds) t.submit(c);
}

describe('labs', () => {
  it('chaque lab a consigne, adressage, indices, vérifications et correction', () => {
    for (const lab of LABS) {
      const { state } = lab.setup(() => 0);
      expect(lab.consigne.length).toBeGreaterThan(0);
      expect(lab.adressage.length).toBeGreaterThan(0);
      expect(lab.indices.length).toBeGreaterThan(0);
      expect(lab.checks(state).length).toBeGreaterThan(0);
      expect(lab.correction(state).length).toBeGreaterThan(0);
    }
  });

  it('LAN : au départ rien ne passe', () => {
    const { net } = labById('lan')!.setup();
    const res = runChecks(labById('lan')!.checks({}), net);
    expect(res.some((r) => r.result.ok)).toBe(false);
    expect(res.find((r) => r.label === 'PC1 est relié à SW1')?.result.detail).toContain('Relier');
  });

  it('LAN : la solution de référence est acceptée', () => {
    expect(allOk(solvedLan(), 'lan')).toBe(true);
  });

  it('LAN : une autre solution qui marche est acceptée (autres ports, saisie au terminal)', () => {
    const { net } = labById('lan')!.setup();
    addLink(net, { device: 'PC1', port: 'Ethernet' }, { device: 'SW1', port: 'FastEthernet0/7' });
    addLink(net, { device: 'PC2', port: 'Ethernet' }, { device: 'SW1', port: 'FastEthernet0/20' });
    addLink(net, { device: 'SW1', port: 'FastEthernet0/24' }, { device: 'R1', port: 'GigabitEthernet0/2' });
    cli(net, 'R1', ['en', 'conf t', 'hostname R1', 'int g0/2', 'desc Mon LAN', 'ip add 192.168.10.1 255.255.255.0', 'no shut', 'end', 'wr']);
    cli(net, 'SW1', ['en', 'conf t', 'hostname SW1', 'int vlan 1', 'ip add 192.168.10.2 255.255.255.0', 'no shut', 'end', 'copy run start', '']);
    (net.devices.PC1 as LaptopDevice).ipConfig = { mode: 'static', ip: '192.168.10.11', mask: '255.255.255.0', gateway: '192.168.10.1' };
    (net.devices.PC2 as LaptopDevice).ipConfig = { mode: 'static', ip: '192.168.10.12', mask: '255.255.255.0', gateway: '192.168.10.1' };
    const res = runChecks(labById('lan')!.checks({}), net);
    expect(res.filter((r) => !r.result.ok)).toEqual([]);
  });

  it('LAN : config non enregistrée signalée', () => {
    const net = solvedLan();
    (net.devices.R1 as IosDevice).running.hostname = 'R1';
    (net.devices.R1 as IosDevice).running.interfaces['GigabitEthernet0/1']!.description = 'x';
    const res = runChecks(labById('lan')!.checks({}), net);
    expect(res.find((r) => !r.result.ok)?.result.detail).toContain('copy running-config startup-config');
  });

  it('la vérification ne modifie pas le réseau de l\'élève', () => {
    const net = solvedLan();
    const before = JSON.stringify(net);
    runChecks(labById('lan')!.checks({}), net);
    expect(JSON.stringify(net)).toBe(before);
  });

  it('dépannage : 2 pannes tirées, détectées, puis réparées', () => {
    const lab = labById('depannage-lan')!;
    const seeds = [0, 0.3, 0.6, 0.99];
    for (const a of seeds) {
      for (const b of seeds) {
        const vals = [a, b];
        const { net, state } = lab.setup(() => vals.shift() ?? 0);
        expect(state.faults).toHaveLength(2);
        expect(new Set(state.faults).size).toBe(2);
        expect(allOk(net, lab.id, state)).toBe(false);
        // Réparation
        const pc1 = net.devices.PC1 as LaptopDevice;
        const pc2 = net.devices.PC2 as LaptopDevice;
        pc1.ipConfig.gateway = '192.168.10.1';
        pc2.ipConfig.mask = '255.255.255.0';
        cli(net, 'R1', ['en', 'conf t', 'int g0/0', 'no shut', 'end', 'wr']);
        cli(net, 'SW1', ['en', 'conf t', 'int fa0/2', 'no shut', 'end', 'wr']);
        expect(allOk(net, lab.id, state)).toBe(true);
        expect(lab.correction(state)).toHaveLength(2);
      }
    }
  });

  it('dépannage : la panne survit au redémarrage', () => {
    const lab = labById('depannage-lan')!;
    const vals = [0.6, 0.99]; // port-routeur puis port-switch
    const { net, state } = lab.setup(() => vals.shift() ?? 0);
    expect(state.faults).toEqual(['port-routeur', 'port-switch']);
    cli(net, 'R1', ['en', 'reload', '']);
    expect((net.devices.R1 as IosDevice).running.interfaces['GigabitEthernet0/0']!.shutdown).toBe(true);
  });
});

describe('labs de l\'étape 2', () => {
  /** Tape les lignes d'une section de correction dans le terminal de l'équipement. */
  const typeCorrection = (net: Network, labId: string, title: string, device: string) => {
    const sec = labById(labId)!.correction({}).find((c) => c.title === title)!;
    cli(net, device, [...sec.lines, '']);
  };

  it('VLAN : au départ, non validé ; la correction tapée au terminal valide tout', () => {
    const lab = labById('vlan')!;
    const { net } = lab.setup();
    expect(runChecks(lab.checks({}), net).every((c) => c.result.ok)).toBe(false);
    typeCorrection(net, 'vlan', 'SW1 et SW2 (mêmes commandes)', 'SW1');
    typeCorrection(net, 'vlan', 'SW1 et SW2 (mêmes commandes)', 'SW2');
    const res = runChecks(lab.checks({}), net);
    expect(res.filter((r) => !r.result.ok)).toEqual([]);
  });

  it('VLAN : tous les ports en VLAN 1 → la séparation n\'est pas validée', () => {
    const lab = labById('vlan')!;
    const { net } = lab.setup();
    cli(net, 'SW1', ['en', 'conf t', 'vlan 99', 'int g0/1', 'sw mode trunk', 'sw trunk native vlan 99', 'end', 'wr']);
    cli(net, 'SW2', ['en', 'conf t', 'vlan 99', 'int g0/1', 'sw mode trunk', 'sw trunk native vlan 99', 'end', 'wr']);
    const res = runChecks(lab.checks({}), net);
    const iso = res.find((r) => r.label.startsWith('Les VLAN 10 et 20 sont séparés'))!;
    expect(iso.result.ok).toBe(false);
    expect(iso.result.detail).toContain('même VLAN');
  });

  it('VLAN : VLAN natif différent → le point « trunk » l\'explique', () => {
    const lab = labById('vlan')!;
    const { net } = lab.setup();
    typeCorrection(net, 'vlan', 'SW1 et SW2 (mêmes commandes)', 'SW1');
    typeCorrection(net, 'vlan', 'SW1 et SW2 (mêmes commandes)', 'SW2');
    cli(net, 'SW2', ['en', 'conf t', 'int g0/1', 'no switchport trunk native vlan', 'end', 'wr']);
    const tr = runChecks(lab.checks({}), net).find((r) => r.label.includes('trunk 802.1Q'))!;
    expect(tr.result.ok).toBe(false);
    expect(tr.result.detail).toContain('VLAN natif 99 côté SW1, 1 côté SW2');
  });

  it('Inter-VLAN : la correction valide ; une solution à deux câbles aussi', () => {
    const lab = labById('inter-vlan')!;
    const a = lab.setup().net;
    typeCorrection(a, 'inter-vlan', 'SW1', 'SW1');
    typeCorrection(a, 'inter-vlan', 'R1', 'R1');
    expect(runChecks(lab.checks({}), a).filter((r) => !r.result.ok)).toEqual([]);

    const b = lab.setup().net;
    addLink(b, { device: 'R1', port: 'GigabitEthernet0/1' }, { device: 'SW1', port: 'FastEthernet0/24' });
    cli(b, 'SW1', ['en', 'conf t', 'int fa0/1', 'sw acc vlan 10', 'int g0/1', 'sw mode acc', 'sw acc vlan 10', 'int fa0/2', 'sw acc vlan 20', 'int fa0/24', 'sw acc vlan 20', 'end', 'wr']);
    cli(b, 'R1', ['en', 'conf t', 'int g0/0', 'ip add 192.168.10.1 255.255.255.0', 'no shut', 'int g0/1', 'ip add 192.168.20.1 255.255.255.0', 'no shut', 'end', 'wr']);
    expect(runChecks(lab.checks({}), b).filter((r) => !r.result.ok)).toEqual([]);
  });

  it('Dépannage VLAN : réseau de référence valide, chaque panne casse au moins un point', async () => {
    const { solvedAgence, VLAN_FAULT_IDS } = await import('../src/labs/vlan');
    const lab = labById('depannage-vlan')!;
    expect(runChecks(lab.checks({}), solvedAgence()).filter((r) => !r.result.ok)).toEqual([]);
    for (let i = 0; i < VLAN_FAULT_IDS.length; i++) {
      // rng choisissant la panne i puis la première restante
      const seq = [(i + 0.5) / VLAN_FAULT_IDS.length, 0];
      const { net, state } = lab.setup(() => seq.shift() ?? 0);
      expect(state.faults?.[0]).toBe(VLAN_FAULT_IDS[i]);
      const res = runChecks(lab.checks(state), net);
      expect(res.some((r) => !r.result.ok)).toBe(true);
      expect(lab.correction(state).map((c) => c.lines.join(' ')).join(' ')).toContain('Correction');
    }
  });

  it('Dépannage VLAN : les pannes « VLAN du port » et « trunk » réparées au terminal', () => {
    const lab = labById('depannage-vlan')!;
    const seq = [0, 0]; // vlan-port puis trunk-mode
    const { net, state } = lab.setup(() => seq.shift() ?? 0);
    expect(state.faults).toEqual(['vlan-port', 'trunk-mode']);
    const before = runChecks(lab.checks(state), net);
    expect(before.find((r) => r.label.startsWith('PC3 joint'))!.result.detail).toContain('SW2');
    cli(net, 'SW2', ['en', 'conf t', 'int fa0/1', 'sw acc vlan 10', 'int g0/1', 'sw mode trunk', 'end', 'copy run start', '']);
    expect(runChecks(lab.checks(state), net).filter((r) => !r.result.ok)).toEqual([]);
  });
});

describe('labs de l\'étape 3', () => {
  const typeAll = (net: Network, labId: string, devices: string[]) => {
    for (const d of devices) cli(net, d, [...labById(labId)!.correction({}).find((c) => c.title === d)!.lines, '']);
  };

  it('Agences A/B : la correction valide ; avant la route retour, le point PC1→PC3 explique', () => {
    const lab = labById('agences')!;
    const { net } = lab.setup();
    cli(net, 'R1', [...lab.correction({})[0]!.lines, '']);
    // Lien configuré côté R2, mais pas encore de route retour.
    cli(net, 'R2', lab.correction({})[1]!.lines.filter((l) => !l.startsWith('ip route')));
    const mid = runChecks(lab.checks({}), net).find((r) => r.label.startsWith('PC1 (agence A) joint PC3'))!;
    expect(mid.result.ok).toBe(false);
    expect(mid.result.detail).toContain('R2 n\'a aucune route vers 192.168.10.11');
    typeAll(net, 'agences', ['R2']);
    expect(runChecks(lab.checks({}), net).filter((r) => !r.result.ok)).toEqual([]);
  });

  it('OSPF : la correction valide ; des routes statiques à la place sont refusées pour ce lab', () => {
    const lab = labById('ospf')!;
    const a = lab.setup().net;
    typeAll(a, 'ospf', ['R1', 'R2']);
    expect(runChecks(lab.checks({}), a).filter((r) => !r.result.ok)).toEqual([]);
    const b = lab.setup().net;
    typeAll(b, 'agences', ['R1', 'R2']);
    const res = runChecks(lab.checks({}), b);
    expect(res.find((r) => r.label.includes('voisins OSPF'))!.result.ok).toBe(false);
    expect(res.find((r) => r.label.includes('apprend'))!.result.detail).toBeDefined();
  });

  it('Dépannage routage : référence valide, chaque panne casse au moins un point', async () => {
    const { solvedAgencesStatic, ROUTING_FAULT_IDS } = await import('../src/labs/routing');
    const lab = labById('depannage-routage')!;
    expect(runChecks(lab.checks({}), solvedAgencesStatic()).filter((r) => !r.result.ok)).toEqual([]);
    for (let i = 0; i < ROUTING_FAULT_IDS.length; i++) {
      const seq = [(i + 0.5) / ROUTING_FAULT_IDS.length, 0];
      const { net, state } = lab.setup(() => seq.shift() ?? 0);
      expect(state.faults?.[0]).toBe(ROUTING_FAULT_IDS[i]);
      expect(runChecks(lab.checks(state), net).some((r) => !r.result.ok)).toBe(true);
    }
  });

  it('Dépannage routage : « route retour » + « lien éteint » réparés au terminal', () => {
    const lab = labById('depannage-routage')!;
    const seq = [0, 0.5]; // route-retour, puis lien-eteint (index 3 sur les 7 restantes)
    const { net, state } = lab.setup(() => seq.shift() ?? 0);
    expect(state.faults).toEqual(['route-retour', 'lien-eteint']);
    cli(net, 'R2', ['en', 'conf t', 'int g0/1', 'no shut', 'exit', 'ip route 0.0.0.0 0.0.0.0 10.0.0.1', 'end', 'wr']);
    expect(runChecks(lab.checks(state), net).filter((r) => !r.result.ok)).toEqual([]);
  });
});
