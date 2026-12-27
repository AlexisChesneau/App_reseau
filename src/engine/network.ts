// Opérations sur la topologie : liaisons, état des interfaces, VLAN, boucles de switchs.

import { displayName, hostNic, ifaceOrder, portMac, shortIf } from './devices';
import { computeOspf } from './ospf';
import type { Device, IfConfig, IosDevice, Link, LinkEnd, Network, SwitchDevice } from './types';
import { isHost, RADIO_PREFIX, WIFI_IF } from './types';
import { wifiStatus } from './wifi';
import { isIos } from './types';
import { allowedSet, isSubif, isSvi, parentPort, sviVlan, vlanExists, vlanIds } from './vlan';

export type IfState = 'up' | 'down' | 'admin';

export interface LinkState {
  up: boolean;
  /** Lien entièrement bloqué pour éviter une boucle entre switchs (STP simplifié). */
  blocked: boolean;
  /** Explication en français quand le lien n'est pas vert. */
  reason?: string;
  /** Liens entre switchs : VLAN qui passent réellement (ni refusés, ni bloqués). */
  vlans?: number[];
  /** Liens entre switchs : VLAN bloqués pour cause de boucle. */
  loopVlans?: number[];
  /** Liens entre switchs : VLAN sans étiquette différents des deux côtés (natif / accès). */
  mismatch?: { a: number; b: number };
  /** Avertissement sur un lien actif (VLAN natif différent, accès face à un trunk...). */
  warning?: string;
}

/** Fonctionnement réel d'un port de switch (après négociation DTP). */
export interface PortOp {
  mode: 'access' | 'trunk';
  /** Mode configuré, comme l'affiche IOS. */
  admin: 'access' | 'trunk' | 'dynamic auto' | 'dynamic desirable';
  /** Trunk obtenu par négociation (DTP) et non configuré en dur. */
  negotiated: boolean;
  accessVlan: number;
  native: number;
  /** VLAN autorisés sur le trunk ; null = tous. */
  allowed: ReadonlySet<number> | null;
  /** Même liste au format IOS ("1-4094" si tous). */
  allowedText: string;
}

/** Vue calculée de la topologie (état des liens, des ports, index des liaisons). */
export interface Topo {
  net: Network;
  portLinks: Map<string, Link>;
  links: Map<string, LinkState>;
  ports: Map<string, PortOp>;
  /** Point d'accès → ses ports radio virtuels (un par laptop associé). */
  radios: Map<string, string[]>;
}

const key = (device: string, port: string) => `${device}|${port}`;

export function linkOrder(id: string): number {
  const n = Number(id.replace(/\D/g, ''));
  return Number.isFinite(n) ? n : 0;
}

export function isAdminUp(d: Device, port: string): boolean {
  // Poste : seule la carte active (Ethernet, ou Wi-Fi pour un laptop qui l'utilise) fonctionne.
  if (isHost(d)) return hostNic(d).name === port;
  if (d.kind === 'ap') return true;
  const c = d.running.interfaces[port];
  return c ? !c.shutdown : false;
}

function adminMode(c: IfConfig | undefined): PortOp['admin'] {
  if (c?.mode === 'access') return 'access';
  if (c?.mode === 'trunk') return 'trunk';
  if (c?.mode === 'dynamic-desirable') return 'dynamic desirable';
  return 'dynamic auto';
}

/** Mode réel d'un port : un port « dynamic » devient trunk si le port d'en face le demande (DTP simplifié). */
function computePortOp(net: Network, portLinks: Map<string, Link>, sw: SwitchDevice, port: string): PortOp {
  const c = sw.running.interfaces[port];
  const admin = adminMode(c);
  let mode: PortOp['mode'] = admin === 'trunk' ? 'trunk' : 'access';
  let negotiated = false;
  if (admin === 'dynamic auto' || admin === 'dynamic desirable') {
    const l = portLinks.get(key(sw.id, port));
    if (l) {
      const peer = peerOf(l, sw.id, port);
      const pd = net.devices[peer.device];
      if (pd?.kind === 'switch') {
        const pa = adminMode(pd.running.interfaces[peer.port]);
        const trunk = admin === 'dynamic auto' ? pa === 'trunk' || pa === 'dynamic desirable' : pa !== 'access';
        if (trunk) {
          mode = 'trunk';
          negotiated = true;
        }
      }
    }
  }
  return {
    mode, admin, negotiated,
    accessVlan: c?.accessVlan ?? 1,
    native: c?.nativeVlan ?? 1,
    allowed: c?.allowedVlans !== undefined ? allowedSet(c.allowedVlans) : null,
    allowedText: c?.allowedVlans ?? '1-4094',
  };
}

