// Sorties des commandes "show" au format IOS.

import {
  RESERVED_VLANS, analyze, configBytes, formatVlanList, ifState, ifaceOrder, isSubif, isSvi, localForwarding, parentPort,
  portOp, renderConfig, shortIf, sviVlan, upIpInterfaces, vlanExists, vlanIds, vlanName,
  computeOspf, ipToInt, networkOf, prefixToMask, routingTable,
  type IosDevice, type Network, type SwitchDevice, type Topo,
} from '../../engine';

/** Colonnes Status / Protocol d'une interface. */
function statusPair(topo: Topo, d: IosDevice, name: string): [string, string] {
  const st = ifState(topo, d, name);
  if (st === 'admin') return ['administratively down', 'down'];
  if (d.kind === 'switch' && isSvi(name)) return [vlanExists(d, sviVlan(name)) ? 'up' : 'down', st === 'up' ? 'up' : 'down'];
  if (isSubif(name) && ifState(topo, d, parentPort(name)) === 'admin') return ['administratively down', 'down'];
  return [st, st === 'up' ? 'up' : 'down'];
}

export function showIpIntBrief(net: Network, d: IosDevice): string[] {
  const topo = analyze(net);
  const lines = ['Interface              IP-Address      OK? Method Status                Protocol'];
  for (const name of ifaceOrder(d)) {
    const c = d.running.interfaces[name];
    if (!c) continue;
    const [status, proto] = statusPair(topo, d, name);
    const ip = c.ip?.ip ?? 'unassigned';
    const method = c.ip ? 'manual' : 'unset';
    lines.push(`${name.padEnd(23)}${ip.padEnd(16)}YES ${method.padEnd(7)}${status.padEnd(22)}${proto}`);
  }
  return lines;
}

export function showRun(d: IosDevice): string[] {
  const cfg = renderConfig(d, d.running);
  return ['Building configuration...', '', `Current configuration : ${configBytes(cfg)} bytes`, ...cfg];
}

export function showStartup(d: IosDevice): string[] {
  if (!d.startup) return ['startup-config is not present'];
  const cfg = renderConfig(d, d.startup);
  return [`Using ${configBytes(cfg)} bytes`, ...cfg];
}

export function showArp(net: Network, d: IosDevice): string[] {
  const topo = analyze(net);
  const rows: { ip: string; age: string; mac: string; iface: string }[] = [];
  for (const i of upIpInterfaces(topo, d)) rows.push({ ip: i.ip, age: '-', mac: i.mac, iface: i.iface });
  for (const e of d.arp) rows.push({ ip: e.ip, age: '0', mac: e.mac, iface: e.iface });
  const toNum = (ip: string) => ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);
  rows.sort((a, b) => toNum(a.ip) - toNum(b.ip));
  const lines = ['Protocol  Address          Age (min)  Hardware Addr   Type   Interface'];
  for (const r of rows) {
    lines.push(`Internet  ${r.ip.padEnd(17)}${r.age.padStart(9)}   ${r.mac.padEnd(16)}ARPA   ${r.iface}`);
  }
  return lines;
}

export function showMacTable(d: SwitchDevice): string[] {
  const lines = [
    '          Mac Address Table',
    '-------------------------------------------',
    '',
    'Vlan    Mac Address       Type        Ports',
    '----    -----------       --------    -----',
    '',
  ];
  const rows = [...d.macTable].sort((a, b) => a.vlan - b.vlan || a.mac.localeCompare(b.mac));
  for (const e of rows) lines.push(`${String(e.vlan).padStart(4)}    ${e.mac.padEnd(18)}DYNAMIC     ${shortIf(e.port)}`);
  return lines;
}

