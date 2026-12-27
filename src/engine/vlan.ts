// VLAN : noms d'interfaces (SVI, sous-interfaces), base des VLAN, listes de VLAN.

import type { IosDevice, SwitchDevice } from './types';

export const VLAN_MIN = 1;
export const VLAN_MAX = 4094;
/** VLAN normaux gérés par le simulateur (la plage étendue 1006-4094 ne l'est pas). */
export const VLAN_NORMAL_MAX = 1001;
/** VLAN réservés présents sur tout switch Cisco (affichés par show vlan brief). */
export const RESERVED_VLANS: [number, string][] = [
  [1002, 'fddi-default'],
  [1003, 'token-ring-default'],
  [1004, 'fddinet-default'],
  [1005, 'trnet-default'],
];

/** Interface VLAN d'un switch (SVI) : "Vlan10". */
export function isSvi(name: string): boolean {
  return /^Vlan\d+$/.test(name);
}

export function sviVlan(name: string): number {
  return Number(name.slice(4));
}

export function sviName(vlan: number): string {
  return `Vlan${vlan}`;
}

/** Sous-interface de routeur : "GigabitEthernet0/0.10". */
export function isSubif(name: string): boolean {
  return /\.\d+$/.test(name);
}

/** Port physique d'une interface (lui-même, ou le parent d'une sous-interface). */
export function parentPort(name: string): string {
  return name.replace(/\.\d+$/, '');
}

export function subifsOf(d: IosDevice, port: string): string[] {
  return Object.keys(d.running.interfaces)
    .filter((n) => isSubif(n) && parentPort(n) === port)
    .sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]));
}

export function vlanExists(sw: SwitchDevice, v: number): boolean {
  return v === 1 || !!sw.vlans[String(v)];
}

export function vlanName(sw: SwitchDevice, v: number): string {
  if (v === 1) return 'default';
  return sw.vlans[String(v)]?.name ?? defaultVlanName(v);
}

export function defaultVlanName(v: number): string {
  return `VLAN${String(v).padStart(4, '0')}`;
}

/** VLAN existants, triés (sans les VLAN réservés 1002-1005). */
export function vlanIds(sw: SwitchDevice): number[] {
  return [1, ...Object.keys(sw.vlans).map(Number)].sort((a, b) => a - b);
}

/** "10,20-22" -> [10, 20, 21, 22] ; null si la liste est invalide. */
export function parseVlanList(s: string, min = VLAN_MIN, max = VLAN_MAX): number[] | null {
  if (!/^[\d,-]+$/.test(s)) return null;
  const out = new Set<number>();
  for (const part of s.split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    if (a < min || b > max || a > b) return null;
    for (let v = a; v <= b; v++) out.add(v);
  }
  return [...out].sort((x, y) => x - y);
}

/** [1, 10, 20, 21, 22] -> "1,10,20-22" */
export function formatVlanList(list: number[]): string {
  const v = [...new Set(list)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < v.length; i++) {
    const start = v[i]!;
    let end = start;
    while (v[i + 1] === end + 1) end = v[++i]!;
    parts.push(end > start ? `${start}-${end}` : String(start));
  }
  return parts.join(',');
}

const allowedCache = new Map<string, ReadonlySet<number>>();

/** Liste de VLAN autorisés (format IOS) sous forme d'ensemble ; mémorisé. */
export function allowedSet(list: string): ReadonlySet<number> {
  let set = allowedCache.get(list);
  if (!set) {
    set = new Set(list === 'none' ? [] : (parseVlanList(list) ?? []));
    allowedCache.set(list, set);
  }
  return set;
}
