// DHCP : serveur sur le routeur (ip dhcp pool), relais (ip helper-address), client sur le laptop.

import { evalAcl } from './acl';
import { shortIf } from './devices';
import { broadcastOf, intToIp, ipToInt, maskToPrefix, networkOf, sameSubnet } from './ip';
import { BROADCAST, explainL2, sendFrame } from './l2';
import { travelRetry, upIpInterfaces, type Packet } from './l3';
import { analyze, ifState, ipInterfacesRaw, settle, type Topo } from './network';
import type { DhcpPool, Diagnostic, LaptopDevice, Network, RouterDevice } from './types';

export const LEASE_MS = 24 * 3600 * 1000;

export interface DhcpLease {
  ip: string;
  mask: string;
  gateway: string;
  dns?: string;
  server: string;
}

export interface DhcpResult {
  lease?: DhcpLease;
  /** Câble débranché ou lien inactif : Windows ne tente rien. */
  noMedia?: boolean;
  /** Pourquoi aucun serveur n'a répondu. */
  diag?: Diagnostic;
  /** Remarques sur un bail obtenu (ex. pas de passerelle). */
  notes: string[];
}

/** Pool dont le réseau contient l'adresse (interface qui reçoit, ou giaddr du relais). */
export function poolFor(r: RouterDevice, ip: string): [string, DhcpPool] | undefined {
  for (const [name, p] of Object.entries(r.running.dhcpPools ?? {})) {
    if (p.network && p.mask && sameSubnet(ip, p.network, p.mask)) return [name, p];
  }
  return undefined;
}

function excluded(r: RouterDevice, ip: string): boolean {
  const n = ipToInt(ip);
  return (r.running.dhcpExcluded ?? []).some((e) => n >= ipToInt(e.low) && n <= ipToInt(e.high ?? e.low));
}

/** Première adresse libre du pool (hors exclusions, adresses déjà attribuées ou déjà utilisées sur le réseau). */
export function allocate(net: Network, r: RouterDevice, poolName: string, mac: string): string | null {
  const pool = r.running.dhcpPools?.[poolName];
  if (!pool?.network || !pool.mask) return null;
  const bindings = r.state?.dhcpBindings ?? [];
  const mine = bindings.find((b) => b.mac === mac && b.pool === poolName);
  if (mine && sameSubnet(mine.ip, pool.network, pool.mask) && !excluded(r, mine.ip)) return mine.ip;
  const used = new Set(bindings.filter((b) => b.mac !== mac).map((b) => b.ip));
  // Détection de conflit (IOS envoie un ping avant d'attribuer) : adresses déjà configurées ailleurs.
  for (const d of Object.values(net.devices)) {
    for (const i of ipInterfacesRaw(d)) if (!(d.kind === 'laptop' && d.ports[0]?.mac === mac)) used.add(i.ip);
  }
  const first = ipToInt(networkOf(pool.network, pool.mask)) + 1;
  const last = ipToInt(broadcastOf(pool.network, pool.mask)) - 1;
  for (let n = first; n <= last; n++) {
    const ip = intToIp(n);
    if (!used.has(ip) && !excluded(r, ip)) return ip;
  }
  return null;
}

function bind(r: RouterDevice, ip: string, mac: string, pool: string) {
  const list = ((r.state ??= {}).dhcpBindings ??= []);
  const i = list.findIndex((b) => b.mac === mac && b.pool === pool);
  const b = { ip, mac, pool, expires: Date.now() + LEASE_MS };
  if (i >= 0) list[i] = b;
  else list.push(b);
}

/** Retire les baux de ce client chez tous les serveurs (DHCPRELEASE). */
export function releaseBindings(net: Network, mac: string): void {
  for (const d of Object.values(net.devices)) {
    if (d.kind === 'router' && d.state?.dhcpBindings) d.state.dhcpBindings = d.state.dhcpBindings.filter((b) => b.mac !== mac);
  }
}

