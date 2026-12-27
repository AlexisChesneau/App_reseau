// Couche 3 : interfaces IP, table de routage, ARP et acheminement des paquets.

import { entryLine, evalAcl, flowText } from './acl';
import { hostNic, shortIf } from './devices';
import { fwAliasOn, fwIngress, fwLookup, fwRoutes } from './fw';
import { ipToInt, maskToPrefix, networkOf, sameSubnet } from './ip';
import { BROADCAST, explainL2, physicalPath, sendFrame } from './l2';
import { ifState, ipInterfacesRaw, linkAt, type Topo } from './network';
import { hasNat, natAliasOn, natInbound, natOutbound, natRole, packetFlow } from './nat';
import { computeOspf } from './ospf';
import type { Device, Diagnostic, FirewallDevice, IosDevice, RouterDevice, StaticRoute } from './types';
import { isHost, hostWord, WIFI_IF } from './types';
import { wifiStatus } from './wifi';
import { isSubif, isSvi, subifsOf } from './vlan';

export interface IpIf {
  iface: string;
  ip: string;
  mask: string;
  mac: string;
}

export function upIpInterfaces(topo: Topo, d: Device): IpIf[] {
  return ipInterfacesRaw(d).filter((i) => ifState(topo, d, i.iface) === 'up');
}

export function ownsIp(topo: Topo, d: Device, ip: string): boolean {
  return upIpInterfaces(topo, d).some((i) => i.ip === ip);
}

export interface Route {
  type: 'C' | 'S' | 'O';
  network: string;
  mask: string;
  prefix: number;
  /** Interface de sortie. */
  iface: string;
  /** Passerelle affichée (configurée ou apprise). */
  nextHop?: string;
  /** Adresse à résoudre par ARP pour acheminer ; absente = la destination elle-même. */
  via?: string;
  /** Distance administrative et métrique. */
  ad: number;
  metric: number;
}

/** Réseaux directement connectés (interfaces actives). */
function connectedRoutes(topo: Topo, r: IosDevice): Route[] {
  return upIpInterfaces(topo, r).map((i) => ({
    type: 'C' as const, network: networkOf(i.ip, i.mask), mask: i.mask, prefix: maskToPrefix(i.mask), iface: i.iface, ad: 0, metric: 0,
  }));
}

function bestMatch(routes: Route[], dst: string): Route | undefined {
  let best: Route | undefined;
  for (const rt of routes) {
    if (sameSubnet(dst, rt.network, rt.mask) && (!best || rt.prefix > best.prefix || (rt.prefix === best.prefix && rt.ad < best.ad))) best = rt;
  }
  return best;
}

/** Route statique utilisable ? (interface active, ou passerelle joignable : résolution récursive). */
function resolveStatic(topo: Topo, r: IosDevice, s: StaticRoute, others: Route[]): Route | undefined {
  const base = { type: 'S' as const, network: s.network, mask: s.mask, prefix: maskToPrefix(s.mask), ad: s.distance ?? 1, metric: 0 };
  if (s.iface) {
    if (ifState(topo, r, s.iface) !== 'up' || !r.running.interfaces[s.iface]?.ip) return undefined;
    return { ...base, iface: s.iface, nextHop: s.nextHop, via: s.nextHop };
  }
  if (!s.nextHop || ownsIp(topo, r, s.nextHop)) return undefined;
  // On ne résout pas une passerelle par la route par défaut (comportement IOS).
  const pool = others.filter((o) => o.prefix > 0);
  const hop = bestMatch(pool, s.nextHop);
  if (!hop) return undefined;
  return { ...base, iface: hop.iface, nextHop: s.nextHop, via: hop.type === 'C' ? s.nextHop : hop.via };
}

/** Table de routage : connectés (C), statiques (S) et OSPF (O), départagés par distance administrative. */
export function routingTable(topo: Topo, r: IosDevice | FirewallDevice): Route[] {
  if (r.kind === 'firewall') return fwRoutes(topo, r);
  const conn = connectedRoutes(topo, r);
  const ospf: Route[] = r.kind === 'router'
    ? (computeOspf(topo).routes.get(r.id) ?? []).map((o) => ({
        type: 'O' as const, network: o.network, mask: o.mask, prefix: o.prefix, iface: o.iface, nextHop: o.nextHop, via: o.nextHop, ad: 110, metric: o.cost,
      }))
    : [];
  const cfg = r.kind === 'router' ? (r.running.routes ?? []) : [];
  // Plusieurs passes pour les routes dont la passerelle passe par une autre route statique.
  // (Une boucle de routes qui ne s'appuient que sur elles-mêmes ne démarre jamais.)
  let statics: Route[] = [];
  for (let pass = 0; pass < 4; pass++) {
    const cur: Route[] = [];
    for (const s of cfg) {
      const rt = resolveStatic(topo, r, s, [...conn, ...ospf, ...statics, ...cur]);
      if (rt) cur.push(rt);
    }
    statics = cur;
  }
  const byPrefix = new Map<string, Route>();
  for (const rt of [...conn, ...statics, ...ospf]) {
    const k = `${rt.network}/${rt.prefix}`;
    const cur = byPrefix.get(k);
    if (!cur || rt.ad < cur.ad) byPrefix.set(k, rt);
  }
  return [...byPrefix.values()].sort((a, b) => ipToInt(a.network) - ipToInt(b.network) || a.prefix - b.prefix);
}