/** Le port transporte-t-il ce VLAN (VLAN existant, port en accès dans ce VLAN ou trunk qui l'autorise) ? */
export function opCarries(sw: SwitchDevice, op: PortOp, v: number): boolean {
  if (!vlanExists(sw, v)) return false;
  return op.mode === 'access' ? op.accessVlan === v : op.allowed === null || op.allowed.has(v);
}

/** VLAN des trames sans étiquette sur ce port. */
export function untaggedVlan(op: PortOp): number {
  return op.mode === 'access' ? op.accessVlan : op.native;
}

const sideText = (op: PortOp) => (op.mode === 'access' ? `en accès VLAN ${op.accessVlan}` : `trunk, VLAN natif ${op.native}`);

export function analyze(net: Network): Topo {
  const portLinks = new Map<string, Link>();
  const links = new Map<string, LinkState>();
  const ports = new Map<string, PortOp>();
  const sorted = Object.values(net.links).sort((a, b) => linkOrder(a.id) - linkOrder(b.id));
  for (const l of sorted) {
    portLinks.set(key(l.a.device, l.a.port), l);
    portLinks.set(key(l.b.device, l.b.port), l);
  }
  const switches = Object.values(net.devices).filter((d): d is SwitchDevice => d.kind === 'switch');
  for (const sw of switches) for (const p of sw.ports) ports.set(key(sw.id, p.name), computePortOp(net, portLinks, sw, p.name));

  // Wi-Fi : un laptop associé est relié à son point d'accès par un lien virtuel, toujours actif.
  const radios = new Map<string, string[]>();
  const wifiLinks: Link[] = [];
  for (const d of Object.values(net.devices)) {
    if (d.kind !== 'laptop' || !d.wifi?.on) continue;
    const s = wifiStatus(net, d);
    if (s.state !== 'ok') continue;
    const port = RADIO_PREFIX + d.id;
    const l: Link = { id: `wifi:${d.id}`, a: { device: d.id, port: WIFI_IF }, b: { device: s.ap.id, port } };
    portLinks.set(key(d.id, WIFI_IF), l);
    portLinks.set(key(s.ap.id, port), l);
    wifiLinks.push(l);
    radios.set(s.ap.id, [...(radios.get(s.ap.id) ?? []), port]);
  }

  // État physique : les deux extrémités doivent être actives.
  for (const l of sorted) {
    const da = net.devices[l.a.device];
    const db = net.devices[l.b.device];
    if (!da || !db) continue;
    const upA = isAdminUp(da, l.a.port);
    const upB = isAdminUp(db, l.b.port);
    let reason: string | undefined;
    const wifiSide = !upA && isHost(da) ? da : !upB && isHost(db) ? db : undefined;
    if (wifiSide) {
      reason = `${wifiSide.label} utilise le Wi-Fi : sa carte Ethernet est désactivée. Onglet Carte réseau, choisissez « Câble » pour utiliser ce câble.`;
    } else if (!upA || !upB) {
      const off = [!upA ? `${da.label} ${shortIf(l.a.port)}` : null, !upB ? `${db.label} ${shortIf(l.b.port)}` : null]
        .filter(Boolean)
        .join(' et ');
      reason = `${off} : interface éteinte (shutdown). Indice : "no shutdown" dans l'interface.`;
    }
    links.set(l.id, { up: upA && upB, blocked: false, reason });
  }

  for (const l of wifiLinks) links.set(l.id, { up: true, blocked: false });

  // Liens actifs entre switchs : VLAN qui passent, VLAN natif différent.
  const universe = [...new Set(switches.flatMap(vlanIds))].sort((a, b) => a - b);
  const swLinks: { l: Link; st: LinkState }[] = [];
  for (const l of sorted) {
    const st = links.get(l.id);
    const da = net.devices[l.a.device];
    const db = net.devices[l.b.device];
    if (!st || !st.up || da?.kind !== 'switch' || db?.kind !== 'switch') continue;
    const oa = ports.get(key(da.id, l.a.port))!;
    const ob = ports.get(key(db.id, l.b.port))!;
    let vlans = universe.filter((v) => opCarries(da, oa, v) && opCarries(db, ob, v));
    const ua = untaggedVlan(oa);
    const ub = untaggedVlan(ob);
    const warnings: string[] = [];
    if (ua !== ub) {
      // Comme PVST+ sur un vrai switch : les VLAN sans étiquette incohérents sont bloqués sur ce lien.
      st.mismatch = { a: ua, b: ub };
      vlans = vlans.filter((v) => v !== ua && v !== ub);
      warnings.push(
        `VLAN sans étiquette différent des deux côtés : ${da.label} ${shortIf(l.a.port)} (${sideText(oa)}) et ` +
        `${db.label} ${shortIf(l.b.port)} (${sideText(ob)}). Comme un vrai switch (incohérence de VLAN natif détectée par STP), ` +
        `le simulateur bloque les VLAN ${ua} et ${ub} sur ce lien.`,
      );
    }
    if (oa.mode !== ob.mode) {
      const [acc, accDev, accPort] = oa.mode === 'access' ? [oa, da, l.a.port] : [ob, db, l.b.port];
      warnings.push(
        `${accDev.label} ${shortIf(accPort)} est en accès (VLAN ${acc.accessVlan}) face à un trunk : les trames étiquetées des autres VLAN sont refusées. ` +
        'Mettez les deux côtés en trunk (switchport mode trunk).',
      );
    }
    if (st.up && !vlans.length && !warnings.length) warnings.push('Aucun VLAN commun ne passe sur ce lien (VLAN absent d\'un côté ou non autorisé sur le trunk).');
    st.vlans = vlans;
    if (warnings.length) st.warning = warnings.join(' ');
    swLinks.push({ l, st });
  }

  // Boucles, VLAN par VLAN (comme PVST) : on garde un arbre, les liens qui referment une boucle sont bloqués.
  for (const v of universe) {
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let p = parent.get(x) ?? x;
      while (p !== (parent.get(p) ?? p)) p = parent.get(p) ?? p;
      parent.set(x, p);
      return p;
    };
    for (const { l, st } of swLinks) {
      if (!st.vlans?.includes(v)) continue;
      const ra = find(l.a.device);
      const rb = find(l.b.device);
      if (ra === rb) (st.loopVlans ??= []).push(v);
      else parent.set(ra, rb);
    }
  }
  for (const { st } of swLinks) {
    if (!st.loopVlans?.length) continue;
    const all = st.loopVlans.length === st.vlans?.length;
    st.vlans = st.vlans?.filter((v) => !st.loopVlans!.includes(v));
    if (all) {
      st.blocked = true;
      st.reason =
        'Lien bloqué : il crée une boucle entre switchs. Le simulateur applique un STP simplifié ' +
        '(un seul chemin actif par VLAN entre switchs, sans élection ni temporisation).';
    } else {
      const txt = `VLAN ${st.loopVlans.join(', ')} bloqué(s) sur ce lien : ils formeraient une boucle (STP simplifié, un seul chemin actif par VLAN).`;
      st.warning = st.warning ? `${st.warning} ${txt}` : txt;
    }
  }
  return { net, portLinks, links, ports, radios };
}

