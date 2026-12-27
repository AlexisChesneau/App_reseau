// Pare-feu à états : interfaces nommées (nameif) avec niveau de sécurité, table des connexions,
// ACL appliquées en entrée (access-group), NAT d'objet (dynamic interface = PAT, static), routes.

import { evalAcl, flowText, portNames } from './acl';
import { shortIf } from './devices';
import { intToIp, ipToInt, maskToPrefix, networkOf, sameSubnet } from './ip';
import type { Packet, Route } from './l3';
import { dstPort, isError, packetFlow, protoOf, setDstPort, setSrcPort, srcPort } from './nat';
import { ifState, ipInterfacesRaw, type Topo } from './network';
import type { Acl, AclAddr, AclEntry, AclPort, Diagnostic, FirewallDevice, FwConn, FwObject, IosConfig, IfConfig } from './types';

export const FW_PORTS = ['GigabitEthernet0/0', 'GigabitEthernet0/1', 'GigabitEthernet0/2'];
export const FW_HOSTNAME = 'firewall';

/** Configuration d'usine : interfaces éteintes, sans nom ni adresse. */
export function fwFactory(): IosConfig {
  const interfaces: Record<string, IfConfig> = {};
  for (const p of FW_PORTS) interfaces[p] = { shutdown: true };
  return { hostname: FW_HOSTNAME, interfaces };
}

/** Niveau de sécurité par défaut donné par nameif (inside = 100, sinon 0). */
export const defaultLevel = (name: string) => (name.toLowerCase() === 'inside' ? 100 : 0);

export function ifaceByName(fw: FirewallDevice, ifname: string): string | undefined {
  return Object.entries(fw.running.interfaces).find(([, c]) => c.nameif === ifname)?.[0];
}

const level = (fw: FirewallDevice, iface: string) => fw.running.interfaces[iface]?.securityLevel ?? 0;
const nameOf = (fw: FirewallDevice, iface: string) => fw.running.interfaces[iface]?.nameif ?? shortIf(iface);

/** Table de routage du pare-feu : réseaux connectés des interfaces nommées et actives, routes statiques. */
export function fwRoutes(topo: Topo, fw: FirewallDevice): Route[] {
  const up = ipInterfacesRaw(fw).filter((i) => ifState(topo, fw, i.iface) === 'up');
  const routes: Route[] = up.map((i) => ({ type: 'C', network: networkOf(i.ip, i.mask), mask: i.mask, prefix: maskToPrefix(i.mask), iface: i.iface, ad: 0, metric: 0 }));
  for (const r of fw.running.fwRoutes ?? []) {
    const iface = ifaceByName(fw, r.ifname);
    const conn = iface ? up.find((i) => i.iface === iface) : undefined;
    if (!iface || !conn || !sameSubnet(r.gateway, conn.ip, conn.mask)) continue;
    routes.push({ type: 'S', network: r.network, mask: r.mask, prefix: maskToPrefix(r.mask), iface, nextHop: r.gateway, via: r.gateway, ad: 1, metric: r.metric });
  }
  return routes.sort((a, b) => ipToInt(a.network) - ipToInt(b.network) || a.prefix - b.prefix);
}

export function fwLookup(topo: Topo, fw: FirewallDevice, dst: string): Route | undefined {
  let best: Route | undefined;
  for (const r of fwRoutes(topo, fw)) if (sameSubnet(dst, r.network, r.mask) && (!best || r.prefix > best.prefix)) best = r;
  return best;
}

function objMatches(o: FwObject, ip: string): boolean {
  if (o.host) return o.host === ip;
  return !!o.subnet && sameSubnet(ip, o.subnet.ip, o.subnet.mask);
}

/** Le pare-feu répond en ARP pour une adresse publiée en NAT statique sur cette interface. */
export function fwAliasOn(fw: FirewallDevice, iface: string, ifIp: { ip: string; mask: string }, target: string): boolean {
  const name = fw.running.interfaces[iface]?.nameif;
  if (!name || target === ifIp.ip || !sameSubnet(target, ifIp.ip, ifIp.mask)) return false;
  return Object.values(fw.running.objects ?? {}).some((o) => o.nat?.type === 'static' && o.nat.mapped === name && o.nat.ip === target);
}