export function lookupRoute(topo: Topo, r: IosDevice | FirewallDevice, dst: string): Route | undefined {
  return bestMatch(routingTable(topo, r), dst);
}

export type PacketKind = 'echo-request' | 'echo-reply' | 'unreachable' | 'ttl-exceeded' | 'data';

export interface Packet {
  src: string;
  dst: string;
  ttl: number;
  kind: PacketKind;
  /** kind "data" : segment TCP ou datagramme UDP. */
  proto?: 'tcp' | 'udp';
  sport?: number;
  dport?: number;
  /** TCP : segment avec ACK (connexion établie). */
  ack?: boolean;
  /** ICMP echo : identifiant (sert de « port » à la PAT). */
  id?: number;
  /** Message d'erreur ICMP : en-tête du paquet d'origine. */
  inner?: Packet;
}

export type Travel =
  | { type: 'delivered'; device: Device; pkt: Packet; via?: string }
  | {
      type: 'dropped';
      diag: Diagnostic;
      /** Paquet perdu parce qu'un équipement IOS faisait sa résolution ARP (normal). */
      arpPending?: boolean;
      /** Échec local à l'émetteur (pas de passerelle, ARP local sans réponse...). */
      local?: 'host-unreachable' | 'general-failure';
    }
  | {
      type: 'icmp'; router: RouterDevice; error: 'unreachable' | 'ttl-exceeded'; fromIp: string; diag: Diagnostic;
      /** Paquet tel que le routeur l'a vu (pour adresser l'erreur et la rattacher à la NAT). */
      pkt: Packet;
      /** Refus par une ACL (« administratively prohibited »). */
      prohibited?: boolean;
    };

const isIcmpError = (p: Packet) => p.kind === 'unreachable' || p.kind === 'ttl-exceeded';
const copy = (p: Packet): Packet => ({ ...p, inner: p.inner ? { ...p.inner } : undefined });

/** ACL appliquée à une interface : null si le paquet passe, sinon le refus expliqué. */
function filterAcl(r: RouterDevice, name: string, p: Packet, iface: string, dir: 'in' | 'out', replyIface: string, seen: Packet): Travel | null {
  const flow = packetFlow(p);
  const v = evalAcl(r, name, flow);
  if (v.permit) return null;
  const acl = r.running.acls![name]!;
  const line = v.entry ? `la ligne « ${v.entry.seq} ${entryLine(acl, v.entry)} »` : 'le « deny any » implicite de fin d\'ACL (aucune ligne ne correspond)';
  const diag: Diagnostic = {
    device: r.label, iface,
    reason: `${r.label} bloque ce paquet (${flowText(flow)}) : ACL ${name} appliquée en ${dir} sur ${shortIf(iface)}, ${line}.`,
    hint: v.entry
      ? 'Si ce trafic doit passer, corrigez l\'ACL (show access-lists) : la première ligne qui correspond décide, l\'ordre compte. Vérifiez aussi le sens in/out et l\'interface.'
      : 'Une ACL se termine toujours par un « deny any » implicite : ajoutez une ligne permit pour ce trafic, ou vérifiez le sens (in/out) et l\'interface choisie.',
  };
  if (isIcmpError(p)) return { type: 'dropped', diag };
  const fromIp = ipInterfacesRaw(r).find((i) => i.iface === replyIface)?.ip ?? '';
  return { type: 'icmp', router: r, error: 'unreachable', fromIp, diag, pkt: copy(seen), prohibited: true };
}

export const INITIAL_TTL = (d: Device) => (isHost(d) ? 128 : 255);

const fmtNet = (ip: string, mask: string) => `${networkOf(ip, mask)}/${maskToPrefix(mask)}`;

