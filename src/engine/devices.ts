// Fabrication des équipements (un seul modèle de chaque) et noms d'interfaces.

import { macFromCounter } from './ip';
import { isSubif, isSvi, parentPort, sviVlan } from './vlan';
import { FW_PORTS, fwFactory } from './fw';
import type {
  ApDevice,
  ApWifi,
  Device,
  FirewallDevice,
  DeviceKind,
  IfConfig,
  IosConfig,
  IosDevice,
  LaptopDevice,
  Network,
  Port,
  RouterDevice,
  ServerServices,
  SwitchDevice,
} from './types';
import { hasConfig, isHost, isRadio, WIFI_IF } from './types';

export const ROUTER_PORTS = ['GigabitEthernet0/0', 'GigabitEthernet0/1', 'GigabitEthernet0/2'];
export const SWITCH_PORTS = [
  ...Array.from({ length: 24 }, (_, i) => `FastEthernet0/${i + 1}`),
  'GigabitEthernet0/1',
  'GigabitEthernet0/2',
];
export const LAPTOP_PORT = 'Ethernet';
/** Port Ethernet d'un point d'accès (comme sur un point d'accès Cisco autonome). */
export const AP_PORT = 'GigabitEthernet0';
export const SVI_VLAN1 = 'Vlan1';

export const DEFAULT_HOSTNAME: Record<'router' | 'switch', string> = {
  router: 'Router',
  switch: 'Switch',
};

export const KIND_LABEL: Record<DeviceKind, string> = {
  router: 'Routeur',
  switch: 'Switch',
  laptop: 'Laptop',
  pc: 'Poste fixe',
  server: 'Serveur',
  firewall: 'Pare-feu',
  ap: 'Point d\'accès',
};

const LABEL_PREFIX: Record<DeviceKind, string> = { router: 'R', switch: 'SW', laptop: 'PC', pc: 'PC', server: 'SRV', firewall: 'FW', ap: 'AP' };

export function emptyNetwork(): Network {
  return { format: 'atelier-reseau', version: 1, devices: {}, links: {}, counters: { id: 0, mac: 0 } };
}

function nextMac(net: Network): string {
  net.counters.mac += 1;
  return macFromCounter(net.counters.mac);
}

/** Configuration d'usine. Routeur : ports éteints. Switch : ports actifs, Vlan1 éteinte. */
export function factoryConfig(kind: 'router' | 'switch'): IosConfig {
  const interfaces: Record<string, IfConfig> = {};
  if (kind === 'router') {
    for (const p of ROUTER_PORTS) interfaces[p] = { shutdown: true };
  } else {
    for (const p of SWITCH_PORTS) interfaces[p] = { shutdown: false };
    interfaces[SVI_VLAN1] = { shutdown: true };
  }
  return { hostname: DEFAULT_HOSTNAME[kind], interfaces };
}

export function nextLabel(net: Network, kind: DeviceKind): string {
  const used = new Set(Object.values(net.devices).map((d) => d.label));
  let i = 1;
  while (used.has(`${LABEL_PREFIX[kind]}${i}`)) i++;
  return `${LABEL_PREFIX[kind]}${i}`;
}

export function createDevice(
  net: Network,
  kind: DeviceKind,
  x: number,
  y: number,
  opts: { id?: string; label?: string } = {},
): Device {
  net.counters.id += 1;
  const id = opts.id ?? `d${net.counters.id}`;
  const label = opts.label ?? nextLabel(net, kind);
  const mkPorts = (names: string[]): Port[] => names.map((name) => ({ name, mac: nextMac(net) }));
  let dev: Device;
  if (kind === 'router') {
    const r: RouterDevice = {
      id, kind, label, x, y, ports: mkPorts(ROUTER_PORTS), arp: [],
      running: factoryConfig('router'), startup: null,
    };
    dev = r;
  } else if (kind === 'switch') {
    const s: SwitchDevice = {
      id, kind, label, x, y, ports: mkPorts(SWITCH_PORTS), arp: [],
      running: factoryConfig('switch'), startup: null, baseMac: nextMac(net), macTable: [], vlans: {},
    };
    dev = s;
  } else if (kind === 'firewall') {
    const f: FirewallDevice = {
      id, kind, label, x, y, ports: mkPorts(FW_PORTS), arp: [],
      running: fwFactory(), startup: null,
    };
    dev = f;
  } else if (kind === 'ap') {
    const a: ApDevice = { id, kind, label, x, y, ports: mkPorts([AP_PORT]), arp: [], wifi: defaultApWifi() };
    dev = a;
  } else {
    const l: LaptopDevice = {
      id, kind, label, x, y, ports: mkPorts([LAPTOP_PORT]), arp: [],
      ipConfig: { mode: 'static', ip: '', mask: '', gateway: '' },
    };
    if (kind === 'server') l.services = defaultServices(label);
    if (kind === 'laptop') l.wifi = { mac: nextMac(net), on: false, ssid: '', key: '' };
    dev = l;
  }
  net.devices[id] = dev;
  return dev;
}