/** Adresse APIPA (169.254.x.y) que Windows prend quand aucun serveur DHCP ne répond. */
export function apipa(mac: string): string {
  const h = mac.replace(/\./g, '');
  const b4 = (parseInt(h.slice(8, 10), 16) % 254) + 1;
  const b5 = (parseInt(h.slice(10, 12), 16) % 254) + 1;
  return `169.254.${b4}.${b5}`;
}

const fmtNet = (ip: string, mask: string) => `${networkOf(ip, mask)}/${maskToPrefix(mask)}`;

interface Offer {
  server: RouterDevice;
  pool: string;
  ip: string;
  /** Adresse du serveur vue par le client (interface, ou adresse du helper). */
  serverIp: string;
}

/** Demande DHCP complète (DISCOVER, OFFER, REQUEST, ACK), avec relais si besoin. */
export function dhcpRequest(net: Network, laptopId: string): DhcpResult {
  settle(net);
  const topo = analyze(net);
  const pc = net.devices[laptopId] as LaptopDevice | undefined;
  const notes: string[] = [];
  if (!pc || pc.kind !== 'laptop') return { notes };
  const nic = pc.ports[0]!;
  if (ifState(topo, pc, nic.name) !== 'up') return { noMedia: true, notes };

  const problems: Diagnostic[] = [];
  let offer: Offer | undefined;
  const rxs = sendFrame(topo, { device: pc.id, iface: nic.name }, { srcMac: nic.mac, dstMac: BROADCAST });
  for (const rx of rxs) {
    const rd = net.devices[rx.device];
    if (!rd || rd.kind !== 'router') continue;
    const rif = upIpInterfaces(topo, rd).find((i) => i.iface === rx.iface);
    if (!rif) continue;
    const icfg = rd.running.interfaces[rx.iface]!;
    if (icfg.aclIn) {
      const v = evalAcl(rd, icfg.aclIn, { proto: 'udp', src: '0.0.0.0', dst: '255.255.255.255', sport: 68, dport: 67 });
      if (!v.permit) {
        problems.push({
          device: rd.label, iface: rx.iface,
          reason: `La demande DHCP de ${pc.label} (UDP 68 → 67, source 0.0.0.0) est bloquée par l'ACL ${icfg.aclIn} en entrée de ${shortIf(rx.iface)} sur ${rd.label}.`,
          hint: 'Une ACL en entrée filtre aussi le DHCP : ajoutez par exemple permit udp any any eq bootps avant les autres lignes, ou placez l\'ACL ailleurs.',
        });
        continue;
      }
    }
    const local = poolFor(rd, rif.ip);
    if (local) {
      const ip = allocate(net, rd, local[0], nic.mac);
      if (ip) {
        offer = { server: rd, pool: local[0], ip, serverIp: rif.ip };
        break;
      }
      problems.push(poolFull(rd, local[0], rx.iface));
      continue;
    }
    if (icfg.helpers?.length) {
      for (const h of icfg.helpers) {
        const o = relay(net, topo, rd, rif.ip, rx.iface, h, nic.mac, problems);
        if (o) {
          offer = o;
          break;
        }
      }
      if (offer) break;
      continue;
    }
    problems.push(noServerHere(rd, rx.iface, rif.ip, rif.mask));
  }

  if (!offer) {
    const diag = problems[0] ?? noReceiver(topo, pc);
    return { diag, notes };
  }
  const pool = offer.server.running.dhcpPools![offer.pool]!;
  // Le client change de serveur ou de réseau : l'ancien bail est libéré.
  releaseBindings(net, nic.mac);
  bind(offer.server, offer.ip, nic.mac, offer.pool);
  const lease: DhcpLease = { ip: offer.ip, mask: pool.mask!, gateway: pool.defaultRouter ?? '', dns: pool.dns, server: offer.serverIp };
  if (!pool.defaultRouter) notes.push(`Bail obtenu, mais le pool ${offer.pool} de ${offer.server.label} ne donne pas de passerelle : ajoutez default-router dans le pool.`);
  else if (!sameSubnet(pool.defaultRouter, offer.ip, pool.mask!)) notes.push(`La passerelle du pool ${offer.pool} (${pool.defaultRouter}) n'est pas dans le réseau ${fmtNet(offer.ip, pool.mask!)} : vérifiez default-router.`);
  return { lease, notes };
}