/** Achemine un paquet de son émetteur jusqu'à destination, saut par saut. */
export function travel(topo: Topo, originId: string, original: Packet): Travel {
  const net = topo.net;
  let cur = net.devices[originId];
  let ingress: string | null = null;
  // On travaille sur une copie : la NAT peut réécrire les adresses en chemin.
  const pkt = copy(original);
  for (let guard = 0; cur && guard < 520; guard++) {
    // Un point d'accès est un pont de niveau 2 : il n'a pas d'adresse IP et ne traite pas les paquets.
    if (cur.kind === 'ap') return drop(cur, ingress ?? cur.ports[0]!.name, `${cur.label} est un point d'accès (pont Wi-Fi ↔ Ethernet) : il n'a pas d'adresse IP.`, 'Visez l\'adresse d\'un poste, d\'un serveur ou du routeur.');
    if (cur.kind === 'router' && ingress !== null) {
      const icfg = cur.running.interfaces[ingress];
      if (icfg?.aclIn) {
        const f = filterAcl(cur, icfg.aclIn, pkt, ingress, 'in', ingress, pkt);
        if (f) return f;
      }
      if (icfg?.nat === 'outside') natInbound(cur, pkt);
    }
    if (cur.kind === 'firewall') {
      const fw = cur;
      if (ingress !== null) {
        const v = fwIngress(topo, fw, ingress, pkt);
        if (v.type === 'drop') return { type: 'dropped', diag: v.diag };
        if (v.type === 'deliver') return { type: 'delivered', device: fw, pkt, via: ingress };
      } else if (ownsIp(topo, fw, pkt.dst)) return { type: 'delivered', device: fw, pkt };
      // Un pare-feu ne décrémente pas le TTL par défaut : il est invisible dans un traceroute.
      const route = fwLookup(topo, fw, pkt.dst);
      if (!route) {
        return drop(fw, ingress ?? fw.ports[0]!.name, `${fw.label} n'a pas de route vers ${pkt.dst}.`, 'route <interface> <réseau> <masque> <passerelle> ; vérifiez avec show route.');
      }
      const out = upIpInterfaces(topo, fw).find((i) => i.iface === route.iface);
      if (!out) return drop(fw, route.iface, `Interface ${route.iface} inactive.`, 'no shutdown');
      if (!pkt.src) pkt.src = original.src = out.ip;
      const hop = route.via ?? pkt.dst;
      const r = forward(topo, fw, out, hop, pkt, ingress === null);
      if (r.type !== 'next') return r.result;
      cur = net.devices[r.rx.device];
      ingress = r.rx.iface;
      continue;
    }
    if (ownsIp(topo, cur, pkt.dst)) return { type: 'delivered', device: cur, pkt, via: ingress ?? undefined };
    const name = cur.label;
    let egress: IpIf | undefined;
    let nextHop: string;

    if (isHost(cur) || cur.kind === 'switch') {
      if (ingress !== null) {
        return drop(cur, ingress, `${name} a reçu un paquet pour ${pkt.dst}, mais ${isHost(cur) ? `un ${hostWord(cur)}` : 'un switch de niveau 2'} ne route pas les paquets.`,
          'La passerelle par défaut doit être l\'adresse IP du routeur.');
      }
      const all = ipInterfacesRaw(cur);
      egress = upIpInterfaces(topo, cur)[0];
      if (isHost(cur)) {
        const nic = hostNic(cur).name;
        if (!all.length) return drop(cur, nic, `${name} n'a pas d'adresse IP.`, 'Configurez l\'adresse IP et le masque dans l\'onglet "Carte réseau".', 'general-failure');
        if (nic === WIFI_IF && !linkAt(topo, cur.id, nic)) {
          const w = wifiStatus(net, cur);
          if (w.state !== 'ok' && w.state !== 'off') return drop(cur, nic, w.diag.reason, w.diag.hint, 'general-failure');
        }
        if (!linkAt(topo, cur.id, nic)) return drop(cur, nic, `Le câble réseau de ${name} est débranché.`, `Reliez le ${hostWord(cur)} à un switch ou un routeur.`, 'general-failure');
        if (!egress) return drop(cur, nic, `La liaison de ${name} est inactive.`, 'Vérifiez que le port d\'en face est allumé (no shutdown).', 'general-failure');
        const gw = cur.ipConfig.gateway;
        if (sameSubnet(pkt.dst, egress.ip, egress.mask)) nextHop = pkt.dst;
        else if (!gw) {
          return drop(cur, nic, `${pkt.dst} n'est pas dans le réseau de ${name} (${fmtNet(egress.ip, egress.mask)}) et aucune passerelle n'est configurée.`,
            'Renseignez la passerelle par défaut (adresse du routeur sur ce réseau).', 'general-failure');
        } else if (!sameSubnet(gw, egress.ip, egress.mask)) {
          return drop(cur, nic, `La passerelle ${gw} n'est pas dans le réseau de ${name} (${fmtNet(egress.ip, egress.mask)}).`,
            `Vérifiez l'adresse IP, le masque et la passerelle du ${hostWord(cur)}.`, 'general-failure');
        } else nextHop = gw;
      } else {
        // Switch L2 : il n'émet que par ses interfaces VLAN (SVI), sans routage.
        const svis = all.map((i) => i.iface);
        const first = svis[0] ?? 'Vlan1';
        if (!all.length) return drop(cur, 'Vlan1', `${name} n'a pas d'adresse IP (aucune interface VLAN adressée).`, 'interface vlan 1 (ou le VLAN de gestion), puis ip address et no shutdown.');
        const up = upIpInterfaces(topo, cur);
        if (!up.length) {
          const svi = cur.running.interfaces[first];
          return drop(cur, first, `L'interface ${first} de ${name} n'est pas active.`, svi?.shutdown
            ? `interface ${first.replace('Vlan', 'vlan ')}, puis no shutdown.`
            : `Il faut au moins un port actif dans le VLAN ${first.slice(4)} (port en accès dans ce VLAN ou trunk qui le transporte), et le VLAN doit exister.`);
        }
        egress = up.find((i) => sameSubnet(pkt.dst, i.ip, i.mask));
        nextHop = pkt.dst;
        if (!egress) {
          const e0 = up[0]!;
          const gw = cur.running.defaultGateway;
          const gwIf = gw ? up.find((i) => sameSubnet(gw, i.ip, i.mask)) : undefined;
          if (!gw) {
            return drop(cur, e0.iface, `${pkt.dst} est hors du réseau de gestion de ${name} (${fmtNet(e0.ip, e0.mask)}) et le switch n'a pas de passerelle.`,
              'Sur un switch de niveau 2 : ip default-gateway <adresse du routeur> (en mode config).');
          }
          if (!gwIf) {
            return drop(cur, e0.iface, `La passerelle ${gw} de ${name} n'est pas dans le réseau d'une de ses interfaces VLAN actives.`,
              'Vérifiez ip default-gateway et l\'adresse de l\'interface VLAN de gestion.');
          }
          egress = gwIf;
          nextHop = gw;
        }
      }
      if (!pkt.src) pkt.src = original.src = egress.ip;
    } else {
      if (ingress !== null) {
        pkt.ttl -= 1;
        if (pkt.ttl <= 0) {
          const inIp = ipInterfacesRaw(cur).find((i) => i.iface === ingress)?.ip ?? '';
          return {
            type: 'icmp', router: cur, error: 'ttl-exceeded', fromIp: inIp, pkt: copy(pkt),
            diag: ttlDiag(topo, name, ingress, pkt.dst),
          };
        }
      }
      const route = lookupRoute(topo, cur, pkt.dst);
      if (!route) {
        const diag = noRouteDiag(topo, cur, pkt.dst, ingress);
        if (ingress === null) return { type: 'dropped', diag };
        const inIp = ipInterfacesRaw(cur).find((i) => i.iface === ingress)?.ip ?? '';
        return { type: 'icmp', router: cur, error: 'unreachable', fromIp: inIp, diag, pkt: copy(pkt) };
      }
      egress = upIpInterfaces(topo, cur).find((i) => i.iface === route.iface);
      if (!egress) return drop(cur, route.iface, `Interface ${route.iface} inactive.`, 'no shutdown');
      nextHop = route.via ?? pkt.dst;
      if (!pkt.src) pkt.src = original.src = egress.ip;
      // Trafic qui traverse le routeur : NAT (inside → outside), puis ACL en sortie.
      // (IOS ne filtre pas en sortie les paquets que le routeur émet lui-même.)
      if (ingress !== null) {
        const seen = copy(pkt);
        if (natRole(cur, ingress) === 'inside' && natRole(cur, egress.iface) === 'outside') natOutbound(topo, cur, pkt);
        const ocfg = cur.running.interfaces[egress.iface];
        if (ocfg?.aclOut) {
          const f = filterAcl(cur, ocfg.aclOut, pkt, egress.iface, 'out', ingress, seen);
          if (f) return f;
        }
      }
    }

    const r = forward(topo, cur, egress, nextHop, pkt, ingress === null && nextHop === pkt.dst);
    if (r.type !== 'next') return r.result;
    cur = net.devices[r.rx.device];
    ingress = r.rx.iface;
  }
  return { type: 'dropped', diag: { device: '?', reason: 'Trop de sauts.', hint: 'Boucle de routage probable.' } };
}

