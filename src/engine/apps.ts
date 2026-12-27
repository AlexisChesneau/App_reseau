// Services applicatifs d'un serveur : DNS (UDP 53) et Web (TCP 80).
// Chaque requête est un vrai paquet qui traverse le réseau (ACL, NAT, pare-feu) à l'aller puis au retour.

import { isIpv4 } from './ip';
import { travelRetry, type Packet } from './l3';
import { analyze, settle, type Topo } from './network';
import type { Device, Diagnostic, Network } from './types';
import { hostWord, isHost } from './types';

let nextPort = 50000;
const ephemeral = () => {
  const p = nextPort++;
  if (nextPort > 60000) nextPort = 50000;
  return p;
};

type Exchange =
  | { ok: true; device: Device; seenFrom: string }
  | { ok: false; status: 'timeout' | 'general-failure' | 'refused'; diag: Diagnostic; direction?: 'aller' | 'retour'; device?: Device };

/**
 * Requête puis réponse entre un poste et un serveur : aller, contrôle du service sur l'équipement
 * qui reçoit (refus expliqué), puis retour de la réponse jusqu'au poste.
 */
function exchange(topo: Topo, fromId: string, dst: string, proto: 'tcp' | 'udp', dport: number, service: (d: Device) => Diagnostic | null): Exchange {
  const sport = ephemeral();
  const req: Packet = { src: '', dst, ttl: 128, kind: 'data', proto, sport, dport };
  const go = travelRetry(topo, fromId, req);
  if (go.type === 'dropped') return { ok: false, status: go.local === 'general-failure' ? 'general-failure' : 'timeout', diag: go.diag, direction: 'aller' };
  if (go.type === 'icmp') return { ok: false, status: 'timeout', diag: go.diag, direction: 'aller' };
  const d = go.device;
  const refused = service(d);
  if (refused) return { ok: false, status: 'refused', diag: refused, device: d };
  const reply: Packet = { src: go.pkt.dst, dst: go.pkt.src, ttl: 128, kind: 'data', proto, sport: dport, dport: sport, ...(proto === 'tcp' ? { ack: true } : {}) };
  const back = travelRetry(topo, d.id, reply);
  if (back.type !== 'delivered' || back.device.id !== fromId) {
    const diag = back.type === 'delivered'
      ? { device: back.device.label, reason: 'La réponse arrive sur un autre équipement.', hint: 'Adresse IP en double ?' }
      : { ...back.diag, reason: `La requête arrive sur ${d.label}, mais sa réponse ne revient pas. ${back.diag.reason}` };
    return { ok: false, status: 'timeout', diag, direction: 'retour', device: d };
  }
  return { ok: true, device: d, seenFrom: go.pkt.src };
}

/** Pourquoi un équipement ne rend pas un service (DNS ou Web) ; null s'il le rend. */
function serviceCheck(what: 'dns' | 'http') {
  const name = what === 'dns' ? 'DNS' : 'Web (HTTP)';
  return (d: Device): Diagnostic | null => {
    if (d.kind === 'server') {
      const on = what === 'dns' ? d.services?.dns.on : d.services?.http.on;
      return on ? null : {
        device: d.label,
        reason: `La requête arrive bien sur ${d.label}, mais son service ${name} est désactivé.`,
        hint: `Sur ${d.label} : onglet Services, activez ${what === 'dns' ? 'DNS' : 'Web'}.`,
      };
    }
    if (isHost(d)) {
      return { device: d.label, reason: `${d.label} est un ${hostWord(d)} : il n'a pas de service ${name}.`, hint: `Indiquez l'adresse IP d'un serveur dont le service ${what === 'dns' ? 'DNS' : 'Web'} est actif.` };
    }
    return {
      device: d.label,
      reason: `${d.label} est un ${d.kind === 'router' ? 'routeur' : d.kind === 'switch' ? 'switch' : 'pare-feu'} : le simulateur ne gère pas de service ${name} sur cet équipement.`,
      hint: `Utilisez un serveur (onglet Services) pour le ${what === 'dns' ? 'DNS' : 'site web'}.`,
    };
  };
}

// --- DNS -------------------------------------------------------------------------

export type DnsStatus = 'ok' | 'nxdomain' | 'no-server' | 'timeout' | 'refused' | 'general-failure';

export interface DnsAnswer {
  status: DnsStatus;
  name: string;
  ip?: string;
  /** Serveur DNS interrogé. */
  server?: string;
  diag?: Diagnostic;
  direction?: 'aller' | 'retour';
}

/** Un nom DNS valide pour le simulateur : lettres, chiffres, tirets, séparés par des points. */
export function isDnsName(name: string): boolean {
  const n = name.replace(/\.$/, '');
  return n.length > 0 && n.length <= 253 && !isIpv4(n) && n.split('.').every((p) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(p));
}

