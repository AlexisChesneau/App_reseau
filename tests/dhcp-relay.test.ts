// DHCP à travers un routeur (ip helper-address), client laptop, tout configuré par les terminaux
// comme le ferait un apprenant : serveur d'un côté du routeur, laptop de l'autre.
import { describe, expect, it } from 'vitest';
import { createDevice, emptyNetwork, type HostDevice, type IosDevice, type Network } from '../src/engine';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';
import { link, setPc } from './helpers';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function cli(net: Network, id: string) {
  const t = new IosTerminal({ net, deviceId: id });
  return (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
}

/**
 * SRV1 (192.168.1.10) — SW1 — R1 G0/0 (192.168.1.1)   R1 G0/1 (192.168.2.1) — SW2 — LAP1 (laptop, DHCP)
 * Le serveur a deux pools : LAN1 (192.168.1.0/24) et LAN2 (192.168.2.0/24), et un enregistrement DNS www.lab.
 */
function twoLans() {
  const net = emptyNetwork();
  const r1 = createDevice(net, 'router', 0, 0, { id: 'R1', label: 'R1' }) as IosDevice;
  const sw1 = createDevice(net, 'switch', 0, 0, { id: 'SW1', label: 'SW1' }) as IosDevice;
  const sw2 = createDevice(net, 'switch', 0, 0, { id: 'SW2', label: 'SW2' }) as IosDevice;
  const srv = createDevice(net, 'server', 0, 0, { id: 'SRV1', label: 'SRV1' }) as HostDevice;
  const lap = createDevice(net, 'laptop', 0, 0, { id: 'LAP1', label: 'LAP1' }) as HostDevice;
  link(net, srv, 'Ethernet', sw1, 'FastEthernet0/1');
  link(net, sw1, 'GigabitEthernet0/1', r1, 'GigabitEthernet0/0');
  link(net, r1, 'GigabitEthernet0/1', sw2, 'GigabitEthernet0/1');
  link(net, lap, 'Ethernet', sw2, 'FastEthernet0/1');
  setPc(srv, '192.168.1.10', '255.255.255.0', '192.168.1.1');
  srv.services!.dhcp = {
    on: true,
    pools: [
      { name: 'LAN1', gateway: '192.168.1.1', dns: '192.168.1.10', start: '192.168.1.100', mask: '255.255.255.0', max: 50 },
      { name: 'LAN2', gateway: '192.168.2.1', dns: '192.168.1.10', start: '192.168.2.100', mask: '255.255.255.0', max: 50 },
    ],
  };
  srv.services!.dns = { on: true, records: [{ name: 'www.lab', ip: '192.168.1.10' }] };
  lap.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
  const r = cli(net, 'R1');
  r('enable', 'configure terminal',
    'interface g0/0', 'ip address 192.168.1.1 255.255.255.0', 'no shutdown',
    'interface g0/1', 'ip address 192.168.2.1 255.255.255.0', 'no shutdown', 'end');
  return { net, r1, srv, lap, r, pc: new LaptopTerminal(net, 'LAP1') };
}

describe('DHCP à travers un routeur, client laptop', () => {
  it('sans ip helper-address : pas de réponse (le routeur ne transmet pas les diffusions), APIPA et explication', () => {
    const { pc, lap } = twoLans();
    const out = text(pc.submit('ipconfig /renew'));
    expect(out).toContain('impossible de contacter votre serveur DHCP');
    expect(lap.ipConfig.ip).toMatch(/^169\.254\./);
    expect(out).toMatch(/helper-address/);
  });

  it('avec ip helper-address sur G0/1 : le laptop reçoit une adresse du pool LAN2, la passerelle et le DNS', () => {
    const { pc, lap, srv, r } = twoLans();
    r('enable', 'configure terminal', 'interface g0/1', 'ip helper-address 192.168.1.10', 'end');
    expect(r('show running-config')).toContain(' ip helper-address 192.168.1.10');
    const out = text(pc.submit('ipconfig /renew'));
    expect(out).not.toContain('impossible de contacter');
    expect(lap.ipConfig).toMatchObject({ ip: '192.168.2.100', mask: '255.255.255.0', gateway: '192.168.2.1', dns: '192.168.1.10', dhcpServer: '192.168.1.10' });
    const all = text(pc.submit('ipconfig /all'));
    expect(all).toContain('DHCP activé. . . . . . . . . . . . . . : Oui');
    expect(all).toContain('Serveur DHCP . . . . . . . . . . . . . : 192.168.1.10');
    expect(all).toContain('Serveurs DNS. . . . . . . . . . . . .  : 192.168.1.10');
    // Bail enregistré sur le serveur, au nom de la carte du laptop.
    expect(srv.state?.dhcpBindings).toEqual([expect.objectContaining({ ip: '192.168.2.100', mac: lap.ports[0]!.mac })]);
    // Le laptop joint le serveur à travers le routeur, par nom.
    expect(text(pc.submit('ping www.lab'))).toMatch(/Réponse de 192\.168\.1\.10/);
    expect(text(pc.submit('nslookup www.lab'))).toContain('Address:  192.168.1.10');
  });

  it('release puis renew : le bail est libéré puis la même adresse est redonnée', () => {
    const { pc, lap, srv, r } = twoLans();
    r('enable', 'configure terminal', 'interface g0/1', 'ip helper-address 192.168.1.10', 'end');
    pc.submit('ipconfig /renew');
    pc.submit('ipconfig /release');
    expect(lap.ipConfig.ip).toBe('');
    expect(srv.state?.dhcpBindings ?? []).toHaveLength(0);
    pc.submit('ipconfig /renew');
    expect(lap.ipConfig.ip).toBe('192.168.2.100');
  });

  it('helper sur la mauvaise interface (G0/0, côté serveur) : pas de réponse, explication', () => {
    const { pc, lap, r } = twoLans();
    r('enable', 'configure terminal', 'interface g0/0', 'ip helper-address 192.168.1.10', 'end');
    const out = text(pc.submit('ipconfig /renew'));
    expect(lap.ipConfig.ip).toMatch(/^169\.254\./);
    expect(out).toContain('il est configuré sur Gi0/0');
    expect(out).toContain('interface Gi0/1, puis ip helper-address 192.168.1.10');
  });

  it('helper vers une adresse qui n\'existe pas : explication et indice', () => {
    const { pc, r } = twoLans();
    r('enable', 'configure terminal', 'interface g0/1', 'ip helper-address 192.168.1.99', 'end');
    const out = text(pc.submit('ipconfig /renew'));
    expect(out).toContain('Aucun équipement n\'a l\'adresse 192.168.1.99');
    expect(out).toContain('no ip helper-address 192.168.1.99');
  });

  it('serveur sans pool pour le réseau du laptop : explication', () => {
    const { pc, srv, r } = twoLans();
    srv.services!.dhcp.pools = srv.services!.dhcp.pools.filter((p) => p.name !== 'LAN2');
    r('enable', 'configure terminal', 'interface g0/1', 'ip helper-address 192.168.1.10', 'end');
    expect(text(pc.submit('ipconfig /renew'))).toContain('aucun de ses pools DHCP ne couvre le réseau 192.168.2.0/24');
  });

  it('serveur sans passerelle : la demande arrive mais la réponse ne revient pas', () => {
    const { pc, lap, srv, r } = twoLans();
    srv.ipConfig.gateway = '';
    r('enable', 'configure terminal', 'interface g0/1', 'ip helper-address 192.168.1.10', 'end');
    const out = text(pc.submit('ipconfig /renew'));
    expect(lap.ipConfig.ip).toMatch(/^169\.254\./);
    expect(out).toContain('sa réponse ne revient pas');
  });

  it('routeur sur un bâton (sous-interface VLAN 20) : helper sur G0/0.20, le laptop du VLAN 20 obtient une adresse', () => {
    const net = emptyNetwork();
    const r1 = createDevice(net, 'router', 0, 0, { id: 'R1', label: 'R1' }) as IosDevice;
    const sw = createDevice(net, 'switch', 0, 0, { id: 'SW1', label: 'SW1' }) as IosDevice;
    const srv = createDevice(net, 'server', 0, 0, { id: 'SRV1', label: 'SRV1' }) as HostDevice;
    const lap = createDevice(net, 'laptop', 0, 0, { id: 'LAP1', label: 'LAP1' }) as HostDevice;
    link(net, sw, 'GigabitEthernet0/1', r1, 'GigabitEthernet0/0');
    link(net, srv, 'Ethernet', sw, 'FastEthernet0/1');
    link(net, lap, 'Ethernet', sw, 'FastEthernet0/11');
    setPc(srv, '192.168.10.10', '255.255.255.0', '192.168.10.1');
    srv.services!.dhcp = { on: true, pools: [{ name: 'V20', gateway: '192.168.20.1', dns: '', start: '192.168.20.50', mask: '255.255.255.0', max: 10 }] };
    lap.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    cli(net, 'SW1')('enable', 'configure terminal', 'vlan 10', 'vlan 20', 'interface f0/1', 'switchport access vlan 10',
      'interface f0/11', 'switchport access vlan 20', 'interface g0/1', 'switchport mode trunk', 'end');
    cli(net, 'R1')('enable', 'configure terminal', 'interface g0/0', 'no shutdown',
      'interface g0/0.10', 'encapsulation dot1Q 10', 'ip address 192.168.10.1 255.255.255.0',
      'interface g0/0.20', 'encapsulation dot1Q 20', 'ip address 192.168.20.1 255.255.255.0', 'ip helper-address 192.168.10.10', 'end');
    const pc = new LaptopTerminal(net, 'LAP1');
    pc.submit('ipconfig /renew');
    expect(lap.ipConfig).toMatchObject({ ip: '192.168.20.50', gateway: '192.168.20.1', dhcpServer: '192.168.10.10' });
    expect(text(pc.submit('ping 192.168.10.10'))).toMatch(/Réponse de 192\.168\.10\.10/);
  });
});
