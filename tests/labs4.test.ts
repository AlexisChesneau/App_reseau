// Labs de l'étape 4 : la correction tapée au terminal valide tous les points ; le départ n'en valide aucun d'essentiel.

import { describe, expect, it } from 'vitest';
import type { LaptopDevice, Network } from '../src/engine';
import { labById, runChecks } from '../src/labs';
import { IosTerminal, LaptopTerminal } from '../src/terminal';

function type(net: Network, id: string, lines: string[]) {
  const t = new IosTerminal({ net, deviceId: id });
  for (const l of lines) t.submit(l);
  return t;
}

const failing = (labId: string, net: Network) => runChecks(labById(labId)!.checks({}), net).filter((r) => !r.result.ok);
const section = (labId: string, title: string) => labById(labId)!.correction({}).find((c) => c.title.startsWith(title))!.lines;

describe('labs étape 4', () => {
  it('DHCP : au départ APIPA ; la correction valide tout', () => {
    const { net } = labById('dhcp')!.setup();
    expect((net.devices.PC1 as LaptopDevice).ipConfig.ip).toMatch(/^169\.254\./);
    const before = failing('dhcp', net);
    expect(before.find((r) => r.label.startsWith('PC1'))?.result.detail).toContain('ni pool DHCP');
    type(net, 'R1', [...section('dhcp', 'R1'), '']);
    // Sans relais, PC3 n'obtient rien
    expect(failing('dhcp', net).find((r) => r.label.startsWith('PC3'))?.result.detail).toContain('ni pool DHCP pour ce réseau, ni ip helper-address');
    type(net, 'R2', [...section('dhcp', 'R2'), '']);
    expect(failing('dhcp', net)).toEqual([]);
    // Et au terminal du laptop : ipconfig /renew donne bien l'adresse
    const t = new LaptopTerminal(net, 'PC3');
    t.submit('ipconfig /renew');
    expect((net.devices.PC3 as LaptopDevice).ipConfig.ip).toBe('192.168.30.11');
  });

  it('DHCP : un pool sur R2 au lieu du relais est refusé', () => {
    const { net } = labById('dhcp')!.setup();
    type(net, 'R1', [...section('dhcp', 'R1'), '']);
    type(net, 'R2', ['en', 'conf t', 'ip dhcp excluded-address 192.168.30.1 192.168.30.10', 'ip dhcp pool B', 'network 192.168.30.0 255.255.255.0', 'default-router 192.168.30.1', 'end', 'wr']);
    const f = failing('dhcp', net);
    expect(f.map((r) => r.label)).toEqual(['R2 n\'est pas serveur DHCP (il relaie vers R1)']);
  });

  it('ACL et SSH : au départ tout passe ; la correction valide tout', () => {
    const { net } = labById('acl')!.setup();
    const before = failing('acl', net);
    expect(before.find((r) => r.label.startsWith('PC2 (VLAN 20) ne joint pas'))?.result.detail).toContain('aucune ACL');
    type(net, 'R2', [...section('acl', 'R2'), '']);
    type(net, 'R1', [...section('acl', 'R1 (ACL'), ...section('acl', 'R1 (SSH'), '']);
    expect(failing('acl', net)).toEqual([]);
    // Le mot de passe de la correction fonctionne en SSH
    const pc = new LaptopTerminal(net, 'PC1');
    for (const c of ['ssh -l admin 192.168.10.1', 'yes', 'Adm1n!', 'enable', 'Cl@sse1']) pc.submit(c);
    expect(pc.prompt()).toBe('R1#');
  });

  it('ACL : un blocage dû à une panne (pas à une ACL) n\'est pas accepté', () => {
    const { net } = labById('acl')!.setup();
    type(net, 'R2', ['en', 'conf t', 'int g0/0', 'shutdown', 'end']);
    const r = failing('acl', net).find((x) => x.label.startsWith('PC2 (VLAN 20) ne joint pas'));
    expect(r?.result.detail).toContain('pas à cause d\'une ACL');
  });

  it('NAT : au départ le retour échoue ; la correction valide tout ; une route privée sur le FAI est refusée', () => {
    const { net } = labById('nat')!.setup();
    const before = failing('nat', net);
    expect(before.find((r) => r.label === 'PC1 joint WEB sur Internet')?.result.detail).toContain('FAI n\'a aucune route vers 192.168.1.11');
    type(net, 'R1', [...section('nat', 'R1'), '']);
    expect(failing('nat', net)).toEqual([]);
    type(net, 'FAI', ['en', 'conf t', 'ip route 192.168.1.0 255.255.255.0 203.0.113.2', 'end']);
    expect(failing('nat', net).map((r) => r.label)).toEqual(['Le FAI n\'a aucune route vers les réseaux privés']);
  });
});
