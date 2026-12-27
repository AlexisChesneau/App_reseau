// running-config / startup-config : affichage, sauvegarde, redémarrage.

import { renderAcls } from './acl';
import { factoryOf, ifaceOrder } from './devices';
import { DEFAULT_VTY } from './ssh';
import type { ConfigDevice, IosConfig, IosDevice, LineConfig, Network, StaticRoute } from './types';
import { hasConfig } from './types';
import { isSvi } from './vlan';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Texte de configuration au format IOS. */
export function renderConfig(dev: IosDevice, cfg: IosConfig): string[] {
  const lines: string[] = ['!', `hostname ${cfg.hostname}`, '!'];
  if (cfg.enableSecret) lines.push(`enable secret 5 ${cfg.enableSecret}`, '!');
  if (cfg.dhcpExcluded?.length) {
    for (const e of cfg.dhcpExcluded) lines.push(`ip dhcp excluded-address ${e.low}${e.high ? ` ${e.high}` : ''}`);
    lines.push('!');
  }
  for (const [name, p] of Object.entries(cfg.dhcpPools ?? {})) {
    lines.push(`ip dhcp pool ${name}`);
    if (p.network && p.mask) lines.push(` network ${p.network} ${p.mask}`);
    if (p.defaultRouter) lines.push(` default-router ${p.defaultRouter}`);
    if (p.dns) lines.push(` dns-server ${p.dns}`);
    lines.push('!');
  }
  if (cfg.domainName) lines.push(`ip domain-name ${cfg.domainName}`, '!');
  if (cfg.users?.length) {
    for (const u of cfg.users) lines.push(`username ${u.name}${u.privilege !== undefined ? ` privilege ${u.privilege}` : ''} secret 5 ${u.secret}`);
    lines.push('!');
  }
  if (cfg.sshVersion) lines.push(`ip ssh version ${cfg.sshVersion}`, '!');
  for (const name of ifaceOrder(dev, cfg.interfaces)) {
    const c = cfg.interfaces[name];
    if (!c) continue;
    lines.push(`interface ${name}`);
    if (c.description) lines.push(` description ${c.description}`);
    if (c.encap) lines.push(` encapsulation dot1Q ${c.encap.vlan}${c.encap.native ? ' native' : ''}`);
    if (dev.kind === 'switch' && !isSvi(name)) {
      if (c.accessVlan !== undefined) lines.push(` switchport access vlan ${c.accessVlan}`);
      if (c.nativeVlan !== undefined) lines.push(` switchport trunk native vlan ${c.nativeVlan}`);
      if (c.allowedVlans !== undefined) lines.push(` switchport trunk allowed vlan ${c.allowedVlans}`);
      if (c.mode) lines.push(` switchport mode ${c.mode === 'dynamic-desirable' ? 'dynamic desirable' : c.mode}`);
    }
    if (dev.kind === 'router' || isSvi(name)) {
      lines.push(c.ip ? ` ip address ${c.ip.ip} ${c.ip.mask}` : ' no ip address');
      for (const h of c.helpers ?? []) lines.push(` ip helper-address ${h}`);
      if (c.aclIn) lines.push(` ip access-group ${c.aclIn} in`);
      if (c.aclOut) lines.push(` ip access-group ${c.aclOut} out`);
      if (c.nat) lines.push(` ip nat ${c.nat}`);
    }
    if (c.shutdown) lines.push(' shutdown');
    lines.push('!');
  }
  if (cfg.ospf) {
    lines.push(`router ospf ${cfg.ospf.pid}`);
    if (cfg.ospf.routerId) lines.push(` router-id ${cfg.ospf.routerId}`);
    for (const p of cfg.ospf.passive) lines.push(` passive-interface ${p}`);
    for (const n of cfg.ospf.networks) lines.push(` network ${n.ip} ${n.wildcard} area ${n.area}`);
    lines.push('!');
  }
  if (cfg.defaultGateway) lines.push(`ip default-gateway ${cfg.defaultGateway}`, '!');
  const nat = cfg.nat;
  const natLines = [
    ...(nat?.overload ?? []).map((o) => `ip nat inside source list ${o.acl} interface ${o.iface} overload`),
    ...(nat?.statics ?? []).map((st) => `ip nat inside source static ${st.local} ${st.global}`),
  ];
  lines.push(...natLines);
  for (const r of cfg.routes ?? []) lines.push(staticRouteLine(r));
  if (natLines.length || cfg.routes?.length) lines.push('!');
  lines.push(...renderAcls(cfg.acls));
  const vty = cfg.vty ?? DEFAULT_VTY;
  lines.push('line con 0', ...lineBody(cfg.con ?? {}), '!', 'line vty 0 4', ...lineBody(vty));
  if (vty.upTo15) lines.push('line vty 5 15', ...lineBody(vty));
  lines.push('!', 'end');
  return lines;
}

export function configBytes(lines: string[]): number {
  return lines.reduce((n, l) => n + l.length + 1, 0);
}

export function saveConfig(dev: ConfigDevice): void {
  dev.startup = clone(dev.running);
}

export function isSaved(dev: ConfigDevice): boolean {
  return dev.startup !== null && JSON.stringify(dev.startup) === JSON.stringify(dev.running);
}

/**
 * Redémarrage : la running-config est remplacée par la startup-config
 * (ou la configuration d'usine si rien n'a été enregistré). Les tables sont vidées.
 * Les VLAN d'un switch sont conservés : comme sur un vrai switch, ils sont dans vlan.dat.
 */
export function reloadDevice(net: Network, id: string): void {
  const dev = net.devices[id];
  if (!dev || !hasConfig(dev)) return;
  dev.running = dev.startup ? clone(dev.startup) : factoryOf(dev.kind);
  dev.arp = [];
  delete dev.state;
  if (dev.kind === 'switch') dev.macTable = [];
  // Les voisins perdent leurs entrées ARP vers cet équipement quand le lien tombe.
  for (const other of Object.values(net.devices)) {
    if (other.id === id) continue;
    const macs = new Set(dev.ports.map((p) => p.mac));
    if (dev.kind === 'switch') macs.add(dev.baseMac);
    other.arp = other.arp.filter((e) => !macs.has(e.mac));
    if (other.kind === 'switch') other.macTable = other.macTable.filter((e) => !macs.has(e.mac));
  }
}

function lineBody(l: LineConfig): string[] {
  const out: string[] = [];
  if (l.accessClass) out.push(` access-class ${l.accessClass} in`);
  if (l.password) out.push(` password ${l.password}`);
  if (l.login) out.push(l.login === 'local' ? ' login local' : ' login');
  if (l.transport) out.push(` transport input ${l.transport}`);
  return out;
}

export function staticRouteLine(r: StaticRoute): string {
  return ['ip route', r.network, r.mask, r.iface, r.nextHop, r.distance !== undefined ? String(r.distance) : undefined].filter(Boolean).join(' ');
}
