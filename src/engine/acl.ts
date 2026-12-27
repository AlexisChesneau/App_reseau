// Listes de contrôle d'accès (ACL) standard et étendues : correspondance, compteurs, affichage.

import { intToIp, ipToInt } from './ip';
import type { Acl, AclAddr, AclEntry, AclPort, IosConfig, IosState } from './types';

/** Équipement qui porte des ACL (routeur, switch, pare-feu). */
export interface AclHolder {
  running: IosConfig;
  state?: IosState;
}

/** Ce qu'une ACL regarde dans un paquet. */
export interface Flow {
  proto: 'icmp' | 'tcp' | 'udp';
  src: string;
  dst: string;
  sport?: number;
  dport?: number;
  /** ICMP : echo, echo-reply, unreachable, time-exceeded. */
  icmpType?: string;
  /** TCP : segment d'une connexion établie (ACK). */
  ack?: boolean;
}

export const ICMP_TYPES = ['echo', 'echo-reply', 'unreachable', 'time-exceeded'] as const;

/** Ports connus : IOS les affiche par leur nom. */
const TCP_NAMES: Record<string, number> = { ftp: 21, 'ftp-data': 20, telnet: 23, smtp: 25, www: 80, pop3: 110, domain: 53 };
const UDP_NAMES: Record<string, number> = { domain: 53, bootps: 67, bootpc: 68, tftp: 69, snmp: 161, ntp: 123 };

export function portNames(proto: 'tcp' | 'udp'): Record<string, number> {
  return proto === 'tcp' ? TCP_NAMES : UDP_NAMES;
}

export function parsePort(proto: 'tcp' | 'udp', t: string): number | null {
  const named = portNames(proto)[t.toLowerCase()];
  if (named !== undefined) return named;
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 0 && n <= 65535 ? n : null;
}

function portLabel(proto: 'tcp' | 'udp', p: number): string {
  const e = Object.entries(portNames(proto)).find(([, v]) => v === p);
  return e ? e[0] : String(p);
}

/** Numéro d'ACL : 1-99 et 1300-1999 standard, 100-199 et 2000-2699 étendue. */
export function aclKindOf(name: string): 'standard' | 'extended' | null {
  if (!/^\d+$/.test(name)) return null;
  const n = Number(name);
  if ((n >= 1 && n <= 99) || (n >= 1300 && n <= 1999)) return 'standard';
  if ((n >= 100 && n <= 199) || (n >= 2000 && n <= 2699)) return 'extended';
  return null;
}

/** Comme IOS : les bits couverts par le masque générique sont mis à zéro (192.168.10.5 0.0.0.255 → 192.168.10.0). */
export function normAddr(ip: string, wildcard: string): AclAddr {
  const w = ipToInt(wildcard);
  return { ip: intToIp((ipToInt(ip) & ~w) >>> 0), wildcard };
}

function addrMatch(a: AclAddr, ip: string): boolean {
  if ('any' in a) return true;
  const w = ipToInt(a.wildcard);
  return ((ipToInt(ip) ^ ipToInt(a.ip)) & ~w) >>> 0 === 0;
}

function portMatch(p: AclPort | undefined, v: number | undefined): boolean {
  if (!p) return true;
  if (v === undefined) return false;
  const [a = 0, b = 0] = p.ports;
  switch (p.op) {
    case 'eq': return p.ports.includes(v);
    case 'neq': return !p.ports.includes(v);
    case 'gt': return v > a;
    case 'lt': return v < a;
    case 'range': return v >= a && v <= b;
  }
}

export function entryMatches(acl: Acl, e: AclEntry, f: Flow): boolean {
  if (e.remark !== undefined) return false;
  if (acl.type === 'standard') return addrMatch(e.src, f.src);
  if (e.proto && e.proto !== 'ip' && e.proto !== f.proto) return false;
  if (!addrMatch(e.src, f.src) || !addrMatch(e.dst ?? { any: true }, f.dst)) return false;
  if (e.proto === 'tcp' || e.proto === 'udp') {
    if (!portMatch(e.srcPort, f.sport) || !portMatch(e.dstPort, f.dport)) return false;
    if (e.established && !f.ack) return false;
  }
  if (e.proto === 'icmp' && e.icmpType && e.icmpType !== f.icmpType) return false;
  return true;
}

export interface AclVerdict {
  permit: boolean;
  /** Ligne qui a décidé ; absente = « deny any » implicite. */
  entry?: AclEntry;
  /** L'ACL appliquée n'existe pas : IOS laisse tout passer. */
  missing?: boolean;
}