const norm = (name: string) => name.trim().toLowerCase().replace(/\.$/, '');

/** Requête DNS (enregistrement A) du poste vers son serveur DNS, ou vers le serveur indiqué. */
export function dnsQuery(net: Network, fromId: string, name: string, serverIp?: string): DnsAnswer {
  settle(net);
  const pc = net.devices[fromId];
  const q = norm(name);
  if (!pc || !isHost(pc)) return { status: 'no-server', name: q };
  const server = serverIp ?? pc.ipConfig.dns;
  if (!server) {
    return {
      status: 'no-server', name: q,
      diag: {
        device: pc.label,
        reason: `${pc.label} n'a pas de serveur DNS : il ne peut pas traduire le nom « ${q} » en adresse IP.`,
        hint: pc.ipConfig.mode === 'dhcp'
          ? 'Le pool DHCP doit donner un serveur DNS (dns-server sur un routeur, champ DNS du pool sur un serveur), puis ipconfig /renew.'
          : 'Onglet Carte réseau : renseignez le serveur DNS (adresse IP du serveur dont le service DNS est actif).',
      },
    };
  }
  const topo = analyze(net);
  const x = exchange(topo, fromId, server, 'udp', 53, serviceCheck('dns'));
  if (!x.ok) {
    const diag = { ...x.diag, reason: `Requête DNS vers ${server} (UDP 53) : ${x.diag.reason}` };
    return { status: x.status, name: q, server, diag, direction: x.direction };
  }
  const srv = x.device;
  const rec = srv.kind === 'server' ? srv.services?.dns.records.find((r) => norm(r.name) === q) : undefined;
  if (!rec) {
    return {
      status: 'nxdomain', name: q, server,
      diag: {
        device: srv.label,
        reason: `Le serveur DNS ${srv.label} répond, mais il ne connaît pas le nom « ${q} ».`,
        hint: `Sur ${srv.label} : onglet Services, ajoutez l'enregistrement « ${q} » avec l'adresse du serveur visé (ou vérifiez l'orthographe).`,
      },
    };
  }
  return { status: 'ok', name: q, ip: rec.ip, server };
}

/** Adresse IP visée : telle quelle si c'est une adresse, sinon résolue par DNS. */
export function resolveTarget(net: Network, fromId: string, target: string): { ip?: string; dns?: DnsAnswer } {
  if (isIpv4(target)) return { ip: target };
  const dns = dnsQuery(net, fromId, target);
  return { ip: dns.ip, dns };
}

// --- Web -------------------------------------------------------------------------

export type HttpStatus = 'ok' | 'bad-url' | 'https' | 'dns' | 'refused' | 'timeout' | 'general-failure';

export interface HttpResult {
  status: HttpStatus;
  host: string;
  ip?: string;
  page?: { title: string; body: string; server: string };
  dns?: DnsAnswer;
  diag?: Diagnostic;
  direction?: 'aller' | 'retour';
}

/** Découpe une adresse web : http://nom/chemin, nom, ou adresse IP. */
export function parseUrl(raw: string): { scheme: 'http' | 'https'; host: string; path: string } | null {
  const m = /^(?:(https?):\/\/)?([^/:?#\s]+)(?::(\d+))?([/?#].*)?$/i.exec(raw.trim());
  if (!m) return null;
  const host = m[2]!.toLowerCase();
  if (!isIpv4(host) && !isDnsName(host)) return null;
  return { scheme: (m[1]?.toLowerCase() as 'http' | 'https' | undefined) ?? 'http', host, path: m[4] ?? '/' };
}

/** Le navigateur du poste ouvre une page : DNS si besoin, puis connexion TCP 80 et réponse. */
export function httpGet(net: Network, fromId: string, url: string): HttpResult {
  const u = parseUrl(url);
  if (!u) return { status: 'bad-url', host: url.trim() };
  if (u.scheme === 'https') return { status: 'https', host: u.host };
  const r = resolveTarget(net, fromId, u.host);
  if (!r.ip) return { status: 'dns', host: u.host, dns: r.dns, diag: r.dns?.diag };
  settle(net);
  const topo = analyze(net);
  const x = exchange(topo, fromId, r.ip, 'tcp', 80, serviceCheck('http'));
  if (!x.ok) {
    return { status: x.status, host: u.host, ip: r.ip, dns: r.dns, diag: { ...x.diag, reason: `Connexion à ${r.ip} (TCP 80) : ${x.diag.reason}` }, direction: x.direction };
  }
  const srv = x.device;
  const http = srv.kind === 'server' ? srv.services?.http : undefined;
  return { status: 'ok', host: u.host, ip: r.ip, dns: r.dns, page: { title: http?.title ?? '', body: http?.body ?? '', server: srv.label } };
}