/** Empreinte de ce qui décide du sort d'un paquet : interfaces, routes, ACL, access-group, objets et NAT. */
export function policyStamp(fw: FirewallDevice): string {
  const c = fw.running;
  const ifs = Object.entries(c.interfaces).map(([n, i]) => [n, i.nameif, i.securityLevel, i.ip?.ip, i.ip?.mask, !!i.shutdown]);
  return JSON.stringify([ifs, c.fwRoutes ?? [], c.acls ?? {}, c.accessGroups ?? [], c.objects ?? {}]);
}

export type FwVerdict = { type: 'pass' } | { type: 'deliver' } | { type: 'drop'; diag: Diagnostic };

const drop = (fw: FirewallDevice, iface: string, reason: string, hint: string): FwVerdict => ({ type: 'drop', diag: { device: fw.label, iface, reason, hint } });

/** Traitement d'un paquet qui arrive sur une interface du pare-feu. Peut réécrire ses adresses (NAT). */
export function fwIngress(topo: Topo, fw: FirewallDevice, ingress: string, p: Packet): FwVerdict {
  const name = fw.running.interfaces[ingress]?.nameif;
  const label = fw.label;
  if (!name) return drop(fw, ingress, `L'interface ${ingress} de ${label} n'a pas de nameif : elle ne fait passer aucun trafic.`, `interface ${ingress}, puis nameif (inside, dmz ou outside) et security-level.`);
  // Simplification assumée : une connexion est oubliée dès que la configuration du pare-feu change.
  // (Sur un vrai pare-feu, une connexion ICMP expire au bout de 2 s : un ping raté avant la NAT ne doit pas
  // bloquer les pings suivants une fois la NAT configurée.)
  const stamp = policyStamp(fw);
  const st = (fw.state ??= {});
  const conns = (st.conns = (st.conns ?? []).filter((x) => x.cfg === stamp));
  const proto = protoOf(p);

  // Message d'erreur ICMP (TTL expiré, injoignable) lié à une connexion : il suit le chemin retour.
  if (isError(p)) {
    const inner = p.inner;
    const c = inner && conns.find((x) => x.outIf === ingress && x.proto === protoOf(inner) && inner.src === x.aOut && srcPort(inner) === x.aOutPort);
    if (c && inner) {
      p.dst = c.a;
      inner.src = c.a;
      setSrcPort(inner, c.aPort);
      inner.dst = c.b;
      return { type: 'pass' };
    }
    if (ipInterfacesRaw(fw).some((i) => i.iface === ingress && i.ip === p.dst)) return { type: 'deliver' };
    return drop(fw, ingress, `${label} rejette un message d'erreur ICMP (${flowText(packetFlow(p))}) qui ne correspond à aucune connexion.`, 'Un pare-feu à états n\'accepte que les messages liés à une connexion de sa table (show conn).');
  }
  // Paquet retour d'une connexion existante.
  // Écho ICMP : une demande n'est jamais la réponse d'une connexion, et inversement (sens de la connexion).
  const back = p.kind === 'echo-request' ? undefined : conns.find((x) => x.outIf === ingress && x.proto === proto && p.src === x.bOut && srcPort(p) === x.bOutPort && p.dst === x.aOut && dstPort(p) === x.aOutPort);
  if (back) {
    back.packets++;
    p.src = back.b;
    setSrcPort(p, back.bPort);
    p.dst = back.a;
    setDstPort(p, back.aPort);
    return { type: 'pass' };
  }
  // Paquet aller d'une connexion existante.
  const fwd = p.kind === 'echo-reply' ? undefined : conns.find((x) => x.inIf === ingress && x.proto === proto && p.src === x.a && srcPort(p) === x.aPort && p.dst === x.b && dstPort(p) === x.bPort);
  if (fwd) {
    fwd.packets++;
    p.src = fwd.aOut;
    setSrcPort(p, fwd.aOutPort);
    p.dst = fwd.bOut;
    setDstPort(p, fwd.bOutPort);
    return { type: 'pass' };
  }
  // Trafic destiné au pare-feu lui-même : seulement l'adresse de l'interface d'arrivée.
  const own = ipInterfacesRaw(fw).find((i) => i.ip === p.dst);
  if (own) {
    if (own.iface === ingress) return { type: 'deliver' };
    return drop(fw, ingress, `${p.dst} est l'adresse de l'interface ${nameOf(fw, own.iface)} de ${label}, mais le paquet arrive par ${name}. Un pare-feu ne répond qu'à l'adresse de l'interface par laquelle on lui parle.`, `Visez l'adresse de l'interface ${name} du pare-feu.`);
  }
  const initiating = p.kind === 'echo-request' || (p.kind === 'data' && (p.proto === 'udp' || !p.ack));
  const flow0 = packetFlow(p);
  if (!initiating) {
    return drop(fw, ingress, `${label} rejette ce paquet (${flowText(flow0)}) : c'est une réponse, mais aucune connexion de sa table ne correspond (show conn).`, 'Un pare-feu à états ne laisse passer une réponse que si la demande est passée par lui : vérifiez que l\'aller traverse bien ce pare-feu.');
  }

  // Nouvelle connexion. NAT statique « entrant » : adresse publiée → adresse réelle.
  const objects = fw.running.objects ?? {};
  let bOut = p.dst;
  let xlate: FwConn['xlate'];
  for (const o of Object.values(objects)) {
    if (o.nat?.type === 'static' && o.nat.mapped === name && o.nat.ip === p.dst && o.host) {
      bOut = o.host;
      xlate = 'static-in';
      break;
    }
  }
  const rt = fwLookup(topo, fw, bOut);
  if (!rt) {
    return drop(fw, ingress, `${label} n'a pas de route vers ${bOut}.`, 'Ajoutez une route : route <interface> <réseau> <masque> <passerelle>, par exemple route outside 0.0.0.0 0.0.0.0 <routeur du FAI>. Vérifiez avec show route.');
  }
  if (rt.iface === ingress) {
    return drop(fw, ingress, `${label} devrait renvoyer ce paquet par l'interface d'arrivée (${name}) : refusé par défaut.`, 'Le trafic qui fait demi-tour sur la même interface n\'est pas géré par le simulateur.');
  }
  const outName = nameOf(fw, rt.iface);
  const flow = { ...flow0, dst: bOut };
  const group = (fw.running.accessGroups ?? []).find((g) => g.ifname === name);
  const acl = group ? fw.running.acls?.[group.acl] : undefined;
  if (group && acl) {
    const v = evalAcl(fw, group.acl, flow);
    if (!v.permit) {
      const line = v.entry ? `ligne ${aclLineNo(acl.entries, v.entry.seq)} « ${fwEntryText(acl, v.entry)} »` : 'deny implicite de fin d\'ACL (aucune ligne ne correspond)';
      return drop(fw, ingress, `${label} refuse ${flowText(flow)} : ACL ${group.acl} (access-group in interface ${name}), ${line}.`,
        `Si ce trafic doit passer, ajoutez une ligne permit à l'ACL ${group.acl} (adresses réelles, avant NAT). Vérifiez avec show access-list.`);
    }
  } else {
    const li = level(fw, ingress);
    const lo = level(fw, rt.iface);
    if (li <= lo) {
      return drop(fw, ingress, `${label} refuse ${flowText(flow)} : il arrive par ${name} (security-level ${li}) et va vers ${outName} (security-level ${lo}). Sans ACL, seul le trafic d'un niveau plus élevé vers un niveau plus bas est autorisé${li === lo ? ' (niveaux égaux : refusé)' : ''}.`,
        `Pour autoriser ce trafic : access-list <nom> extended permit …, puis access-group <nom> in interface ${name}. Les réponses, elles, passent seules (pare-feu à états).`);
    }
  }
  // NAT de la source (object network … nat (réel,publié) …).
  let aOut = p.src;
  let aOutPort = srcPort(p);
  for (const o of Object.values(objects)) {
    const n = o.nat;
    if (!n || n.real !== name || n.mapped !== outName || !objMatches(o, p.src)) continue;
    if (n.type === 'static' && n.ip) {
      aOut = n.ip;
      xlate = 'static';
    } else if (n.type === 'dynamic-interface') {
      const outIp = fw.running.interfaces[rt.iface]?.ip?.ip;
      if (!outIp) break;
      aOut = outIp;
      const taken = (port: number) => conns.some((x) => x.proto === proto && x.aOut === aOut && x.aOutPort === port && !(x.a === p.src && x.aPort === srcPort(p)));
      while (taken(aOutPort)) aOutPort = aOutPort < 1024 && proto !== 'icmp' ? 1024 : aOutPort + 1;
      xlate = 'dynamic';
    }
    break;
  }
  // ICMP : l'identifiant de l'écho tient lieu de port des deux côtés (il est le même dans la demande et la réponse).
  const icmp = proto === 'icmp';
  const c: FwConn = {
    proto, inIf: ingress, outIf: rt.iface, a: p.src, aPort: srcPort(p), b: p.dst, bPort: icmp ? srcPort(p) : dstPort(p),
    aOut, aOutPort, bOut, bOutPort: icmp ? aOutPort : dstPort(p), packets: 1, ...(xlate ? { xlate } : {}), cfg: stamp,
  };
  conns.push(c);
  p.src = aOut;
  setSrcPort(p, aOutPort);
  p.dst = bOut;
  return { type: 'pass' };
}

