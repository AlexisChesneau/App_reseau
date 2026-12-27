// OSPF (aire 0) : interfaces actives, voisins, élection DR/BDR, calcul des routes (Dijkstra).
// Version simplifiée : pas de temporisateurs, les états se calculent à partir de la topologie.

import { ifaceOrder, portMac } from './devices';
import { ipToInt, maskToPrefix, networkOf } from './ip';
import { BROADCAST, sendFrame } from './l2';
import { ifState, ipInterfacesRaw, type Topo } from './network';
import type { IosDevice, Network, RouterDevice } from './types';
import { hasConfig } from './types';

/** Coût OSPF d'une interface (bande passante de référence 100 Mbit/s : Fast et Gigabit = 1). */
export const OSPF_COST = 1;

export interface OspfIf {
  iface: string;
  ip: string;
  mask: string;
  area: number;
  passive: boolean;
}

export interface OspfNeighbor {
  /** Équipement voisin. */
  device: string;
  rid: string;
  /** Adresse du voisin sur le lien. */
  ip: string;
  /** Interface locale. */
  iface: string;
  state: 'FULL' | '2WAY';
  role: 'DR' | 'BDR' | 'DROTHER';
}

/** Raison pour laquelle deux routeurs d'un même lien ne deviennent pas voisins. */
export interface OspfIssue {
  device: string;
  iface: string;
  peer: string;
  peerIface: string;
  reason: string;
  hint: string;
}

export interface OspfRoute {
  network: string;
  mask: string;
  prefix: number;
  cost: number;
  nextHop: string;
  iface: string;
}

export interface OspfState {
  rids: Map<string, string>;
  ifaces: Map<string, OspfIf[]>;
  neighbors: Map<string, OspfNeighbor[]>;
  issues: OspfIssue[];
  routes: Map<string, OspfRoute[]>;
}

const wildcardMatch = (ip: string, net: string, wc: string) => {
  const w = ~ipToInt(wc) >>> 0;
  return ((ipToInt(ip) & w) >>> 0) === ((ipToInt(net) & w) >>> 0);
};

/** Interfaces actives couvertes par une commande network (la plus précise d'abord). */
export function ospfIfaces(topo: Topo, r: IosDevice): OspfIf[] {
  const cfg = r.kind === 'router' ? r.running.ospf : undefined;
  if (!cfg) return [];
  const stmts = [...cfg.networks].sort((a, b) => ipToInt(a.wildcard) - ipToInt(b.wildcard));
  const out: OspfIf[] = [];
  for (const name of ifaceOrder(r)) {
    const ip = r.running.interfaces[name]?.ip;
    if (!ip || ifState(topo, r, name) !== 'up') continue;
    const st = stmts.find((n) => wildcardMatch(ip.ip, n.ip, n.wildcard));
    if (st) out.push({ iface: name, ip: ip.ip, mask: ip.mask, area: st.area, passive: cfg.passive.includes(name) });
  }
  return out;
}

/** Router ID : celui configuré, sinon la plus haute adresse IP d'une interface active. */
export function ospfRouterId(topo: Topo, r: IosDevice): string | undefined {
  if (r.kind !== 'router' || !r.running.ospf) return undefined;
  if (r.running.ospf.routerId) return r.running.ospf.routerId;
  const ips = ipInterfacesRaw(r).filter((i) => ifState(topo, r, i.iface) === 'up').map((i) => i.ip);
  return ips.sort((a, b) => ipToInt(b) - ipToInt(a))[0];
}

const cache = new WeakMap<Network, { sig: string; state: OspfState }>();

function signature(topo: Topo): string {
  const devs = Object.values(topo.net.devices).map((d) => (!hasConfig(d) ? d.id : [d.id, d.running, d.kind === 'switch' ? d.vlans : 0]));
  const links = [...topo.links].map(([id, s]) => `${id}:${s.up}:${s.blocked}:${s.vlans?.join('.') ?? ''}`);
  return JSON.stringify([devs, links, Object.values(topo.net.links)]);
}