/** Point d'accès d'usine : aucun SSID diffusé (rien d'imposé), WPA2 proposé, VLAN 1 (sans étiquette). */
export function defaultApWifi(): ApWifi {
  return { ssid: '', security: 'wpa2', key: '', vlan: 1 };
}

/** Carte Wi-Fi d'un laptop créé avant l'arrivée du Wi-Fi (fichier ancien) : nouvelle adresse MAC. */
export function ensureWifi(net: Network, d: LaptopDevice): void {
  if (d.kind === 'laptop' && !d.wifi) d.wifi = { mac: nextMac(net), on: false, ssid: '', key: '' };
}

/** Carte réseau active d'un poste : Wi-Fi si le laptop l'utilise, sinon sa carte Ethernet. */
export function hostNic(d: LaptopDevice): Port {
  if (d.kind === 'laptop' && d.wifi?.on) return { name: WIFI_IF, mac: d.wifi.mac };
  return d.ports[0]!;
}

/** Services d'usine d'un serveur : le site web est actif (page d'accueil), DHCP et DNS sont éteints et vides. */
export function defaultServices(label: string): ServerServices {
  return {
    dhcp: { on: false, pools: [] },
    dns: { on: false, records: [] },
    http: { on: true, title: `Site de ${label}`, body: 'Page d\'accueil du serveur web. Modifiez ce texte dans l\'onglet Services du serveur.' },
  };
}

/** Nom court : GigabitEthernet0/0 -> Gi0/0, FastEthernet0/1 -> Fa0/1 */
export function shortIf(name: string): string {
  return name
    .replace(/^GigabitEthernet/, 'Gi')
    .replace(/^FastEthernet/, 'Fa')
    .replace(/^Ethernet$/, 'Eth')
    .replace(/^Radio:.*$/, 'radio');
}

/** Configuration d'usine de tout équipement configurable. */
export function factoryOf(kind: 'router' | 'switch' | 'firewall'): IosConfig {
  return kind === 'firewall' ? fwFactory() : factoryConfig(kind);
}

export function hostnameOf(d: Device): string {
  return hasConfig(d) ? d.running.hostname : d.label;
}

/** Nom lisible pour les diagnostics : "R1" ou "R1 (hostname Router)" */
export function displayName(d: Device): string {
  if (!hasConfig(d)) return d.label;
  return d.running.hostname === d.label ? d.label : `${d.label} (hostname ${d.running.hostname})`;
}

export function ifConfig(d: IosDevice, iface: string): IfConfig | undefined {
  return d.running.interfaces[iface];
}

/** MAC d'une interface : celle du port, du port parent (sous-interface) ou du switch (SVI). */
export function portMac(d: Device, iface: string): string | undefined {
  if (d.kind === 'switch' && isSvi(iface)) return d.baseMac;
  if (isHost(d) && iface === WIFI_IF) return d.wifi?.mac;
  if (d.kind === 'ap' && isRadio(iface)) return undefined;
  return d.ports.find((p) => p.name === parentPort(iface))?.mac;
}

/**
 * Interfaces d'un équipement IOS dans l'ordre d'affichage IOS :
 * chaque port suivi de ses sous-interfaces, puis les interfaces VLAN.
 */
export function ifaceOrder(d: IosDevice, interfaces: Record<string, IfConfig> = d.running.interfaces): string[] {
  const names = Object.keys(interfaces);
  const out: string[] = [];
  for (const p of d.ports) {
    if (interfaces[p.name]) out.push(p.name);
    out.push(...names.filter((n) => isSubif(n) && parentPort(n) === p.name).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1])));
  }
  out.push(...names.filter(isSvi).sort((a, b) => sviVlan(a) - sviVlan(b)));
  return out;
}