export function aclLineNo(entries: { seq: number; remark?: string }[], seq: number): number {
  return entries.findIndex((e) => e.seq === seq) + 1;
}

// --- Affichages ----------------------------------------------------------------------

const PROTO = { icmp: 'ICMP', tcp: 'TCP', udp: 'UDP' } as const;

/** Connexions encore valables (créées avec la configuration actuelle). */
export const liveConns = (fw: FirewallDevice): FwConn[] => {
  const stamp = policyStamp(fw);
  return (fw.state?.conns ?? []).filter((c) => c.cfg === stamp);
};

/** show conn */
export function showConn(fw: FirewallDevice): string[] {
  const conns = liveConns(fw);
  const lines = [`${conns.length} in use, ${conns.length} most used`, ''];
  for (const c of conns) {
    // Côté le moins sûr en premier, adresses réelles des deux côtés.
    const low = level(fw, c.inIf) <= level(fw, c.outIf);
    const left = low ? `${nameOf(fw, c.inIf)}  ${c.a}:${c.aPort}` : `${nameOf(fw, c.outIf)}  ${c.bOut}:${c.bOutPort}`;
    const right = low ? `${nameOf(fw, c.outIf)}  ${c.bOut}:${c.bOutPort}` : `${nameOf(fw, c.inIf)}  ${c.a}:${c.aPort}`;
    lines.push(`${PROTO[c.proto]} ${left} ${right}, idle 0:00:00, bytes ${c.packets * (c.proto === 'icmp' ? 32 : 0)}, flags ${c.proto === 'tcp' ? 'UIO' : ''}`.trimEnd());
  }
  return lines;
}