export function computeOspf(topo: Topo): OspfState {
  const sig = signature(topo);
  const hit = cache.get(topo.net);
  if (hit && hit.sig === sig) return hit.state;
  const state = compute(topo);
  cache.set(topo.net, { sig, state });
  return state;
}

function compute(topo: Topo): OspfState {
  const net = topo.net;
  const routers = Object.values(net.devices).filter((d): d is RouterDevice => d.kind === 'router' && !!d.running.ospf);
  const rids = new Map<string, string>();
  const ifaces = new Map<string, OspfIf[]>();
  for (const r of routers) {
    const rid = ospfRouterId(topo, r);
    if (rid) rids.set(r.id, rid);
    ifaces.set(r.id, ospfIfaces(topo, r));
  }
  const issues: OspfIssue[] = [];
  // Hellos : chaque interface OSPF non passive envoie en diffusion sur son lien.
  type Adj = { a: string; ai: string; b: string; bi: string; bip: string };
  const adj: Adj[] = [];
  for (const r of routers) {
    const rid = rids.get(r.id);
    if (!rid) continue;
    for (const oi of ifaces.get(r.id) ?? []) {
      if (oi.passive) continue;
      const mac = portMac(r, oi.iface) ?? '';
      const rx = sendFrame(topo, { device: r.id, iface: oi.iface }, { srcMac: mac, dstMac: BROADCAST }, { learn: false });
      for (const x of rx) {
        const peer = net.devices[x.device];
        if (!peer || peer.kind !== 'router' || peer.id === r.id) continue;
        const base = { device: r.label, iface: oi.iface, peer: peer.label, peerIface: x.iface };
        const pip = peer.running.interfaces[x.iface]?.ip;
        if (!pip) continue;
        const po = (ifaces.get(peer.id) ?? []).find((i) => i.iface === x.iface);
        if (!peer.running.ospf) {
          issues.push({ ...base, reason: `OSPF n'est pas activé sur ${peer.label}.`, hint: `Sur ${peer.label} : router ospf 1, puis network <réseau> <masque inverse> area 0.` });
          continue;
        }
        if (!po) {
          issues.push({ ...base, reason: `${peer.label} n'active pas OSPF sur ${x.iface} (aucune commande network ne couvre ${pip.ip}).`, hint: `Sur ${peer.label}, en (config-router) : network ${networkOf(pip.ip, pip.mask)} <masque inverse> area 0.` });
          continue;
        }
        if (po.passive) {
          issues.push({ ...base, reason: `${x.iface} est passive sur ${peer.label} : elle n'envoie pas de hello.`, hint: `Sur ${peer.label} : no passive-interface ${x.iface}.` });
          continue;
        }
        if (networkOf(oi.ip, oi.mask) !== networkOf(pip.ip, pip.mask) || oi.mask !== pip.mask) {
          issues.push({ ...base, reason: `Masques ou réseaux différents sur le lien (${oi.ip}/${maskToPrefix(oi.mask)} et ${pip.ip}/${maskToPrefix(pip.mask)}) : les hellos sont refusés.`, hint: 'Mettez le même réseau et le même masque des deux côtés.' });
          continue;
        }
        if (po.area !== oi.area) {
          issues.push({ ...base, reason: `Aires OSPF différentes (${oi.area} et ${po.area}).`, hint: 'Les deux côtés du lien doivent être dans l\'aire 0.' });
          continue;
        }
        const prid = rids.get(peer.id);
        if (!prid) continue;
        if (prid === rid) {
          issues.push({ ...base, reason: `Router ID identique (${rid}) sur ${r.label} et ${peer.label}.`, hint: 'Changez le router-id de l\'un des deux (router-id dans router ospf).' });
          continue;
        }
        adj.push({ a: r.id, ai: oi.iface, b: peer.id, bi: x.iface, bip: pip.ip });
      }
    }
  }
  // Une adjacence n'existe que si chacun entend l'autre.
  const mutual = adj.filter((x) => adj.some((y) => y.a === x.b && y.b === x.a && y.ai === x.bi && y.bi === x.ai));
  const neighbors = new Map<string, OspfNeighbor[]>();
  const ridInt = (id: string) => ipToInt(rids.get(id) ?? '0.0.0.0');
  for (const r of routers) {
    const mine = mutual.filter((x) => x.a === r.id);
    const list: OspfNeighbor[] = [];
    for (const iface of [...new Set(mine.map((x) => x.ai))]) {
      const onLink = mine.filter((x) => x.ai === iface);
      // Élection simplifiée : priorité 1 partout, le plus haut router ID est DR, le suivant BDR.
      const members = [r.id, ...onLink.map((x) => x.b)].sort((a, b) => ridInt(b) - ridInt(a));
      const dr = members[0];
      const bdr = members[1];
      const roleOf = (id: string): OspfNeighbor['role'] => (id === dr ? 'DR' : id === bdr ? 'BDR' : 'DROTHER');
      for (const x of onLink) {
        const role = roleOf(x.b);
        const full = role !== 'DROTHER' || roleOf(r.id) !== 'DROTHER';
        list.push({ device: x.b, rid: rids.get(x.b)!, ip: x.bip, iface, state: full ? 'FULL' : '2WAY', role });
      }
    }
    neighbors.set(r.id, list);
  }
  // Plus courts chemins depuis chaque routeur (tous les voisins d'un lien sont joignables via le réseau du lien).
  const routes = new Map<string, OspfRoute[]>();
  for (const r of routers) {
    const dist = new Map<string, number>([[r.id, 0]]);
    const first = new Map<string, { nextHop: string; iface: string }>();
    const todo = new Set<string>([r.id]);
    const done = new Set<string>();
    while (todo.size) {
      let u = '';
      for (const t of todo) if (!u || (dist.get(t) ?? Infinity) < (dist.get(u) ?? Infinity)) u = t;
      todo.delete(u);
      done.add(u);
      for (const n of mutual.filter((x) => x.a === u)) {
        const d = (dist.get(u) ?? 0) + OSPF_COST;
        const hop = u === r.id ? { nextHop: n.bip, iface: n.ai } : first.get(u)!;
        const old = dist.get(n.b);
        if (old === undefined || d < old || (d === old && ipToInt(hop.nextHop) < ipToInt(first.get(n.b)?.nextHop ?? '255.255.255.255'))) {
          dist.set(n.b, d);
          first.set(n.b, hop);
          if (!done.has(n.b)) todo.add(n.b);
        }
      }
    }
    const own = new Set((ifaces.get(r.id) ?? []).map((i) => `${networkOf(i.ip, i.mask)}/${i.mask}`));
    for (const i of ipInterfacesRaw(r)) if (ifState(topo, r, i.iface) === 'up') own.add(`${networkOf(i.ip, i.mask)}/${i.mask}`);
    const best = new Map<string, OspfRoute>();
    for (const [x, d] of dist) {
      if (x === r.id) continue;
      const hop = first.get(x)!;
      for (const oi of ifaces.get(x) ?? []) {
        const network = networkOf(oi.ip, oi.mask);
        const k = `${network}/${oi.mask}`;
        if (own.has(k)) continue;
        const cost = d + OSPF_COST;
        const cur = best.get(k);
        if (!cur || cost < cur.cost || (cost === cur.cost && ipToInt(hop.nextHop) < ipToInt(cur.nextHop))) {
          best.set(k, { network, mask: oi.mask, prefix: maskToPrefix(oi.mask), cost, nextHop: hop.nextHop, iface: hop.iface });
        }
      }
    }
    routes.set(r.id, [...best.values()]);
  }
  return { rids, ifaces, neighbors, issues, routes };
}