/** Comme un client TCP ou DHCP : on retransmet si le paquet s'est perdu pendant une résolution ARP. */
export function travelRetry(topo: Topo, originId: string, pkt: Packet): Travel {
  let r = travel(topo, originId, pkt);
  for (let i = 0; i < 3 && r.type === 'dropped' && r.arpPending; i++) r = travel(topo, originId, pkt);
  return r;
}

/** Résolution ARP du prochain saut puis envoi de la trame. */
function forward(topo: Topo, cur: Device, egress: IpIf, nextHop: string, _pkt: Packet, onLink: boolean): { type: 'next'; rx: { device: string; iface: string } } | { type: 'end'; result: Travel } {
  const name = cur.label;
  const arp = resolveArp(topo, cur, egress, nextHop, onLink);
  if ('diag' in arp) {
    const local = isHost(cur) ? 'host-unreachable' : undefined;
    return { type: 'end', result: { type: 'dropped', diag: arp.diag, local } };
  }
  if (arp.miss && !isHost(cur)) {
    return {
      type: 'end',
      result: {
        type: 'dropped', arpPending: true,
        diag: { device: name, iface: egress.iface, reason: `${name} a dû résoudre ${nextHop} par ARP : ce paquet est perdu pendant la résolution.`, hint: 'Comportement normal des équipements IOS : les paquets suivants passent.' },
      },
    };
  }
  const rx = sendFrame(topo, { device: cur.id, iface: egress.iface }, { srcMac: egress.mac, dstMac: arp.mac })[0];
  if (!rx) {
    // L'adresse MAC était en cache ARP, mais le chemin a changé depuis (port, VLAN, trunk...).
    const owner = findOwners(topo, nextHop)[0];
    const why = owner ? explainL2(topo, { device: cur.id, iface: egress.iface }, owner.device.id, owner.iface) : null;
    return { type: 'end', result: { type: 'dropped', diag: why ?? { device: name, iface: egress.iface, reason: `La trame vers ${nextHop} n'a pas été délivrée.`, hint: 'Vérifiez le câblage, l\'état des ports et les VLAN sur le chemin.' } } };
  }
  return { type: 'next', rx };
}