/** show xlate */
export function showXlate(fw: FirewallDevice): string[] {
  const rows: string[] = [];
  for (const [, o] of Object.entries(fw.running.objects ?? {})) {
    if (o.nat?.type === 'static' && o.nat.ip && o.host) rows.push(`NAT from ${o.nat.real}:${o.host} to ${o.nat.mapped}:${o.nat.ip}`, '    flags s idle 0:00:00 timeout 0:00:00');
  }
  for (const c of liveConns(fw)) {
    if (c.xlate !== 'dynamic') continue;
    rows.push(`${PROTO[c.proto]} PAT from ${nameOf(fw, c.inIf)}:${c.a}/${c.aPort} to ${nameOf(fw, c.outIf)}:${c.aOut}/${c.aOutPort} flags ri idle 0:00:00 timeout 0:00:30`);
  }
  const n = rows.filter((r) => !r.startsWith(' ')).length;
  return [`${n} in use, ${n} most used`, 'Flags: D - DNS, e - extended, I - identity, i - dynamic, r - portmap,', '       s - static, T - twice, N - net-to-net', ...rows];
}

/** Masque générique stocké → masque affiché (le pare-feu écrit des masques, pas des wildcards). */
export const wildcardToMask = (w: string) => intToIp(~ipToInt(w) >>> 0);

