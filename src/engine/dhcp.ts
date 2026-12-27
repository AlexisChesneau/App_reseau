// DHCP : serveur sur le routeur (ip dhcp pool) ou sur un serveur (service DHCP), relais (ip helper-address), client sur les postes.

import { evalAcl } from './acl';
import { hostNic, shortIf } from './devices';
import { broadcastOf, intToIp, ipToInt, isIpv4, isValidMask, maskToPrefix, networkOf, sameSubnet } from './ip';
import { BROADCAST, explainL2, sendFrame } from './l2';
import { travelRetry, upIpInterfaces, type Packet } from './l3';
import { analyze, ifState, ipInterfacesRaw, settle, type Topo } from './network';
import type { Device, Diagnostic, HostDevice, LaptopDevice, Network, RouterDevice } from './types';
import { isHost } from './types';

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

/** Équipement qui peut distribuer des adresses : routeur (ip dhcp pool) ou serveur (service DHCP). */
export type DhcpServerDevice = RouterDevice | HostDevice;

/** Plage d'adresses d'un pool, quelle que soit la façon dont il est configuré. */
interface Scope {
  name: string;
  network: string;
  mask: string;
  gateway?: string;
  dns?: string;
  first: number;
  last: number;
}

const isDhcpServer = (d: Device | undefined): d is DhcpServerDevice => !!d && (d.kind === 'router' || d.kind === 'server');

/** Pools actifs : ceux du routeur, ou ceux du serveur si son service DHCP est allumé. */
function scopesOf(d: DhcpServerDevice): Scope[] {
  if (d.kind === 'router') {
    return Object.entries(d.running.dhcpPools ?? {}).flatMap(([name, p]) => (p.network && p.mask
      ? [{ name, network: networkOf(p.network, p.mask), mask: p.mask, gateway: p.defaultRouter, dns: p.dns, first: ipToInt(networkOf(p.network, p.mask)) + 1, last: ipToInt(broadcastOf(p.network, p.mask)) - 1 }]
      : []));
  }
  const svc = d.services?.dhcp;
  if (!svc?.on) return [];
  return svc.pools.flatMap((p) => {
    if (!isIpv4(p.start) || !isValidMask(p.mask)) return [];
    const first = ipToInt(p.start);
    const last = Math.min(first + Math.max(0, p.max) - 1, ipToInt(broadcastOf(p.start, p.mask)) - 1);
    return [{ name: p.name, network: networkOf(p.start, p.mask), mask: p.mask, gateway: p.gateway || undefined, dns: p.dns || undefined, first, last }];
  });
}

/** Pool dont le réseau contient l'adresse (interface qui reçoit, ou giaddr du relais). */
function scopeFor(d: DhcpServerDevice, ip: string): Scope | undefined {
  return scopesOf(d).find((p) => sameSubnet(ip, p.network, p.mask));
}

function excluded(d: DhcpServerDevice, ip: string): boolean {
  if (d.kind !== 'router') return false;
  const n = ipToInt(ip);
  return (d.running.dhcpExcluded ?? []).some((e) => n >= ipToInt(e.low) && n <= ipToInt(e.high ?? e.low));
}

/** Première adresse libre du pool (hors exclusions, adresses déjà attribuées ou déjà utilisées sur le réseau). */
function allocate(net: Network, d: DhcpServerDevice, scope: Scope, mac: string): string | null {
  const bindings = d.state?.dhcpBindings ?? [];
  const inScope = (ip: string) => ipToInt(ip) >= scope.first && ipToInt(ip) <= scope.last;
  const mine = bindings.find((b) => b.mac === mac && b.pool === scope.name);
  if (mine && inScope(mine.ip) && !excluded(d, mine.ip)) return mine.ip;
  const used = new Set(bindings.filter((b) => b.mac !== mac).map((b) => b.ip));
  // Détection de conflit (le serveur vérifie avant d'attribuer) : adresses déjà configurées ailleurs.
  for (const o of Object.values(net.devices)) {
    for (const i of ipInterfacesRaw(o)) if (!(isHost(o) && hostNic(o).mac === mac)) used.add(i.ip);
  }
  for (let n = scope.first; n <= scope.last; n++) {
    const ip = intToIp(n);
    if (!used.has(ip) && !excluded(d, ip)) return ip;
  }
  return null;
}

function bind(d: DhcpServerDevice, ip: string, mac: string, pool: string) {
  const list = ((d.state ??= {}).dhcpBindings ??= []);
  const i = list.findIndex((b) => b.mac === mac && b.pool === pool);
  const b = { ip, mac, pool, expires: Date.now() + LEASE_MS };
  if (i >= 0) list[i] = b;
  else list.push(b);
}