function drop(d: Device, iface: string, reason: string, hint: string, local?: 'host-unreachable' | 'general-failure'): Travel {
  return { type: 'dropped', diag: { device: d.label, iface, reason, hint }, local };
}

interface ArpOk { mac: string; miss: boolean }

/** Résolution ARP sur une interface : cache, sinon requête en broadcast + réponse. */
export function resolveArp(topo: Topo, d: Device, egress: IpIf, target: string, onLinkDecision: boolean): ArpOk | { diag: Diagnostic } {
  const cached = d.arp.find((e) => e.ip === target && e.iface === egress.iface);
  if (cached) return { mac: cached.mac, miss: false };
  const net = topo.net;
  const rxs = sendFrame(topo, { device: d.id, iface: egress.iface }, { srcMac: egress.mac, dstMac: BROADCAST });
  for (const rx of rxs) {
    const rd = net.devices[rx.device];
    if (!rd) continue;
    const owner = upIpInterfaces(topo, rd).find((i) => i.iface === rx.iface && i.ip === target);
    if (!owner) continue;
    // La cible apprend l'émetteur, puis répond en unicast.
    setArp(rd, egress.ip, egress.mac, rx.iface);
    const back = sendFrame(topo, rx, { srcMac: owner.mac, dstMac: egress.mac });
    if (back.some((b) => b.device === d.id)) {
      setArp(d, target, owner.mac, egress.iface);
      return { mac: owner.mac, miss: true };
    }
  }
  // NAT statique : le routeur (ou le pare-feu) répond pour l'adresse publique traduite.
  for (const rx of rxs) {
    const rd = net.devices[rx.device];
    if (!rd || (rd.kind !== 'router' && rd.kind !== 'firewall')) continue;
    const rif = upIpInterfaces(topo, rd).find((i) => i.iface === rx.iface);
    if (!rif || !(rd.kind === 'router' ? natAliasOn(rd, rif, target) : fwAliasOn(rd, rx.iface, rif, target))) continue;
    setArp(rd, egress.ip, egress.mac, rx.iface);
    const back = sendFrame(topo, rx, { srcMac: rif.mac, dstMac: egress.mac });
    if (back.some((b) => b.device === d.id)) {
      setArp(d, target, rif.mac, egress.iface, true);
      return { mac: rif.mac, miss: true };
    }
  }
  // Proxy ARP (actif par défaut sur IOS) : un routeur répond à la place d'une cible
  // qu'il sait joindre par une autre interface (hors route par défaut).
  for (const rx of rxs) {
    const rd = net.devices[rx.device];
    if (!rd || rd.kind !== 'router') continue;
    const rif = upIpInterfaces(topo, rd).find((i) => i.iface === rx.iface);
    const rt = rif ? lookupRoute(topo, rd, target) : undefined;
    if (!rif || !rt || rt.prefix === 0 || rt.iface === rx.iface) continue;
    // Le demandeur doit être dans le réseau de l'interface qui reçoit la requête.
    if (!sameSubnet(egress.ip, rif.ip, rif.mask)) continue;
    setArp(rd, egress.ip, egress.mac, rx.iface);
    const back = sendFrame(topo, rx, { srcMac: rif.mac, dstMac: egress.mac });
    if (back.some((b) => b.device === d.id)) {
      setArp(d, target, rif.mac, egress.iface, true);
      return { mac: rif.mac, miss: true };
    }
  }
  return { diag: explainArpFailure(topo, d, egress, target, onLinkDecision) };
}

