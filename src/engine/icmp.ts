// Ping et traceroute : on vérifie l'aller ET le retour, et on explique les échecs.

import { analyze, settle } from './network';
import { INITIAL_TTL, travel, type Packet } from './l3';
import type { Diagnostic, Network } from './types';

export type EchoStatus =
  | 'ok' // réponse reçue
  | 'timeout' // rien n'est revenu
  | 'unreachable' // un routeur a répondu "destination injoignable"
  | 'ttl-exceeded' // un routeur a répondu "TTL expiré"
  | 'local-unreachable' // l'émetteur n'a pas pu résoudre l'ARP sur son propre réseau
  | 'general-failure'; // l'émetteur ne sait pas où envoyer (pas d'IP, pas de passerelle...)

export interface EchoResult {
  status: EchoStatus;
  /** IP qui a répondu (destination, ou routeur pour les erreurs ICMP). */
  from?: string;
  /** TTL du paquet reçu par l'émetteur. */
  ttl?: number;
  /** Nombre de routeurs traversés (aller). */
  hops: number;
  /** Paquet perdu à cause d'une résolution ARP en cours (normal sur IOS). */
  arpPending?: boolean;
  /** Où et pourquoi ça bloque. */
  diag?: Diagnostic;
  direction?: 'aller' | 'retour';
  /** Adresse source utilisée. */
  src?: string;
  /** Erreur « destination injoignable » due à une ACL. */
  prohibited?: boolean;
  /** Routeur qui a renvoyé l'erreur ICMP. */
  router?: string;
}

/**
 * Envoie un écho ICMP. Modifie les tables ARP / MAC comme le ferait un vrai trafic.
 * @param ttl TTL de départ (pour traceroute) ; par défaut celui de l'équipement.
 */
export function echo(net: Network, deviceId: string, dst: string, ttl?: number): EchoResult {
  settle(net);
  const topo = analyze(net);
  const origin = net.devices[deviceId];
  if (!origin) return { status: 'general-failure', hops: 0 };
  const req: Packet = { src: '', dst, ttl: ttl ?? INITIAL_TTL(origin), kind: 'echo-request', id: 1 };
  const startTtl = req.ttl;
  const go = travel(topo, deviceId, req);

  if (go.type === 'dropped') {
    const status = go.local === 'host-unreachable' ? 'local-unreachable' : go.local === 'general-failure' ? 'general-failure' : 'timeout';
    return { status, hops: 0, diag: go.diag, direction: 'aller', arpPending: go.arpPending, src: req.src, from: status === 'local-unreachable' ? req.src : undefined };
  }

  if (go.type === 'icmp') {
    // Le routeur renvoie une erreur ICMP vers l'émetteur.
    const err: Packet = { src: go.fromIp, dst: go.pkt.src, ttl: 255, kind: go.error === 'unreachable' ? 'unreachable' : 'ttl-exceeded', inner: go.pkt };
    const back = travel(topo, go.router.id, err);
    if (back.type === 'delivered' && back.device.id === deviceId) {
      return { status: go.error, from: go.fromIp, ttl: back.pkt.ttl, hops: 0, diag: go.diag, direction: 'aller', src: req.src, prohibited: go.prohibited, router: go.router.id };
    }
    if (back.type === 'delivered') return { status: 'timeout', hops: 0, diag: go.diag, direction: 'aller', src: req.src };
    const what = go.error === 'unreachable' ? '« destination injoignable »' : '« TTL expiré »';
    const diag: Diagnostic = {
      ...back.diag,
      reason: `${go.router.label} a renvoyé un message ${what}, mais il ne revient pas jusqu'à l'émetteur. ${back.diag.reason}`,
    };
    if (go.error === 'unreachable') diag.reason += ` (À l'aller : ${go.diag.reason})`;
    return { status: 'timeout', hops: 0, diag, direction: 'retour', src: req.src, arpPending: back.type === 'dropped' ? back.arpPending : undefined };
  }

  const hops = startTtl - go.pkt.ttl;
  const responder = go.device;
  if (responder.id === deviceId) return { status: 'ok', from: dst, ttl: go.pkt.ttl, hops: 0, src: req.src };
  // La réponse part de l'adresse visée (après NAT éventuelle) vers la source vue par le destinataire.
  const reply: Packet = { src: go.pkt.dst, dst: go.pkt.src, ttl: INITIAL_TTL(responder), kind: 'echo-reply', id: go.pkt.id };
  const back = travel(topo, responder.id, reply);
  if (back.type === 'delivered' && back.device.id === deviceId) {
    return { status: 'ok', from: dst, ttl: back.pkt.ttl, hops, src: req.src };
  }
  const diag: Diagnostic | undefined =
    back.type === 'delivered'
      ? { device: back.device.label, reason: 'La réponse est arrivée sur un autre équipement.', hint: 'Adresse IP en double ?' }
      : back.diag;
  if (diag && back.type !== 'delivered' && !(back.type === 'dropped' && back.arpPending)) {
    diag.reason = `Aller OK jusqu'à ${responder.label}, mais la réponse ne revient pas. ${diag.reason}`;
  }
  return {
    status: 'timeout', hops, diag, direction: 'retour', src: req.src,
    arpPending: back.type === 'dropped' ? back.arpPending : undefined,
  };
}

export interface PingSummary {
  results: EchoResult[];
  success: number;
}

/**
 * @param rateLimit Ping IOS : les échos partent sans attendre, et un routeur IOS
 * n'envoie pas deux « injoignable » de suite (limitation de débit) : d'où « U.U.U ».
 */
export function ping(net: Network, deviceId: string, dst: string, count: number, rateLimit = false): PingSummary {
  const results: EchoResult[] = [];
  for (let i = 0; i < count; i++) {
    const r = echo(net, deviceId, dst);
    const prev = results[i - 1];
    if (rateLimit && r.status === 'unreachable' && prev?.status === 'unreachable' && prev.router === r.router) {
      results.push({ ...r, status: 'timeout', from: undefined });
    } else results.push(r);
  }
  return { results, success: results.filter((r) => r.status === 'ok').length };
}

export interface TraceHop {
  ttl: number;
  probes: EchoResult[];
}

/** Traceroute : TTL croissant, 3 sondes par saut, arrêt à destination ou sur erreur. */
export function traceroute(net: Network, deviceId: string, dst: string, maxHops = 30): TraceHop[] {
  const hops: TraceHop[] = [];
  for (let ttl = 1; ttl <= maxHops; ttl++) {
    const probes = [0, 1, 2].map(() => echo(net, deviceId, dst, ttl));
    hops.push({ ttl, probes });
    const final = probes.some((p) => p.status === 'ok' || p.status === 'unreachable' || p.status === 'general-failure' || p.status === 'local-unreachable');
    if (final) break;
  }
  return hops;
}

/** Diagnostic le plus utile d'une série de pings (on ignore les pertes ARP normales). */
export function mainDiagnostic(results: EchoResult[]): EchoResult | undefined {
  return results.find((r) => r.status !== 'ok' && !r.arpPending && r.diag) ?? results.find((r) => r.status !== 'ok');
}