function fwAddr(a: AclAddr | undefined): string {
  if (!a || 'any' in a) return 'any';
  if (a.wildcard === '0.0.0.0') return `host ${a.ip}`;
  return `${a.ip} ${wildcardToMask(a.wildcard)}`;
}

function fwPort(proto: string | undefined, p: AclPort | undefined): string {
  if (!p || (proto !== 'tcp' && proto !== 'udp')) return '';
  const label = (x: number) => Object.entries(portNames(proto)).find(([, v]) => v === x)?.[0] ?? String(x);
  return ` ${p.op} ${p.ports.map(label).join(' ')}`;
}

/** Ligne d'ACL au format du pare-feu : extended permit tcp any host 192.168.2.10 eq www */
export function fwEntryText(acl: Acl, e: AclEntry): string {
  if (e.remark !== undefined) return `remark ${e.remark}`;
  void acl;
  let s = `extended ${e.action} ${e.proto ?? 'ip'} ${fwAddr(e.src)}${fwPort(e.proto, e.srcPort)} ${fwAddr(e.dst)}${fwPort(e.proto, e.dstPort)}`;
  if (e.icmpType) s += ` ${e.icmpType}`;
  return s;
}

/** show access-list (format du pare-feu, avec les compteurs hitcnt). */
export function showFwAcl(fw: FirewallDevice, only?: string): string[] {
  const lines: string[] = [];
  const hits = fw.state?.aclHits ?? {};
  for (const [name, acl] of Object.entries(fw.running.acls ?? {})) {
    if (only !== undefined && name !== only) continue;
    const real = acl.entries.filter((e) => e.remark === undefined);
    lines.push(`access-list ${name}; ${real.length} elements`);
    acl.entries.forEach((e, i) => {
      if (e.remark !== undefined) lines.push(`access-list ${name} line ${i + 1} remark ${e.remark}`);
      else lines.push(`access-list ${name} line ${i + 1} ${fwEntryText(acl, e)} (hitcnt=${hits[`${name}|${e.seq}`] ?? 0})`);
    });
  }
  return lines;
}

/** running-config du pare-feu. */
export function renderFwConfig(fw: FirewallDevice, cfg: IosConfig): string[] {
  const lines = [': Saved', ':', `hostname ${cfg.hostname}`];
  if (cfg.enableSecret) lines.push(`enable password ${cfg.enableSecret} encrypted`);
  lines.push('names', '!');
  for (const p of fw.ports) {
    const c = cfg.interfaces[p.name];
    if (!c) continue;
    lines.push(`interface ${p.name}`);
    if (c.description) lines.push(` description ${c.description}`);
    if (c.shutdown) lines.push(' shutdown');
    lines.push(c.nameif ? ` nameif ${c.nameif}` : ' no nameif');
    lines.push(c.securityLevel !== undefined ? ` security-level ${c.securityLevel}` : ' no security-level');
    lines.push(c.ip ? ` ip address ${c.ip.ip} ${c.ip.mask}` : ' no ip address');
    lines.push('!');
  }
  const objects = Object.entries(cfg.objects ?? {});
  for (const [n, o] of objects) {
    lines.push(`object network ${n}`);
    if (o.host) lines.push(` host ${o.host}`);
    if (o.subnet) lines.push(` subnet ${o.subnet.ip} ${o.subnet.mask}`);
  }
  for (const [n, acl] of Object.entries(cfg.acls ?? {})) for (const e of acl.entries) lines.push(`access-list ${n} ${fwEntryText(acl, e)}`);
  for (const [n, o] of objects) {
    if (!o.nat) continue;
    lines.push(`object network ${n}`, ` nat (${o.nat.real},${o.nat.mapped}) ${o.nat.type === 'static' ? `static ${o.nat.ip}` : 'dynamic interface'}`);
  }
  for (const g of cfg.accessGroups ?? []) lines.push(`access-group ${g.acl} in interface ${g.ifname}`);
  for (const r of cfg.fwRoutes ?? []) lines.push(`route ${r.ifname} ${r.network} ${r.mask} ${r.gateway} ${r.metric}`);
  lines.push(': end');
  return lines;
}