/** Liens Wi-Fi actifs (laptop ↔ point d'accès), pour le schéma. */
export function wifiLinksOf(topo: Topo): Link[] {
  const res: Link[] = [];
  for (const [ap, ports] of topo.radios) for (const p of ports) { const l = topo.portLinks.get(key(ap, p)); if (l) res.push(l); }
  return res;
}

/** Ports par lesquels un pont (switch ou point d'accès) peut faire suivre une trame. */
export function bridgePorts(topo: Topo, d: Device): string[] {
  const own = d.ports.map((p) => p.name);
  return d.kind === 'ap' ? [...own, ...(topo.radios.get(d.id) ?? [])] : own;
}

/** Fonctionnement réel d'un port de switch. */
export function portOp(topo: Topo, sw: SwitchDevice, port: string): PortOp {
  return topo.ports.get(key(sw.id, port)) ?? computePortOp(topo.net, topo.portLinks, sw, port);
}

/** Le port de switch transmet-il les trames de ce VLAN (lien actif, VLAN transporté, pas de blocage) ? */
export function forwardsVlan(topo: Topo, sw: SwitchDevice, port: string, v: number): boolean {
  const l = linkAt(topo, sw.id, port);
  if (!l) return false;
  const st = topo.links.get(l.id);
  if (!st || !st.up) return false;
  if (!opCarries(sw, portOp(topo, sw, port), v)) return false;
  return st.vlans ? st.vlans.includes(v) : true;
}

