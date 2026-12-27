// NAT statique et PAT (overload) : traduction des adresses entre interfaces inside et outside.

import { evalAcl, type Flow } from './acl';
import { sameSubnet } from './ip';
import type { Packet } from './l3';
import { ifState, type Topo } from './network';
import type { NatEntry, RouterDevice } from './types';

export function natRole(r: RouterDevice, iface: string): 'inside' | 'outside' | undefined {
  return r.running.interfaces[iface]?.nat;
}

export function packetFlow(p: Packet): Flow {
  switch (p.kind) {
    case 'echo-request': return { proto: 'icmp', src: p.src, dst: p.dst, icmpType: 'echo' };
    case 'echo-reply': return { proto: 'icmp', src: p.src, dst: p.dst, icmpType: 'echo-reply' };
    case 'unreachable': return { proto: 'icmp', src: p.src, dst: p.dst, icmpType: 'unreachable' };
    case 'ttl-exceeded': return { proto: 'icmp', src: p.src, dst: p.dst, icmpType: 'time-exceeded' };
    case 'data': return { proto: p.proto ?? 'udp', src: p.src, dst: p.dst, sport: p.sport, dport: p.dport, ack: p.ack };
  }
}

export const protoOf = (p: Packet): NatEntry['proto'] => (p.kind === 'data' ? (p.proto ?? 'udp') : 'icmp');
/** « Port » d'un paquet : port TCP/UDP, ou identifiant d'un écho ICMP. */
export const srcPort = (p: Packet) => (p.kind === 'data' ? (p.sport ?? 0) : (p.id ?? 0));
export const dstPort = (p: Packet) => (p.kind === 'data' ? (p.dport ?? 0) : (p.id ?? 0));
export function setSrcPort(p: Packet, v: number) {
  if (p.kind === 'data') p.sport = v;
  else p.id = v;
}
export function setDstPort(p: Packet, v: number) {
  if (p.kind === 'data') p.dport = v;
  else p.id = v;
}

export const isError = (p: Packet) => p.kind === 'unreachable' || p.kind === 'ttl-exceeded';

function table(r: RouterDevice): NatEntry[] {
  return ((r.state ??= {}).nat ??= []);
}

/** Paquet qui passe d'une interface inside à une interface outside : on traduit la source. */
export function natOutbound(topo: Topo, r: RouterDevice, p: Packet): void {
  const cfg = r.running.nat;
  if (!cfg) return;
  const st = cfg.statics.find((s) => s.local === p.src);
  if (isError(p)) {
    if (st) p.src = st.global;
    return;
  }
  const proto = protoOf(p);
  const lport = srcPort(p);
  const tbl = table(r);
  let e = tbl.find((x) => x.proto === proto && x.insideLocal === p.src && x.localPort === lport && x.outside === p.dst && x.outsidePort === dstPort(p));
  if (!e) {
    let global: string | undefined;
    if (st) global = st.global;
    else {
      const flow = packetFlow(p);
      for (const o of cfg.overload) {
        if (!r.running.acls?.[o.acl] || !evalAcl(r, o.acl, flow).permit) continue;
        const ip = r.running.interfaces[o.iface]?.ip?.ip;
        if (ip && ifState(topo, r, o.iface) === 'up') {
          global = ip;
          break;
        }
      }
    }
    if (!global) return;
    // PAT : on garde le port d'origine s'il est libre, sinon on en prend un autre.
    let gport = lport;
    const taken = (g: number) => tbl.some((x) => x.proto === proto && x.insideGlobal === global && x.globalPort === g && !(x.insideLocal === p.src && x.localPort === lport));
    if (!st) while (taken(gport)) gport = gport < 1024 && proto !== 'icmp' ? 1024 : gport + 1;
    e = { proto, insideLocal: p.src, insideGlobal: global, localPort: lport, globalPort: gport, outside: p.dst, outsidePort: dstPort(p) };
    tbl.push(e);
  }
  p.src = e.insideGlobal;
  setSrcPort(p, e.globalPort);
}

/** Paquet reçu sur une interface outside : on retrouve l'adresse interne (réponse, ou NAT statique). */
export function natInbound(r: RouterDevice, p: Packet): void {
  const cfg = r.running.nat;
  const tbl = r.state?.nat ?? [];
  if (isError(p) && p.inner) {
    // Message d'erreur ICMP : on le rattache au paquet d'origine qu'il contient.
    const inner = p.inner;
    const e = tbl.find((x) => x.proto === protoOf(inner) && x.insideGlobal === inner.src && x.globalPort === srcPort(inner));
    const st = cfg?.statics.find((s) => s.global === p.dst);
    if (e) {
      p.dst = e.insideLocal;
      inner.src = e.insideLocal;
      setSrcPort(inner, e.localPort);
    } else if (st) p.dst = st.local;
    return;
  }
  const proto = protoOf(p);
  const e = tbl.find((x) => x.proto === proto && x.insideGlobal === p.dst && x.globalPort === dstPort(p) && x.outside === p.src);
  if (e) {
    p.dst = e.insideLocal;
    setDstPort(p, e.localPort);
    return;
  }
  const st = cfg?.statics.find((s) => s.global === p.dst);
  if (!st || isError(p)) return;
  // Connexion ouverte depuis l'extérieur vers une adresse publiée en NAT statique.
  tbl.push({ proto, insideLocal: st.local, insideGlobal: st.global, localPort: dstPort(p), globalPort: dstPort(p), outside: p.src, outsidePort: srcPort(p) });
  p.dst = st.local;
}

/** Le routeur répond en ARP pour une adresse publique de NAT statique située dans le réseau de l'interface. */
export function natAliasOn(r: RouterDevice, ifaceIp: { ip: string; mask: string }, target: string): boolean {
  return !!r.running.nat?.statics.some((s) => s.global === target && s.global !== ifaceIp.ip && sameSubnet(s.global, ifaceIp.ip, ifaceIp.mask));
}

/** show ip nat translations */
export function showNatTranslations(r: RouterDevice): string[] {
  const rows: string[][] = [];
  for (const e of r.state?.nat ?? []) {
    rows.push([e.proto, `${e.insideGlobal}:${e.globalPort}`, `${e.insideLocal}:${e.localPort}`, `${e.outside}:${e.outsidePort}`, `${e.outside}:${e.outsidePort}`]);
  }
  for (const s of r.running.nat?.statics ?? []) rows.push(['---', s.global, s.local, '---', '---']);
  if (!rows.length) return [];
  const fmt = (c: string[]) => `${c[0]!.padEnd(4)} ${c[1]!.padEnd(21)} ${c[2]!.padEnd(21)} ${c[3]!.padEnd(21)} ${c[4]}`.trimEnd();
  return [fmt(['Pro', 'Inside global', 'Inside local', 'Outside local', 'Outside global']), ...rows.map(fmt)];
}

/** Le routeur a-t-il une configuration NAT (pour les diagnostics) ? */
export function hasNat(r: RouterDevice): boolean {
  if (r.running.nat && (r.running.nat.statics.length || r.running.nat.overload.length)) return true;
  return Object.values(r.running.interfaces).some((i) => i.nat);
}