function setArp(d: Device, ip: string, mac: string, iface: string, proxy = false) {
  const e = d.arp.find((x) => x.ip === ip);
  if (e) {
    e.mac = mac;
    e.iface = iface;
    if (proxy) e.proxy = true;
    else delete e.proxy;
  } else d.arp.push(proxy ? { ip, mac, iface, proxy } : { ip, mac, iface });
}

function unnamedFirewallIf(topo: Topo, ip: string): { fw: FirewallDevice; iface: string } | undefined {
  for (const d of Object.values(topo.net.devices)) {
    if (d.kind !== 'firewall') continue;
    for (const [iface, c] of Object.entries(d.running.interfaces)) if (c.ip?.ip === ip && !c.nameif) return { fw: d, iface };
  }
  return undefined;
}

export function isPrivate(ip: string): boolean {
  return sameSubnet(ip, '10.0.0.0', '255.0.0.0') || sameSubnet(ip, '172.16.0.0', '255.240.0.0') || sameSubnet(ip, '192.168.0.0', '255.255.0.0');
}

/** Trouve qui possède une IP (quel que soit l'état de ses interfaces). */
export function findOwners(topo: Topo, ip: string): { device: Device; iface: string; mask: string }[] {
  const res: { device: Device; iface: string; mask: string }[] = [];
  for (const d of Object.values(topo.net.devices)) {
    for (const i of ipInterfacesRaw(d)) if (i.ip === ip) res.push({ device: d, iface: i.iface, mask: i.mask });
  }
  return res;
}

function explainArpFailure(topo: Topo, d: Device, egress: IpIf, target: string, onLinkDecision: boolean): Diagnostic {
  const owners = findOwners(topo, target);
  const isGateway = isHost(d) && d.ipConfig.gateway === target;
  const unnamed = unnamedFirewallIf(topo, target);
  if (!owners.length && unnamed) {
    return {
      device: unnamed.fw.label, iface: unnamed.iface,
      reason: `${target} est configurée sur l'interface ${unnamed.iface} de ${unnamed.fw.label}, mais cette interface n'a pas de nameif : le pare-feu l'ignore.`,
      hint: `interface ${unnamed.iface}, puis nameif <nom> (inside, dmz ou outside) et security-level.`,
    };
  }
  // Passerelle d'une route statique (routeur ou pare-feu) que personne ne possède : c'est la route ou le voisin à corriger.
  const viaRoute = d.kind === 'router'
    ? (d.running.routes ?? []).find((r) => r.nextHop === target)
    : d.kind === 'firewall' ? (d.running.fwRoutes ?? []).find((r) => r.gateway === target) : undefined;
  if (!owners.length && viaRoute) {
    const cmd = d.kind === 'firewall' ? 'route' : 'ip route';
    return {
      device: d.label, iface: egress.iface,
      reason: `Aucune réponse ARP : aucun équipement ne possède l'adresse ${target}, la passerelle d'une route « ${cmd} » de ${d.label}.`,
      hint: `Vérifiez la passerelle de cette route (adresse IP du routeur voisin, show running-config) et l'adresse IP de l'interface d'en face (show ip interface brief sur le voisin).`,
    };
  }
  if (!owners.length) {
    return {
      device: d.label, iface: egress.iface,
      reason: `Aucune réponse ARP : aucun équipement ne possède l'adresse ${target}.`,
      hint: isGateway
        ? `Vérifiez la passerelle de ${d.label} : elle doit être l'adresse IP du routeur sur ce réseau.`
        : 'Vérifiez l\'adresse de destination et la configuration IP de l\'équipement visé.',
    };
  }
  for (const o of owners) {
    const why = explainL2(topo, { device: d.id, iface: egress.iface }, o.device.id, o.iface);
    if (why) return why;
    if (o.device.kind === 'switch' && isSvi(o.iface) && o.device.running.interfaces[o.iface]?.shutdown) {
      return { device: o.device.label, iface: o.iface, reason: `L'interface ${o.iface} de ${o.device.label} est éteinte.`, hint: `interface ${o.iface.replace('Vlan', 'vlan ')}, puis no shutdown.` };
    }
    if (o.device.kind === 'router' && isSubif(o.iface) && o.device.running.interfaces[o.iface]?.shutdown) {
      return { device: o.device.label, iface: o.iface, reason: `La sous-interface ${o.iface} de ${o.device.label} est éteinte.`, hint: `interface ${o.iface}, puis no shutdown.` };
    }
  }
  const o = owners[0]!;
  if (onLinkDecision) {
    return {
      device: d.label, iface: egress.iface,
      reason: `${target} (${o.device.label}) n'est pas sur le même réseau local que ${d.label}. Avec le masque ${egress.mask}, ${d.label} croit pouvoir le joindre directement.`,
      hint: 'Vérifiez le masque : la destination doit être joignable via la passerelle.',
    };
  }
  return {
    device: d.label, iface: egress.iface,
    reason: `Aucune réponse ARP de ${target} (${o.device.label}) : il n'est pas joignable par ${shortIf(egress.iface)}.`,
    hint: 'Vérifiez le câblage et les adresses du réseau.',
  };
}