/**
 * Vue locale du switch (comme l'état STP d'un port) : lien actif, VLAN transporté par ce port,
 * et pas bloqué ici, même si le switch d'en face ne connaît pas ce VLAN.
 */
export function localForwarding(topo: Topo, sw: SwitchDevice, port: string, v: number): boolean {
  const l = linkAt(topo, sw.id, port);
  const st = l ? topo.links.get(l.id) : undefined;
  if (!st || !st.up || st.blocked) return false;
  if (!opCarries(sw, portOp(topo, sw, port), v)) return false;
  if (st.loopVlans?.includes(v)) return false;
  return !(st.mismatch && (st.mismatch.a === v || st.mismatch.b === v));
}

/** Ports « actifs » dans un VLAN : en accès dans ce VLAN, ou trunk qui le transporte. */
export function vlanUpPorts(topo: Topo, sw: SwitchDevice, v: number): string[] {
  return sw.ports.map((p) => p.name).filter((p) => localForwarding(topo, sw, p, v));
}

export function linkAt(topo: Topo, device: string, port: string): Link | undefined {
  return topo.portLinks.get(key(device, port));
}

export function peerOf(link: Link, device: string, port: string): LinkEnd {
  return link.a.device === device && link.a.port === port ? link.b : link.a;
}

/** État d'une interface : port physique, sous-interface de routeur ou interface VLAN de switch. */
export function ifState(topo: Topo, d: Device, iface: string): IfState {
  if (!isAdminUp(d, iface)) return 'admin';
  if (d.kind === 'switch' && isSvi(iface)) {
    // Une SVI est active si son VLAN existe et qu'au moins un port actif transporte ce VLAN.
    const v = sviVlan(iface);
    if (!vlanExists(d, v)) return 'down';
    return vlanUpPorts(topo, d, v).length ? 'up' : 'down';
  }
  if (isSubif(iface)) return ifState(topo, d, parentPort(iface)) === 'up' ? 'up' : 'down';
  const l = linkAt(topo, d.id, iface);
  if (!l) return 'down';
  return topo.links.get(l.id)?.up ? 'up' : 'down';
}

/** Le port transmet-il des trames ? (actif et non bloqué par l'anti-boucle) */
export function forwards(topo: Topo, d: Device, port: string): boolean {
  const l = linkAt(topo, d.id, port);
  if (!l) return false;
  const st = topo.links.get(l.id);
  return !!st && st.up && !st.blocked;
}

