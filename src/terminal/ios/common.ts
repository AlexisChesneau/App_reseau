// Briques communes du terminal IOS : session, contexte, syntaxe des commandes.

import { isIpv4, parseVlanList, type IosDevice, type Network } from '../../engine';
import { add, type Args, type Node, type Step } from '../parser';
import { err, note, out, type OutLine } from '../types';

export type IosMode =
  | 'user' | 'priv' | 'config' | 'config-if' | 'config-subif' | 'config-vlan' | 'config-router'
  | 'config-line' | 'dhcp-config' | 'config-std-nacl' | 'config-ext-nacl';
export const SUB_MODES: IosMode[] = ['config-if', 'config-subif', 'config-vlan', 'config-router', 'config-line', 'dhcp-config', 'config-std-nacl', 'config-ext-nacl'];

export interface Pending {
  prompt: string;
  answer: (ctx: Ctx, text: string) => void;
  /** Saisie masquée (mot de passe). */
  secret?: boolean;
}

/** Session distante (SSH) : compte utilisé et adresse du client. */
export interface VtyInfo {
  user: string;
  from: string;
  privilege: number;
}

export interface Session {
  mode: IosMode;
  iface?: string;
  /** VLAN en cours de configuration (mode config-vlan). */
  vlans?: number[];
  /** Ligne en cours de configuration (config-line). */
  line?: 'con' | 'vty';
  /** Pool DHCP en cours de configuration (dhcp-config). */
  pool?: string;
  /** ACL nommée en cours de configuration. */
  acl?: string;
  /** Console verrouillée : il faut appuyer sur Entrée (et s'authentifier si login est configuré). */
  locked?: boolean;
  /** Session SSH fermée par exit. */
  closed?: boolean;
  pending?: Pending;
}

export interface Ctx {
  net: Network;
  dev: IosDevice;
  s: Session;
  lines: OutLine[];
  words: string[];
  vty?: VtyInfo;
}

export type Run = (ctx: Ctx, args: Args) => void;
export type Tree = Node<Ctx>;

export const print = (c: Ctx, ...t: string[]) => c.lines.push(...t.map(out));
export const fail = (c: Ctx, ...t: string[]) => c.lines.push(...t.map(err));
export const tell = (c: Ctx, ...t: string[]) => c.lines.push(...t.map(note));

// --- Briques de syntaxe ------------------------------------------------------
export const kw = (w: string, h: string, splitNum = false): Step => ({ kw: w, help: h, splitNum });
export const ipP = (name: string, h: string): Step => ({ param: name, label: 'A.B.C.D', help: h, match: isIpv4 });
export const wordP = (name: string, label: string, h: string): Step => ({ param: name, label, help: h, match: (t) => t.length > 0 });
export const lineP = (name: string, h: string): Step => ({ param: name, label: 'LINE', help: h, match: () => true, rest: true });
export const choiceP = (name: string, label: string, h: string, values: string[]): Step => ({
  param: name, label, help: h, match: (t) => values.includes(t),
});

const STEP_THEMES: Record<number, string> = { 2: 'VLAN', 3: 'routage', 4: 'services', 5: 'pare-feu' };
export const NOT_HANDLED = '% Commande reconnue, mais non gérée par ce simulateur.';
export function todo(tree: Tree, words: string[], stepNo?: number | string) {
  const msg = typeof stepNo === 'string'
    ? stepNo
    : stepNo
      ? `% Commande reconnue, mais pas encore gérée par le simulateur (prévue à l'étape ${stepNo} : ${STEP_THEMES[stepNo]}).`
      : NOT_HANDLED;
  add(tree, words.map((w) => kw(w, '')), undefined, { unsupported: msg });
}
/** Toute autre suite après ces mots : commande réelle non gérée (ex. "show vlan id 10"). */
export function todoRest(tree: Tree, words: string[], msg = NOT_HANDLED) {
  add(tree, [...words.map((w) => kw(w, '')), { param: 'rest', label: 'LINE', help: '', match: () => true, rest: true }], undefined, { unsupported: msg });
}
export const vlanIdP = (name: string, h: string): Step => ({
  param: name, label: '<1-4094>', help: h, match: (t) => /^\d+$/.test(t) && +t >= 1 && +t <= 4094,
});
export const vlanListP = (name: string, label: string, h: string): Step => ({
  param: name, label, help: h, match: (t) => parseVlanList(t) !== null,
});

export type Kind = IosDevice['kind'];
const cache = new Map<string, Tree>();
export function cached(key: string, build: () => Tree): Tree {
  let t = cache.get(key);
  if (!t) {
    t = build();
    cache.set(key, t);
  }
  return t;
}

export const ROUTER_IF: Step[] = [
  kw('GigabitEthernet', 'GigabitEthernet IEEE 802.3z', true),
  { param: 'if', label: '<0/0-0/2>', help: 'GigabitEthernet interface number', match: (t) => /^0\/[0-2](\.\d+)?$/.test(t) },
];