function noRouteDiag(topo: Topo, r: RouterDevice, dst: string, ingress: string | null): Diagnostic {
  const base = { device: r.label, iface: ingress ?? undefined };
  // L'hôte est-il physiquement à côté, mais dans un autre sous-réseau ? (masque / adresse / sous-interface)
  for (const o of findOwners(topo, dst)) {
    for (const p of r.ports) {
      if (!physicalPath(topo, { device: r.id, iface: p.name }, o.device.id, o.iface)) continue;
      const st = ifState(topo, r, p.name);
      if (st !== 'up') {
        return { ...base, reason: `${r.label} n'a pas de route vers ${dst} : son interface ${p.name} vers ${o.device.label} n'est pas active.`, hint: `interface ${p.name}, puis no shutdown.` };
      }
      const names = [p.name, ...subifsOf(r, p.name)];
      const addressed = names.filter((n) => r.running.interfaces[n]?.ip);
      const subs = names.filter(isSubif);
      if (!addressed.length) {
        return {
          ...base,
          reason: `${r.label} n'a pas de route vers ${dst} : l'interface ${p.name} reliée à ${o.device.label} n'a pas d'adresse IP${subs.length ? ', ni ses sous-interfaces' : ''}.`,
          hint: subs.length ? 'Ajoutez ip address sur la sous-interface du VLAN concerné.' : `interface ${p.name}, puis ip address.`,
        };
      }
      const down = addressed.filter((n) => ifState(topo, r, n) !== 'up');
      const list = addressed.map((n) => {
        const ip = r.running.interfaces[n]!.ip!;
        return `${shortIf(n)} ${ip.ip}/${maskToPrefix(ip.mask)}`;
      }).join(', ');
      return {
        ...base,
        reason: `${r.label} n'a pas de route vers ${dst}. Pourtant ${o.device.label} est relié à ${shortIf(p.name)} (${list}), mais dans un autre sous-réseau${down.length ? ` ou sur une interface inactive (${down.map(shortIf).join(', ')})` : ''}.`,
        hint: subs.length
          ? `Il faut une sous-interface dans le réseau de ${o.device.label} : interface ${p.name}.<vlan>, encapsulation dot1Q <vlan>, ip address. Vérifiez aussi l'adresse et le masque de ${o.device.label}.`
          : `Vérifiez l'adresse et le masque de ${o.device.label} et de ${r.label} ${shortIf(p.name)} : ils doivent être dans le même réseau.`,
      };
    }
  }
  return { ...base, ...missingRouteText(topo, r, dst) };
}

/**
 * TTL épuisé. Cause fréquente d'une boucle : le réseau de destination est sur une interface éteinte ;
 * son routeur le renvoie alors par sa route par défaut, vers le routeur qui le lui a envoyé.
 */
function ttlDiag(topo: Topo, name: string, ingress: string, dst: string): Diagnostic {
  for (const d of Object.values(topo.net.devices)) {
    if (d.kind !== 'router') continue;
    for (const [iface, c] of Object.entries(d.running.interfaces)) {
      if (!c.ip || !sameSubnet(dst, c.ip.ip, c.ip.mask)) continue;
      const st = ifState(topo, d, iface);
      if (st === 'up') continue;
      return {
        device: name, iface,
        reason: `TTL épuisé sur ${name} : le paquet tourne en boucle. Cause : le réseau de ${dst} est sur l'interface ${shortIf(iface)} de ${d.label}, qui n'est pas active (${st === 'admin' ? 'shutdown' : 'down'}). Sans elle, ${d.label} renvoie ces paquets par une autre route (route par défaut), d'où la boucle.`,
        hint: st === 'admin' ? `Sur ${d.label} : interface ${iface}, puis no shutdown.` : `Vérifiez le câble de ${d.label} ${shortIf(iface)} et l'équipement d'en face.`,
      };
    }
  }
  return { device: name, iface: ingress, reason: `TTL épuisé sur ${name}.`, hint: 'Normal pour tracert. Sinon, cherchez une boucle de routage.' };
}