/** Relais : le routeur transmet la demande en unicast au serveur (giaddr = son interface), et la réponse doit revenir. */
function relay(net: Network, topo: Topo, rd: RouterDevice, giaddr: string, iface: string, helper: string, mac: string, problems: Diagnostic[]): Offer | undefined {
  const req: Packet = { src: giaddr, dst: helper, ttl: 255, kind: 'data', proto: 'udp', sport: 67, dport: 67 };
  const go = travelRetry(topo, rd.id, req);
  if (go.type !== 'delivered') {
    // Adresse du relais qui n'appartient à aucun équipement : c'est elle qu'il faut corriger, pas le routage.
    const owned = Object.values(net.devices).some((d) => d.kind !== 'laptop' && Object.values(d.running.interfaces).some((c) => c.ip?.ip === helper));
    problems.push({
      ...go.diag,
      reason: `${rd.label} relaie la demande DHCP vers ${helper} (ip helper-address sur ${shortIf(iface)}), mais elle n'arrive pas. ${owned ? go.diag.reason : `Aucun équipement n'a l'adresse ${helper}.`}`,
      ...(owned ? {} : { hint: `Vérifiez l'adresse de ip helper-address sur ${rd.label} ${shortIf(iface)} : ce doit être l'adresse IP du serveur DHCP (no ip helper-address ${helper}, puis ip helper-address <adresse du serveur>).` }),
    });
    return undefined;
  }
  const srv = go.device;
  if (srv.kind !== 'router') {
    problems.push({
      device: srv.label,
      reason: `La demande relayée par ${rd.label} arrive sur ${srv.label} (${helper}), qui n'est pas un serveur DHCP.`,
      hint: 'ip helper-address doit indiquer l\'adresse du routeur qui porte le pool DHCP.',
    });
    return undefined;
  }
  const found = poolFor(srv, giaddr);
  if (!found) {
    const pools = Object.entries(srv.running.dhcpPools ?? {});
    problems.push({
      device: srv.label,
      reason: `${srv.label} reçoit la demande relayée par ${rd.label} (giaddr ${giaddr}), mais aucun de ses pools ne couvre ${giaddr}${pools.length ? ` (pools : ${pools.map(([n, p]) => `${n} ${p.network && p.mask ? fmtNet(p.network, p.mask) : 'sans network'}`).join(', ')})` : ' (aucun pool)'}.`,
      hint: `Le serveur choisit le pool d'après l'adresse du relais : créez sur ${srv.label} un pool avec network ${networkOf(giaddr, ipMaskOf(rd, iface))} ${ipMaskOf(rd, iface)}.`,
    });
    return undefined;
  }
  const ip = allocate(net, srv, found[0], mac);
  if (!ip) {
    problems.push(poolFull(srv, found[0], ''));
    return undefined;
  }
  const back = travelRetry(topo, srv.id, { src: go.pkt.dst, dst: giaddr, ttl: 255, kind: 'data', proto: 'udp', sport: 67, dport: 67 });
  if (back.type !== 'delivered' || back.device.id !== rd.id) {
    const diag = back.type === 'delivered' ? { device: back.device.label, reason: 'La réponse arrive sur un autre équipement.', hint: 'Adresse IP en double ?' } : back.diag;
    problems.push({
      ...diag,
      reason: `${srv.label} a un pool pour ${giaddr}, mais sa réponse ne revient pas jusqu'au relais ${rd.label}. ${diag.reason}`,
    });
    return undefined;
  }
  return { server: srv, pool: found[0], ip, serverIp: helper };
}

function ipMaskOf(r: RouterDevice, iface: string): string {
  return r.running.interfaces[iface]?.ip?.mask ?? '255.255.255.0';
}