/** show vlan brief : VLAN existants et ports en accès dans chacun (les trunks n'y figurent pas). */
export function showVlanBrief(net: Network, d: SwitchDevice): string[] {
  const topo = analyze(net);
  const lines = [
    'VLAN Name                             Status    Ports',
    '---- -------------------------------- --------- -------------------------------',
  ];
  const pad = ' '.repeat(48);
  for (const v of vlanIds(d)) {
    const ports = d.ports
      .filter((p) => {
        const op = portOp(topo, d, p.name);
        return op.mode === 'access' && op.accessVlan === v;
      })
      .map((p) => shortIf(p.name));
    const head = `${String(v).padEnd(5)}${vlanName(d, v).padEnd(33)}${'active'.padEnd(10)}`;
    if (!ports.length) {
      lines.push(head.trimEnd());
      continue;
    }
    for (let i = 0; i < ports.length; i += 4) {
      const chunk = ports.slice(i, i + 4).join(', ') + (i + 4 < ports.length ? ',' : '');
      lines.push((i === 0 ? head : pad) + chunk);
    }
  }
  for (const [v, name] of RESERVED_VLANS) lines.push(`${String(v).padEnd(5)}${name.padEnd(33)}act/unsup`);
  return lines;
}

/** show interfaces trunk : ports qui fonctionnent en trunk (et sont actifs). */
export function showInterfacesTrunk(net: Network, d: SwitchDevice): string[] {
  const topo = analyze(net);
  const trunks = d.ports
    .map((p) => p.name)
    .filter((p) => portOp(topo, d, p).mode === 'trunk' && ifState(topo, d, p) === 'up');
  if (!trunks.length) return [];
  const col = (s: string, n: number) => s.padEnd(n);
  const lines = ['', `${col('Port', 12)}${col('Mode', 17)}${col('Encapsulation', 15)}${col('Status', 14)}Native vlan`];
  for (const p of trunks) {
    const op = portOp(topo, d, p);
    const mode = op.admin === 'trunk' ? 'on' : op.admin === 'dynamic desirable' ? 'desirable' : 'auto';
    const enc = op.negotiated ? 'n-802.1q' : '802.1q';
    lines.push(`${col(shortIf(p), 12)}${col(mode, 17)}${col(enc, 15)}${col('trunking', 14)}${op.native}`);
  }
  const existing = vlanIds(d);
  const allowedActive = (p: string) => {
    const op = portOp(topo, d, p);
    return existing.filter((v) => op.allowed === null || op.allowed.has(v));
  };
  const forwarding = (p: string) => allowedActive(p).filter((v) => localForwarding(topo, d, p, v));
  const section = (title: string, f: (p: string) => string) => {
    lines.push('', `${col('Port', 12)}${title}`);
    for (const p of trunks) lines.push(`${col(shortIf(p), 12)}${f(p) || 'none'}`);
  };
  section('Vlans allowed on trunk', (p) => portOp(topo, d, p).allowedText);
  section('Vlans allowed and active in management domain', (p) => formatVlanList(allowedActive(p)));
  section('Vlans in spanning tree forwarding state and not pruned', (p) => formatVlanList(forwarding(p)));
  return lines;
}

// --- Routage (étape 3) ---------------------------------------------------------

const ROUTE_CODES = [
  'Codes: L - local, C - connected, S - static, R - RIP, M - mobile, B - BGP',
  '       D - EIGRP, EX - EIGRP external, O - OSPF, IA - OSPF inter area',
  '       N1 - OSPF NSSA external type 1, N2 - OSPF NSSA external type 2',
  '       E1 - OSPF external type 1, E2 - OSPF external type 2',
  '       i - IS-IS, su - IS-IS summary, L1 - IS-IS level-1, L2 - IS-IS level-2',
  '       ia - IS-IS inter area, * - candidate default, U - per-user static route',
  '       o - ODR, P - periodic downloaded static route, H - NHRP, l - LISP',
  '       + - replicated route, % - next hop override',
];