/** Explication d'une route manquante, avec la commande à taper quand on peut la deviner. */
function missingRouteText(topo: Topo, r: RouterDevice, dst: string): { reason: string; hint: string } {
  const owner = findOwners(topo, dst)[0];
  const mask = owner?.mask;
  const where = owner && mask ? ` (réseau ${networkOf(dst, mask)}/${maskToPrefix(mask)}, côté ${owner.device.label})` : '';
  let reason = `${r.label} n'a aucune route vers ${dst} dans sa table de routage${where}.`;
  // Route statique configurée, mais inactive (elle n'entre pas dans la table) : dire pourquoi.
  const inactive = (r.running.routes ?? []).find((s) => sameSubnet(dst, s.network, s.mask));
  if (inactive) {
    const cmd = `ip route ${inactive.network} ${inactive.mask} ${[inactive.iface, inactive.nextHop].filter(Boolean).join(' ')}`;
    const head = `${reason} La route « ${cmd} » est bien configurée, mais inactive`;
    if (inactive.iface) {
      const st = ifState(topo, r, inactive.iface);
      return st !== 'up'
        ? { reason: `${head} : son interface ${shortIf(inactive.iface)} n'est pas active (${st === 'admin' ? 'shutdown' : 'câble absent ou équipement d\'en face éteint'}).`, hint: `Activez ${inactive.iface} (no shutdown) et vérifiez l'autre extrémité du câble. Vérifiez avec show ip interface brief.` }
        : { reason: `${head} : son interface ${shortIf(inactive.iface)} n'a pas d'adresse IP.`, hint: `interface ${inactive.iface}, puis ip address.` };
    }
    const hop = inactive.nextHop ?? '';
    if (ownsIp(topo, r, hop)) return { reason: `${head} : la passerelle ${hop} est une adresse de ${r.label} lui-même.`, hint: 'La passerelle doit être l\'adresse du routeur voisin, de l\'autre côté du lien.' };
    const onIf = Object.entries(r.running.interfaces).find(([, c]) => c.ip && sameSubnet(hop, c.ip.ip, c.ip.mask));
    if (onIf) {
      const st = ifState(topo, r, onIf[0]);
      return {
        reason: `${head} : la passerelle ${hop} est dans le réseau de ${shortIf(onIf[0])}, mais cette interface n'est pas active (${st === 'admin' ? 'shutdown' : 'down : câble absent, ou interface d\'en face éteinte'}).`,
        hint: st === 'admin' ? `interface ${onIf[0]}, puis no shutdown.` : `Vérifiez le câble de ${shortIf(onIf[0])} et l'interface d'en face (no shutdown). Vérifiez avec show ip interface brief.`,
      };
    }
    return {
      reason: `${head} : la passerelle ${hop} n'est dans aucun des réseaux de ${r.label}.`,
      hint: 'La passerelle doit être l\'adresse du routeur voisin sur un réseau directement connecté (show ip interface brief). Corrigez avec no ip route … puis ip route ….',
    };
  }
  // Problème OSPF sur ce routeur ?
  const issue = r.running.ospf ? computeOspf(topo).issues.find((i) => i.device === r.label || i.peer === r.label) : undefined;
  if (issue) {
    return {
      reason: `${reason} OSPF ne forme pas de voisinage entre ${issue.device} et ${issue.peer} : ${issue.reason}`,
      hint: `${issue.hint} Vérifiez avec show ip ospf neighbor.`,
    };
  }
  if (r.running.ospf && !computeOspf(topo).neighbors.get(r.id)?.length) reason += ` OSPF est configuré sur ${r.label}, mais il n'a aucun voisin.`;
  // Adresse privée qui aurait dû être traduite par la NAT d'un autre routeur ?
  const natR = isPrivate(dst) ? Object.values(topo.net.devices).find((d): d is RouterDevice => d.kind === 'router' && d.id !== r.id && hasNat(d)) : undefined;
  if (natR) {
    return {
      reason: `${reason} ${dst} est une adresse privée : elle aurait dû être traduite par la NAT de ${natR.label}.`,
      hint: `Sur ${natR.label} : ip nat inside (côté LAN) et ip nat outside (côté extérieur) sur les bonnes interfaces, et l'ACL de la NAT doit autoriser ${dst}. Vérifiez avec show ip nat translations.`,
    };
  }
  // Routeur voisin (réseau partagé) qui sait joindre la destination : passerelle suggérée.
  if (mask) {
    const mine = upIpInterfaces(topo, r);
    for (const d of Object.values(topo.net.devices)) {
      if (d.kind !== 'router' || d.id === r.id) continue;
      const knows = upIpInterfaces(topo, d).some((i) => sameSubnet(dst, i.ip, i.mask)) || !!lookupRoute(topo, d, dst);
      if (!knows) continue;
      const shared = upIpInterfaces(topo, d).find((i) => mine.some((m) => m.mask === i.mask && sameSubnet(m.ip, i.ip, i.mask)));
      if (shared) {
        return {
          reason,
          hint: `Ajoutez une route sur ${r.label} : ip route ${networkOf(dst, mask)} ${mask} ${shared.ip} (ou une route par défaut, ou OSPF). Vérifiez avec show ip route.`,
        };
      }
    }
  }
  return { reason, hint: 'Ajoutez une route statique (ip route réseau masque passerelle), une route par défaut ou OSPF. Vérifiez avec show ip route.' };
}