/** Évalue une ACL (première ligne qui correspond) et incrémente son compteur. */
export function evalAcl(dev: AclHolder, name: string, f: Flow, count = true): AclVerdict {
  const acl = dev.running.acls?.[name];
  if (!acl) return { permit: true, missing: true };
  for (const e of acl.entries) {
    if (!entryMatches(acl, e, f)) continue;
    if (count) {
      const hits = ((dev.state ??= {}).aclHits ??= {});
      hits[`${name}|${e.seq}`] = (hits[`${name}|${e.seq}`] ?? 0) + 1;
    }
    return { permit: e.action === 'permit', entry: e };
  }
  return { permit: false };
}

export function nextSeq(acl: Acl): number {
  return Math.max(0, ...acl.entries.filter((e) => e.remark === undefined).map((e) => e.seq)) + 10;
}

function addrText(a: AclAddr | undefined, standard = false): string {
  if (!a || 'any' in a) return 'any';
  if (a.wildcard === '0.0.0.0') return standard ? a.ip : `host ${a.ip}`;
  return `${a.ip} ${a.wildcard}`;
}

function portText(proto: string | undefined, p: AclPort | undefined): string {
  if (!p || (proto !== 'tcp' && proto !== 'udp')) return '';
  return ` ${p.op} ${p.ports.map((x) => portLabel(proto, x)).join(' ')}`;
}

/** Corps d'une ligne (après permit/deny), au format de la running-config. */
export function entryBody(acl: Acl, e: AclEntry): string {
  if (acl.type === 'standard') return addrText(e.src, true);
  let s = `${e.proto ?? 'ip'} ${addrText(e.src)}${portText(e.proto, e.srcPort)} ${addrText(e.dst)}${portText(e.proto, e.dstPort)}`;
  if (e.icmpType) s += ` ${e.icmpType}`;
  if (e.established) s += ' established';
  return s;
}

export function entryLine(acl: Acl, e: AclEntry): string {
  return e.remark !== undefined ? `remark ${e.remark}` : `${e.action} ${entryBody(acl, e)}`;
}

/** Lignes de la running-config pour toutes les ACL. */
export function renderAcls(acls: Record<string, Acl> | undefined): string[] {
  if (!acls) return [];
  const lines: string[] = [];
  const names = Object.keys(acls);
  const named = names.filter((n) => acls[n]!.named).sort();
  const numbered = names.filter((n) => !acls[n]!.named).sort((a, b) => Number(a) - Number(b));
  for (const n of named) {
    const acl = acls[n]!;
    lines.push(`ip access-list ${acl.type} ${n}`);
    for (const e of acl.entries) lines.push(` ${entryLine(acl, e)}`);
  }
  if (named.length) lines.push('!');
  for (const n of numbered) {
    const acl = acls[n]!;
    for (const e of acl.entries) lines.push(`access-list ${n} ${entryLine(acl, e)}`);
  }
  if (numbered.length) lines.push('!');
  return lines;
}

/** show access-lists : lignes numérotées avec les compteurs. */
export function showAcls(dev: AclHolder, only?: string): string[] {
  const acls = dev.running.acls ?? {};
  const names = Object.keys(acls)
    .filter((n) => only === undefined || n === only)
    .sort((a, b) => {
      const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
      if (na && nb) return Number(a) - Number(b);
      if (na !== nb) return na ? -1 : 1;
      return a.localeCompare(b);
    });
  const hits = dev.state?.aclHits ?? {};
  const lines: string[] = [];
  for (const n of names) {
    const acl = acls[n]!;
    lines.push(`${acl.type === 'standard' ? 'Standard' : 'Extended'} IP access list ${n}`);
    for (const e of acl.entries) {
      if (e.remark !== undefined) continue;
      const h = hits[`${n}|${e.seq}`];
      const body = acl.type === 'standard'
        ? (('any' in e.src) || e.src.wildcard === '0.0.0.0' ? addrText(e.src, true) : `${e.src.ip}, wildcard bits ${e.src.wildcard}`)
        : entryBody(acl, e);
      const action = acl.type === 'standard' ? e.action.padEnd(6) : e.action;
      lines.push(`    ${e.seq} ${action} ${body}${h ? ` (${h} match${h > 1 ? 'es' : ''})` : ''}`);
    }
  }
  return lines;
}

/** Description lisible d'un flux, pour les diagnostics. */
export function flowText(f: Flow): string {
  if (f.proto === 'icmp') return `ICMP ${f.icmpType ?? ''} de ${f.src} vers ${f.dst}`.replace('  ', ' ');
  const svc = f.dport === 22 ? ' (SSH)' : f.dport === 67 || f.dport === 68 ? ' (DHCP)' : '';
  return `${f.proto.toUpperCase()} ${f.src}:${f.sport ?? '?'} → ${f.dst}:${f.dport ?? '?'}${svc}`;
}