function poolFull(r: RouterDevice, pool: string, iface: string): Diagnostic {
  return {
    device: r.label, iface: iface || undefined,
    reason: `Le pool ${pool} de ${r.label} n'a plus d'adresse libre (exclusions, baux déjà attribués ou adresses déjà utilisées).`,
    hint: 'Vérifiez ip dhcp excluded-address et show ip dhcp binding (clear ip dhcp binding * pour libérer les baux).',
  };
}

function noServerHere(r: RouterDevice, iface: string, ip: string, mask: string): Diagnostic {
  const pools = Object.entries(r.running.dhcpPools ?? {});
  const net = fmtNet(ip, mask);
  const detail = pools.length
    ? ` Ses pools ne couvrent pas ce réseau : ${pools.map(([n, p]) => (p.network && p.mask ? `${n} = ${fmtNet(p.network, p.mask)}` : `${n} sans commande network`)).join(', ')}.`
    : '';
  return {
    device: r.label, iface,
    reason: `${r.label} reçoit la demande DHCP sur ${shortIf(iface)} (${net}), mais n'a ni pool DHCP pour ce réseau, ni ip helper-address.${detail}`,
    hint: `Créez un pool (ip dhcp pool <nom>, puis network ${networkOf(ip, mask)} ${mask} et default-router ${ip}), ou relayez vers un serveur avec ip helper-address sur ${shortIf(iface)}.`,
  };
}

/** Personne n'a reçu le broadcast : on cherche ce qui sépare le laptop des serveurs ou relais possibles. */
function noReceiver(topo: Topo, pc: LaptopDevice): Diagnostic {
  const nic = pc.ports[0]!.name;
  for (const d of Object.values(topo.net.devices)) {
    if (d.kind !== 'router') continue;
    for (const [name, cfg] of Object.entries(d.running.interfaces)) {
      if (!cfg.ip || !(cfg.helpers?.length || poolFor(d, cfg.ip.ip))) continue;
      const why = explainL2(topo, { device: pc.id, iface: nic }, d.id, name);
      if (why) return { ...why, reason: `La demande DHCP (broadcast) de ${pc.label} n'atteint pas ${d.label} ${shortIf(name)}. ${why.reason}` };
      if (ifState(topo, d, name) !== 'up') {
        return { device: d.label, iface: name, reason: `L'interface ${name} de ${d.label}, qui devrait répondre au DHCP, n'est pas active.`, hint: `interface ${name}, puis no shutdown.` };
      }
    }
  }
  return {
    device: pc.label, iface: nic,
    reason: `Aucun serveur DHCP n'a répondu à ${pc.label} : aucun routeur de son réseau local n'a de pool DHCP ou de relais (ip helper-address).`,
    hint: 'Configurez un pool sur le routeur passerelle (ip dhcp pool), ou ip helper-address sur son interface. Vérifiez aussi le VLAN du port du laptop.',
  };
}

/** ipconfig /renew : demande DHCP, puis bail ou adresse APIPA. */
export function renewLaptop(net: Network, id: string): DhcpResult {
  const pc = net.devices[id];
  if (!pc || pc.kind !== 'laptop') return { notes: [] };
  const r = dhcpRequest(net, id);
  if (r.noMedia) return r;
  pc.arp = [];
  const mac = pc.ports[0]!.mac;
  pc.ipConfig = r.lease
    ? { mode: 'dhcp', ip: r.lease.ip, mask: r.lease.mask, gateway: r.lease.gateway, dhcpServer: r.lease.server, ...(r.lease.dns ? { dns: r.lease.dns } : {}) }
    : { mode: 'dhcp', ip: apipa(mac), mask: '255.255.0.0', gateway: '' };
  return r;
}

/** ipconfig /release : le bail est rendu au serveur, la carte n'a plus d'adresse. */
export function releaseLaptop(net: Network, id: string): void {
  const pc = net.devices[id];
  if (!pc || pc.kind !== 'laptop') return;
  releaseBindings(net, pc.ports[0]!.mac);
  pc.arp = [];
  pc.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
}

export const isApipa = (ip: string) => ip.startsWith('169.254.');