/** Âge des routes OSPF : depuis quand le simulateur les voit (mémoire de la session). */
const routeSince = new Map<string, number>();
function age(key: string): string {
  const now = Date.now();
  if (!routeSince.has(key)) routeSince.set(key, now);
  const s = Math.floor((now - routeSince.get(key)!) / 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

const classfulPrefix = (ip: string) => {
  const a = Number(ip.split('.')[0]);
  return a < 128 ? 8 : a < 192 ? 16 : 24;
};

interface RouteLine { code: string; network: string; prefix: number; body: string }

export function showIpRoute(net: Network, d: IosDevice, filter?: 'connected' | 'static' | 'ospf'): string[] {
  const topo = analyze(net);
  const table = routingTable(topo, d);
  const rows: RouteLine[] = [];
  for (const r of table) {
    const dest = `${r.network}/${r.prefix}`;
    if (r.type === 'C') rows.push({ code: 'C', network: r.network, prefix: r.prefix, body: `${dest} is directly connected, ${r.iface}` });
    else if (r.type === 'S') {
      const body = r.nextHop
        ? `${dest} [${r.ad}/0] via ${r.nextHop}${d.running.routes?.some((s) => s.network === r.network && s.iface) ? `, ${r.iface}` : ''}`
        : `${dest} is directly connected, ${r.iface}`;
      rows.push({ code: r.prefix === 0 ? 'S*' : 'S', network: r.network, prefix: r.prefix, body });
    } else {
      rows.push({ code: 'O', network: r.network, prefix: r.prefix, body: `${dest} [${r.ad}/${r.metric}] via ${r.nextHop}, ${age(`${d.id}|${dest}|${r.nextHop}`)}, ${r.iface}` });
    }
  }
  for (const i of upIpInterfaces(topo, d)) rows.push({ code: 'L', network: i.ip, prefix: 32, body: `${i.ip}/32 is directly connected, ${i.iface}` });
  const keep = (c: string) => !filter || (filter === 'connected' ? c === 'C' || c === 'L' : filter === 'static' ? c.startsWith('S') : c === 'O');
  const shown = rows.filter((r) => keep(r.code));
  const def = table.find((r) => r.prefix === 0);
  const lines = [...ROUTE_CODES, '', def ? `Gateway of last resort is ${def.nextHop ?? '0.0.0.0'} to network 0.0.0.0` : 'Gateway of last resort is not set', ''];
  const groups = new Map<string, RouteLine[]>();
  for (const r of shown) {
    const cp = r.prefix === 0 ? 0 : classfulPrefix(r.network);
    const k = r.prefix === 0 ? '0.0.0.0/0' : `${networkOf(r.network, prefixToMask(cp))}/${cp}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const order = [...groups.keys()].sort((a, b) => {
    const [na, pa] = a.split('/');
    const [nb, pb] = b.split('/');
    return Number(pa === '0') - Number(pb === '0') || ipToInt(na!) - ipToInt(nb!);
  });
  for (const k of order) {
    const g = groups.get(k)!.sort((a, b) => ipToInt(a.network) - ipToInt(b.network) || a.prefix - b.prefix);
    const [cnet, cpre] = k.split('/') as [string, string];
    if (g.length === 1 && g[0]!.prefix === Number(cpre)) {
      lines.push(`${g[0]!.code.padEnd(6)}${g[0]!.body}`);
      continue;
    }
    const masks = [...new Set(g.map((r) => r.prefix))];
    lines.push(masks.length === 1
      ? `      ${cnet}/${masks[0]} is subnetted, ${g.length} subnets`
      : `      ${cnet}/${cpre} is variably subnetted, ${g.length} subnets, ${masks.length} masks`);
    for (const r of g) lines.push(`${r.code.padEnd(9)}${r.body}`);
  }
  return lines;
}

export function showIpOspfNeighbor(net: Network, d: IosDevice): string[] {
  const topo = analyze(net);
  const list = computeOspf(topo).neighbors.get(d.id) ?? [];
  if (!list.length) return [];
  const dead = `00:00:${39 - (Math.floor(Date.now() / 1000) % 10)}`;
  const lines = ['', 'Neighbor ID     Pri   State           Dead Time   Address         Interface'];
  for (const n of list) {
    lines.push(`${n.rid.padEnd(16)}${'1'.padStart(3)}   ${`${n.state}/${n.role}`.padEnd(16)}${dead.padEnd(12)}${n.ip.padEnd(16)}${n.iface}`);
  }
  return lines;
}