/** Retire les baux de ce client chez tous les serveurs (DHCPRELEASE). */
export function releaseBindings(net: Network, mac: string): void {
  for (const d of Object.values(net.devices)) {
    if (isDhcpServer(d) && d.state?.dhcpBindings) d.state.dhcpBindings = d.state.dhcpBindings.filter((b) => b.mac !== mac);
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
  server: DhcpServerDevice;
  scope: Scope;
  ip: string;
  /** Adresse du serveur vue par le client (interface, ou adresse du helper). */
  serverIp: string;
}

/** Service DHCP éteint sur un serveur qui reçoit la demande. */
function dhcpOff(srv: HostDevice, how: string): Diagnostic {
  return {
    device: srv.label,
    reason: `${how} arrive sur le serveur ${srv.label}, mais son service DHCP est désactivé.`,
    hint: `Sur ${srv.label} : onglet Services, activez DHCP et créez un pool pour ce réseau.`,
  };
}

/** Demande DHCP complète (DISCOVER, OFFER, REQUEST, ACK), avec relais si besoin. */
export function dhcpRequest(net: Network, laptopId: string): DhcpResult {
  settle(net);
  const topo = analyze(net);
  const pc = net.devices[laptopId] as LaptopDevice | undefined;
  const notes: string[] = [];
  if (!pc || !isHost(pc)) return { notes };
  const nic = hostNic(pc);
  if (ifState(topo, pc, nic.name) !== 'up') return { noMedia: true, notes };

  const problems: Diagnostic[] = [];
  let offer: Offer | undefined;
  const rxs = sendFrame(topo, { device: pc.id, iface: nic.name }, { srcMac: nic.mac, dstMac: BROADCAST });
  for (const rx of rxs) {
    const rd = net.devices[rx.device];
    // Serveur du même réseau : il reçoit le broadcast directement.
    if (rd?.kind === 'server') {
      const sif = upIpInterfaces(topo, rd)[0];
      if (!sif || rd.ipConfig.mode !== 'static') continue;
      if (!rd.services?.dhcp.on) {
        if (rd.services?.dhcp.pools.length) problems.push(dhcpOff(rd, `La demande DHCP de ${pc.label}`));
        continue;
      }
      const scope = scopeFor(rd, sif.ip);
      if (!scope) {
        problems.push(noServerScope(rd, sif.ip, sif.mask, `La demande DHCP de ${pc.label}`));
        continue;
      }
      const ip = allocate(net, rd, scope, nic.mac);
      if (ip) {
        offer = { server: rd, scope, ip, serverIp: sif.ip };
        break;
      }
      problems.push(poolFull(rd, scope.name, ''));
      continue;
    }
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
    const local = scopeFor(rd, rif.ip);
    if (local) {
      const ip = allocate(net, rd, local, nic.mac);
      if (ip) {
        offer = { server: rd, scope: local, ip, serverIp: rif.ip };
        break;
      }
      problems.push(poolFull(rd, local.name, rx.iface));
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
    // Un serveur DHCP du même réseau a peut-être répondu : le routeur sans pool n'est pas un problème.
    if (!rxs.some((x) => net.devices[x.device]?.kind === 'server')) problems.push(noServerHere(rd, rx.iface, rif.ip, rif.mask));
  }

  if (!offer) {
    const diag = problems[0] ?? noReceiver(topo, pc);
    return { diag, notes };
  }
  const { scope } = offer;
  const where = offer.server.kind === 'server' ? 'Services de ' + offer.server.label : `${offer.server.label}`;
  // Le client change de serveur ou de réseau : l'ancien bail est libéré.
  releaseBindings(net, nic.mac);
  bind(offer.server, offer.ip, nic.mac, scope.name);
  const lease: DhcpLease = { ip: offer.ip, mask: scope.mask, gateway: scope.gateway ?? '', dns: scope.dns, server: offer.serverIp };
  const fix = offer.server.kind === 'server' ? 'renseignez la passerelle du pool (onglet Services)' : 'ajoutez default-router dans le pool';
  if (!scope.gateway) notes.push(`Bail obtenu, mais le pool ${scope.name} de ${offer.server.label} ne donne pas de passerelle : ${fix}.`);
  else if (!sameSubnet(scope.gateway, offer.ip, scope.mask)) notes.push(`La passerelle du pool ${scope.name} (${scope.gateway}, ${where}) n'est pas dans le réseau ${fmtNet(offer.ip, scope.mask)} : vérifiez-la.`);
  return { lease, notes };
}

/** Relais : le routeur transmet la demande en unicast au serveur (giaddr = son interface), et la réponse doit revenir. */
function relay(net: Network, topo: Topo, rd: RouterDevice, giaddr: string, iface: string, helper: string, mac: string, problems: Diagnostic[]): Offer | undefined {
  const req: Packet = { src: giaddr, dst: helper, ttl: 255, kind: 'data', proto: 'udp', sport: 67, dport: 67 };
  const go = travelRetry(topo, rd.id, req);
  if (go.type !== 'delivered') {
    // Adresse du relais qui n'appartient à aucun équipement : c'est elle qu'il faut corriger, pas le routage.
    const owned = Object.values(net.devices).some((d) => (!isHost(d) || d.kind === 'server') && ipInterfacesRaw(d).some((i) => i.ip === helper));
    problems.push({
      ...go.diag,
      reason: `${rd.label} relaie la demande DHCP vers ${helper} (ip helper-address sur ${shortIf(iface)}), mais elle n'arrive pas. ${owned ? go.diag.reason : `Aucun équipement n'a l'adresse ${helper}.`}`,
      ...(owned ? {} : { hint: `Vérifiez l'adresse de ip helper-address sur ${rd.label} ${shortIf(iface)} : ce doit être l'adresse IP du serveur DHCP (no ip helper-address ${helper}, puis ip helper-address <adresse du serveur>).` }),
    });
    return undefined;
  }
  const srv = go.device;
  if (srv.kind === 'server' && !srv.services?.dhcp.on) {
    problems.push(dhcpOff(srv, `La demande relayée par ${rd.label}`));
    return undefined;
  }
  if (!isDhcpServer(srv)) {
    problems.push({
      device: srv.label,
      reason: `La demande relayée par ${rd.label} arrive sur ${srv.label} (${helper}), qui n'est pas un serveur DHCP.`,
      hint: 'ip helper-address doit indiquer l\'adresse du serveur DHCP (un serveur avec le service DHCP, ou un routeur avec un pool).',
    });
    return undefined;
  }
  const found = scopeFor(srv, giaddr);
  if (!found) {
    if (srv.kind !== 'router') {
      problems.push(noServerScope(srv, giaddr, ipMaskOf(rd, iface), `La demande relayée par ${rd.label} (giaddr ${giaddr})`));
      return undefined;
    }
    const pools = Object.entries(srv.running.dhcpPools ?? {});
    problems.push({
      device: srv.label,
      reason: `${srv.label} reçoit la demande relayée par ${rd.label} (giaddr ${giaddr}), mais aucun de ses pools ne couvre ${giaddr}${pools.length ? ` (pools : ${pools.map(([n, p]) => `${n} ${p.network && p.mask ? fmtNet(p.network, p.mask) : 'sans network'}`).join(', ')})` : ' (aucun pool)'}.`,
      hint: `Le serveur choisit le pool d'après l'adresse du relais : créez sur ${srv.label} un pool avec network ${networkOf(giaddr, ipMaskOf(rd, iface))} ${ipMaskOf(rd, iface)}.`,
    });
    return undefined;
  }
  const ip = allocate(net, srv, found, mac);
  if (!ip) {
    problems.push(poolFull(srv, found.name, ''));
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
  return { server: srv, scope: found, ip, serverIp: helper };
}

function ipMaskOf(r: RouterDevice, iface: string): string {
  return r.running.interfaces[iface]?.ip?.mask ?? '255.255.255.0';
}

function poolFull(d: DhcpServerDevice, pool: string, iface: string): Diagnostic {
  return {
    device: d.label, iface: iface || undefined,
    reason: `Le pool ${pool} de ${d.label} n'a plus d'adresse libre (${d.kind === 'server' ? 'nombre maximal de clients atteint, ou adresses déjà utilisées' : 'exclusions, baux déjà attribués ou adresses déjà utilisées'}).`,
    hint: d.kind === 'server'
      ? `Sur ${d.label} : onglet Services, augmentez le nombre maximal de clients du pool ou changez sa première adresse.`
      : 'Vérifiez ip dhcp excluded-address et show ip dhcp binding (clear ip dhcp binding * pour libérer les baux).',
  };
}

/** Serveur DHCP allumé, mais aucun de ses pools ne couvre le réseau du client. */
function noServerScope(srv: HostDevice, ip: string, mask: string, how: string): Diagnostic {
  const pools = srv.services?.dhcp.pools ?? [];
  return {
    device: srv.label,
    reason: `${how} arrive sur le serveur ${srv.label}, mais aucun de ses pools DHCP ne couvre le réseau ${fmtNet(ip, mask)}${pools.length ? ` (pools : ${pools.map((p) => `${p.name} à partir de ${p.start}/${isValidMask(p.mask) ? maskToPrefix(p.mask) : '?'}`).join(', ')})` : ' (aucun pool)'}.`,
    hint: `Sur ${srv.label} : onglet Services, créez un pool dont la première adresse et le masque sont dans le réseau ${fmtNet(ip, mask)}.`,
  };
}

function noServerHere(r: RouterDevice, iface: string, ip: string, mask: string): Diagnostic {
  const pools = Object.entries(r.running.dhcpPools ?? {});
  const net = fmtNet(ip, mask);
  const detail = pools.length
    ? ` Ses pools ne couvrent pas ce réseau : ${pools.map(([n, p]) => (p.network && p.mask ? `${n} = ${fmtNet(p.network, p.mask)}` : `${n} sans commande network`)).join(', ')}.`
    : '';
  // Erreur classique : le relais est configuré, mais sur une autre interface (souvent celle du côté du serveur).
  const elsewhere = Object.entries(r.running.interfaces).filter(([n, c]) => n !== iface && c.helpers?.length);
  if (elsewhere.length) {
    const [n, c] = elsewhere[0]!;
    return {
      device: r.label, iface,
      reason: `${r.label} reçoit la demande DHCP sur ${shortIf(iface)} (${net}), mais n'a pas de ip helper-address sur cette interface : il est configuré sur ${shortIf(n)}. Le relais se configure sur l'interface où arrivent les demandes des clients, pas du côté du serveur.${detail}`,
      hint: `Sur ${r.label} : interface ${shortIf(iface)}, puis ip helper-address ${c.helpers![0]} (et no ip helper-address ${c.helpers![0]} sur ${shortIf(n)} s'il n'y a pas de clients de ce côté).`,
    };
  }
  return {
    device: r.label, iface,
    reason: `${r.label} reçoit la demande DHCP sur ${shortIf(iface)} (${net}), mais n'a ni pool DHCP pour ce réseau, ni ip helper-address.${detail}`,
    hint: `Créez un pool (ip dhcp pool <nom>, puis network ${networkOf(ip, mask)} ${mask} et default-router ${ip}), ou relayez vers un serveur avec ip helper-address sur ${shortIf(iface)}.`,
  };
}

/** Personne n'a reçu le broadcast : on cherche ce qui sépare le poste des serveurs ou relais possibles. */
function noReceiver(topo: Topo, pc: LaptopDevice): Diagnostic {
  const nic = hostNic(pc).name;
  for (const d of Object.values(topo.net.devices)) {
    if (d.kind === 'server' && d.services?.dhcp.on && d.ipConfig.ip) {
      const why = explainL2(topo, { device: pc.id, iface: nic }, d.id, hostNic(d).name);
      if (why) return { ...why, reason: `La demande DHCP (broadcast) de ${pc.label} n'atteint pas le serveur ${d.label}. ${why.reason}` };
      continue;
    }
    if (d.kind !== 'router') continue;
    for (const [name, cfg] of Object.entries(d.running.interfaces)) {
      if (!cfg.ip || !(cfg.helpers?.length || scopeFor(d, cfg.ip.ip))) continue;
      const why = explainL2(topo, { device: pc.id, iface: nic }, d.id, name);
      if (why) return { ...why, reason: `La demande DHCP (broadcast) de ${pc.label} n'atteint pas ${d.label} ${shortIf(name)}. ${why.reason}` };
      if (ifState(topo, d, name) !== 'up') {
        return { device: d.label, iface: name, reason: `L'interface ${name} de ${d.label}, qui devrait répondre au DHCP, n'est pas active.`, hint: `interface ${name}, puis no shutdown.` };
      }
    }
  }
  return {
    device: pc.label, iface: nic,
    reason: `Aucun serveur DHCP n'a répondu à ${pc.label} : aucun routeur ni serveur de son réseau local ne distribue d'adresses (pool DHCP, service DHCP d'un serveur ou relais ip helper-address).`,
    hint: 'Configurez un pool sur le routeur passerelle (ip dhcp pool), le service DHCP d\'un serveur du réseau, ou ip helper-address sur l\'interface du routeur. Vérifiez aussi le VLAN du port du poste.',
  };
}

/** ipconfig /renew : demande DHCP, puis bail ou adresse APIPA. */
export function renewLaptop(net: Network, id: string): DhcpResult {
  const pc = net.devices[id];
  if (!pc || !isHost(pc)) return { notes: [] };
  const r = dhcpRequest(net, id);
  if (r.noMedia) return r;
  pc.arp = [];
  const mac = hostNic(pc).mac;
  pc.ipConfig = r.lease
    ? { mode: 'dhcp', ip: r.lease.ip, mask: r.lease.mask, gateway: r.lease.gateway, dhcpServer: r.lease.server, ...(r.lease.dns ? { dns: r.lease.dns } : {}) }
    : { mode: 'dhcp', ip: apipa(mac), mask: '255.255.0.0', gateway: '' };
  return r;
}

/** ipconfig /release : le bail est rendu au serveur, la carte n'a plus d'adresse. */
export function releaseLaptop(net: Network, id: string): void {
  const pc = net.devices[id];
  if (!pc || !isHost(pc)) return;
  releaseBindings(net, hostNic(pc).mac);
  pc.arp = [];
  pc.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
}

export const isApipa = (ip: string) => ip.startsWith('169.254.');
