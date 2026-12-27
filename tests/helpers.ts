import { addLink, createDevice, emptyNetwork, type Device, type IosDevice, type LaptopDevice, type Network } from '../src/engine';

export function net0(): Network {
  return emptyNetwork();
}

export function link(net: Network, a: Device, pa: string, b: Device, pb: string): string {
  const l = addLink(net, { device: a.id, port: pa }, { device: b.id, port: pb });
  if (typeof l === 'string') throw new Error(l);
  return l.id;
}

export function setIf(d: IosDevice, iface: string, ip?: string, mask?: string, up = true) {
  const c = d.running.interfaces[iface]!;
  if (ip && mask) c.ip = { ip, mask };
  c.shutdown = !up;
}

export function setPc(d: LaptopDevice, ip: string, mask: string, gateway = '') {
  d.ipConfig = { mode: 'static', ip, mask, gateway };
}

/**
 * LAN de base : PC1, PC2 -> SW1 -> R1 G0/0 (192.168.10.1/24)
 * et PC3 -> R1 G0/1 (192.168.20.1/24) en direct.
 */
export function lan() {
  const net = net0();
  const r1 = createDevice(net, 'router', 0, 0, { id: 'R1', label: 'R1' }) as IosDevice;
  const sw = createDevice(net, 'switch', 0, 0, { id: 'SW1', label: 'SW1' }) as IosDevice;
  const pc1 = createDevice(net, 'laptop', 0, 0, { id: 'PC1', label: 'PC1' }) as LaptopDevice;
  const pc2 = createDevice(net, 'laptop', 0, 0, { id: 'PC2', label: 'PC2' }) as LaptopDevice;
  const pc3 = createDevice(net, 'laptop', 0, 0, { id: 'PC3', label: 'PC3' }) as LaptopDevice;
  link(net, pc1, 'Ethernet', sw, 'FastEthernet0/1');
  link(net, pc2, 'Ethernet', sw, 'FastEthernet0/2');
  link(net, sw, 'GigabitEthernet0/1', r1, 'GigabitEthernet0/0');
  link(net, pc3, 'Ethernet', r1, 'GigabitEthernet0/1');
  setIf(r1, 'GigabitEthernet0/0', '192.168.10.1', '255.255.255.0');
  setIf(r1, 'GigabitEthernet0/1', '192.168.20.1', '255.255.255.0');
  setPc(pc1, '192.168.10.11', '255.255.255.0', '192.168.10.1');
  setPc(pc2, '192.168.10.12', '255.255.255.0', '192.168.10.1');
  setPc(pc3, '192.168.20.10', '255.255.255.0', '192.168.20.1');
  return { net, r1, sw, pc1, pc2, pc3 };
}