export function addLink(net: Network, a: LinkEnd, b: LinkEnd): Link | string {
  const da = net.devices[a.device];
  const db = net.devices[b.device];
  if (!da || !db) return 'Équipement introuvable.';
  if (da.id === db.id) return 'Impossible de relier un équipement à lui-même.';
  if (!da.ports.some((p) => p.name === a.port)) return `${da.label} n'a pas de port ${a.port}.`;
  if (!db.ports.some((p) => p.name === b.port)) return `${db.label} n'a pas de port ${b.port}.`;
  for (const l of Object.values(net.links)) {
    for (const e of [l.a, l.b]) {
      if ((e.device === a.device && e.port === a.port) || (e.device === b.device && e.port === b.port)) {
        const d = net.devices[e.device];
        return `Le port ${shortIf(e.port)} de ${d?.label ?? '?'} est déjà utilisé.`;
      }
    }
  }
  net.counters.id += 1;
  const link: Link = { id: `l${net.counters.id}`, a: { ...a }, b: { ...b } };
  net.links[link.id] = link;
  return link;
}

export function removeLink(net: Network, id: string): Link | undefined {
  const l = net.links[id];
  delete net.links[id];
  return l;
}

export function linksOf(net: Network, deviceId: string): Link[] {
  return Object.values(net.links).filter((l) => l.a.device === deviceId || l.b.device === deviceId);
}

export function removeDevice(net: Network, id: string): { device: Device; links: Link[] } | undefined {
  const device = net.devices[id];
  if (!device) return undefined;
  const links = linksOf(net, id);
  for (const l of links) delete net.links[l.id];
  delete net.devices[id];
  return { device, links };
}

export function findByLabel(net: Network, label: string): Device | undefined {
  const low = label.toLowerCase();
  return Object.values(net.devices).find((d) => d.label.toLowerCase() === low);
}

// ---------------------------------------------------------------------------
// Messages console (%LINK / %LINEPROTO) quand l'état d'une interface change.

export type StatusSnapshot = Map<string, string>;

export function snapshotStatus(net: Network): StatusSnapshot {
  const topo = analyze(net);
  const snap: StatusSnapshot = new Map();
  for (const d of Object.values(net.devices)) {
    if (!isIos(d)) continue;
    for (const i of ifaceOrder(d)) snap.set(key(d.id, i), ifState(topo, d, i));
  }
  // Voisins OSPF : seuls les passages à FULL (et la perte d'un voisin FULL) sont journalisés.
  const ospf = computeOspf(topo);
  for (const [id, list] of ospf.neighbors) {
    const pid = (net.devices[id] as IosDevice | undefined)?.running.ospf?.pid ?? 1;
    for (const n of list) if (n.state === 'FULL') snap.set(`ospf|${id}|${n.device}|${n.iface}`, `${pid}|${n.rid}`);
  }
  return snap;
}

export interface ConsoleLog {
  device: string;
  lines: string[];
}

export function statusLogs(net: Network, before: StatusSnapshot): ConsoleLog[] {
  const after = snapshotStatus(net);
  const out = new Map<string, string[]>();
  const push = (dev: string, line: string) => out.set(dev, [...(out.get(dev) ?? []), line]);
  for (const [k, now] of after) {
    if (k.startsWith('ospf|')) continue;
    const old = before.get(k);
    if (old === undefined || old === now) continue;
    const [dev, iface] = k.split('|') as [string, string];
    const lines = out.get(dev) ?? [];
    if (now === 'up') {
      lines.push(`%LINK-3-UPDOWN: Interface ${iface}, changed state to up`);
      lines.push(`%LINEPROTO-5-UPDOWN: Line protocol on Interface ${iface}, changed state to up`);
    } else if (now === 'admin') {
      lines.push(`%LINK-5-CHANGED: Interface ${iface}, changed state to administratively down`);
      if (old === 'up') lines.push(`%LINEPROTO-5-UPDOWN: Line protocol on Interface ${iface}, changed state to down`);
    } else {
      lines.push(`%LINK-3-UPDOWN: Interface ${iface}, changed state to down`);
      if (old === 'up') lines.push(`%LINEPROTO-5-UPDOWN: Line protocol on Interface ${iface}, changed state to down`);
    }
    out.set(dev, lines);
  }
  for (const [k, v] of after) {
    if (!k.startsWith('ospf|') || before.has(k)) continue;
    const [, dev, , iface] = k.split('|') as [string, string, string, string];
    const [pid, rid] = v.split('|');
    push(dev, `%OSPF-5-ADJCHG: Process ${pid}, Nbr ${rid} on ${iface} from LOADING to FULL, Loading Done`);
  }
  for (const [k, v] of before) {
    if (!k.startsWith('ospf|') || after.has(k)) continue;
    const [, dev, , iface] = k.split('|') as [string, string, string, string];
    const [pid, rid] = v.split('|');
    const ifDown = after.get(key(dev, iface)) !== 'up';
    push(dev, `%OSPF-5-ADJCHG: Process ${pid}, Nbr ${rid} on ${iface} from FULL to DOWN, Neighbor Down: ${ifDown ? 'Interface down or detached' : 'Dead timer expired'}`);
  }
  return [...out].map(([device, lines]) => ({ device, lines }));
}

/**
 * Remet les tables en cohérence après un changement :
 * - table MAC : on oublie les ports qui ne transmettent plus ;
 * - ARP : on oublie les interfaces tombées et les associations IP/MAC devenues fausses
 *   (comme le ferait un ARP gratuit envoyé lors d'un changement d'adresse).
 */
const lastTopology = new WeakMap<Network, string>();

export function settle(net: Network): void {
  const topo = analyze(net);
  // Changement de topologie (lien ajouté, retiré, bloqué, VLAN modifiés) : comme STP,
  // on vide les tables MAC pour réapprendre les chemins.
  const signature = [...topo.links]
    .filter(([, s]) => s.up && !s.blocked)
    .map(([id, s]) => `${id}:${s.vlans?.join('.') ?? '*'}`)
    .sort()
    .join(',') + '|' + [...topo.ports].map(([k, o]) => `${k}=${o.mode}/${o.accessVlan}/${o.native}/${o.allowedText}`).join(',');
  const previous = lastTopology.get(net);
  lastTopology.set(net, signature);
  if (previous !== undefined && previous !== signature) {
    for (const d of Object.values(net.devices)) if (d.kind === 'switch') d.macTable = [];
  }
  const valid = new Set<string>();
  const routerMacs = new Set<string>();
  for (const d of Object.values(net.devices)) {
    for (const ipif of ipInterfacesRaw(d)) {
      valid.add(`${ipif.ip}|${ipif.mac}`);
      if (d.kind === 'router' || d.kind === 'firewall') routerMacs.add(ipif.mac);
    }
  }
  for (const d of Object.values(net.devices)) {
    if (d.kind === 'switch') d.macTable = d.macTable.filter((e) => forwardsVlan(topo, d, e.port, e.vlan));
    d.arp = d.arp.filter((e) => ifState(topo, d, e.iface) === 'up' && (valid.has(`${e.ip}|${e.mac}`) || (!!e.proxy && routerMacs.has(e.mac))));
  }
}

/** Interfaces portant une adresse IP, sans tenir compte de leur état. */
export function ipInterfacesRaw(d: Device): { iface: string; ip: string; mask: string; mac: string }[] {
  if (isHost(d)) {
    const c = d.ipConfig;
    const nic = hostNic(d);
    return c.ip && c.mask ? [{ iface: nic.name, ip: c.ip, mask: c.mask, mac: nic.mac }] : [];
  }
  const res: { iface: string; ip: string; mask: string; mac: string }[] = [];
  if (d.kind === 'ap') return res;
  for (const [iface, cfg] of Object.entries(d.running.interfaces)) {
    // Pare-feu : une interface sans nameif ne fait passer aucun trafic.
    if (!cfg.ip || (d.kind === 'firewall' && !cfg.nameif)) continue;
    const mac = portMac(d, iface);
    if (mac) res.push({ iface, ip: cfg.ip.ip, mask: cfg.ip.mask, mac });
  }
  return res;
}

export function describeDevice(d: Device): string {
  return displayName(d);
}
