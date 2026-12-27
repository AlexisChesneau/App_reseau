// Couche 2 : envoi de trames Ethernet, VLAN 802.1Q, commutation et apprentissage des MAC.

import { portMac, shortIf } from './devices';
import { bridgePorts, forwardsVlan, ifState, isAdminUp, linkAt, peerOf, portOp, type PortOp, type Topo } from './network';
import type { ApDevice, Device, Diagnostic, IosDevice, SwitchDevice } from './types';
import { hasConfig, isHost, hostWord, isRadio } from './types';
import { apIngressDiag, apTag } from './wifi';
import { isSubif, isSvi, parentPort, subifsOf, sviName, sviVlan, vlanExists } from './vlan';

export const BROADCAST = 'ffff.ffff.ffff';

export interface Frame {
  srcMac: string;
  dstMac: string;
}

export interface Receiver {
  device: string;
  iface: string;
}

/** Étiquette 802.1Q sur le câble : numéro de VLAN, ou null pour une trame sans étiquette. */
type Tag = number | null;

/** Port physique et étiquette utilisés pour émettre depuis une interface (port ou sous-interface). */
function wireOut(d: Device, iface: string): { port: string; tag: Tag } | null {
  if (d.kind === 'router' && isSubif(iface)) {
    const enc = d.running.interfaces[iface]?.encap;
    if (!enc) return null;
    return { port: parentPort(iface), tag: enc.native ? null : enc.vlan };
  }
  return { port: iface, tag: null };
}

/** Interface d'un routeur qui accepte une trame reçue sur un port avec cette étiquette. */
export function routerIngress(r: IosDevice, port: string, tag: Tag): string | undefined {
  const subs = subifsOf(r, port);
  if (tag === null) return subs.find((s) => r.running.interfaces[s]?.encap?.native) ?? port;
  return subs.find((s) => {
    const enc = r.running.interfaces[s]?.encap;
    return enc && !enc.native && enc.vlan === tag;
  });
}

type Ingress = { vlan: number } | { error: 'tagged-on-access' | 'not-allowed' | 'vlan-absent'; vlan: number };

/** VLAN d'une trame entrant sur un port de switch (ou la raison du refus). */
function classify(sw: SwitchDevice, op: PortOp, tag: Tag): Ingress {
  if (op.mode === 'access') {
    if (tag !== null) return { error: 'tagged-on-access', vlan: tag };
    return vlanExists(sw, op.accessVlan) ? { vlan: op.accessVlan } : { error: 'vlan-absent', vlan: op.accessVlan };
  }
  const v = tag ?? op.native;
  if (!vlanExists(sw, v)) return { error: 'vlan-absent', vlan: v };
  if (op.allowed !== null && !op.allowed.has(v)) return { error: 'not-allowed', vlan: v };
  return { vlan: v };
}

const egressTag = (op: PortOp, v: number): Tag => (op.mode === 'trunk' && v !== op.native ? v : null);

/**
 * Envoie une trame depuis une interface et renvoie les interfaces qui l'acceptent
 * (celles dont la MAC correspond, ou toutes pour un broadcast).
 */
export function sendFrame(topo: Topo, origin: Receiver, frame: Frame, opts: { learn?: boolean } = {}): Receiver[] {
  const doLearn = opts.learn ?? true;
  const net = topo.net;
  const dev = net.devices[origin.device];
  if (!dev) return [];
  const receivers: Receiver[] = [];
  const visited = new Set<string>();

  const accept = (d: Device, port: string, tag: Tag) => {
    let iface: string | undefined = port;
    if (isHost(d) && tag !== null) return; // une carte réseau de laptop ignore les trames étiquetées
    if (d.kind === 'router') {
      iface = routerIngress(d, port, tag);
      if (!iface || !isAdminUp(d, iface)) return;
    }
    const mac = portMac(d, iface);
    if (frame.dstMac === BROADCAST || mac === frame.dstMac) receivers.push({ device: d.id, iface });
  };

  const sendOut = (d: Device, port: string, tag: Tag) => {
    const link = linkAt(topo, d.id, port);
    if (!link || !topo.links.get(link.id)?.up) return;
    const peer = peerOf(link, d.id, port);
    const pd = net.devices[peer.device];
    if (!pd || !isAdminUp(pd, peer.port)) return;
    if (pd.kind === 'switch') {
      const c = classify(pd, portOp(topo, pd, peer.port), tag);
      if ('error' in c || !forwardsVlan(topo, pd, peer.port, c.vlan)) return;
      switchIn(pd, peer.port, c.vlan);
    } else if (pd.kind === 'ap') apIn(pd, peer.port, tag);
    else accept(pd, peer.port, tag);
  };

  // Point d'accès : pont entre ses clients Wi-Fi (sans étiquette) et son câble (VLAN 1 sans étiquette, sinon 802.1Q).
  const apIn = (ap: ApDevice, ingress: string, tag: Tag) => {
    const wire = apTag(ap);
    if (isRadio(ingress) ? tag !== null : tag !== wire) return;
    if (visited.has(ap.id)) return;
    visited.add(ap.id);
    for (const p of bridgePorts(topo, ap)) {
      if (p === ingress) continue;
      sendOut(ap, p, isRadio(p) ? null : wire);
    }
  };

  const switchIn = (sw: SwitchDevice, ingress: string | null, v: number) => {
    const k = `${sw.id}|${v}`;
    if (visited.has(k)) return;
    visited.add(k);
    if (ingress && doLearn) learn(sw, v, frame.srcMac, ingress);
    const svi = sviName(v);
    const sviUp = !!sw.running.interfaces[svi] && ifState(topo, sw, svi) === 'up';
    if (frame.dstMac === sw.baseMac) {
      if (ingress && sviUp) receivers.push({ device: sw.id, iface: svi });
      return;
    }
    if (frame.dstMac === BROADCAST && ingress && sviUp) receivers.push({ device: sw.id, iface: svi });
    const out = (p: string) => {
      if (p !== ingress && forwardsVlan(topo, sw, p, v)) sendOut(sw, p, egressTag(portOp(topo, sw, p), v));
    };
    const known = frame.dstMac === BROADCAST ? undefined : sw.macTable.find((e) => e.vlan === v && e.mac === frame.dstMac);
    if (known) {
      out(known.port);
      return;
    }
    for (const p of sw.ports) out(p.name);
  };

  if (dev.kind === 'switch' && isSvi(origin.iface)) switchIn(dev, null, sviVlan(origin.iface));
  else {
    const w = wireOut(dev, origin.iface);
    if (w) sendOut(dev, w.port, w.tag);
  }
  return receivers;
}

function learn(sw: SwitchDevice, vlan: number, mac: string, port: string) {
  if (mac === sw.baseMac) return;
  const e = sw.macTable.find((x) => x.vlan === vlan && x.mac === mac);
  if (e) e.port = port;
  else sw.macTable.push({ vlan, mac, port });
}

// ---------------------------------------------------------------------------
// Explications : pourquoi une trame n'arrive pas.

interface Hop {
  link: string;
  from: { device: string; port: string };
  to: { device: string; port: string };
}

/**
 * Chemin physique entre une interface et l'interface cible, à travers des switchs uniquement.
 * On préfère un chemin par des liens actifs ; à défaut on ignore leur état. Sert à expliquer un échec.
 */
export function physicalPath(topo: Topo, from: Receiver, targetDevice: string, targetIface: string): { hops: Hop[] } | null {
  return pathSearch(topo, from, targetDevice, targetIface, true) ?? pathSearch(topo, from, targetDevice, targetIface, false);
}

function pathSearch(topo: Topo, from: Receiver, targetDevice: string, targetIface: string, activeOnly: boolean): { hops: Hop[] } | null {
  const net = topo.net;
  const origin = net.devices[from.device];
  if (!origin) return null;
  const targetPort = parentPort(targetIface);
  type Node = { device: string; port: string | null; hops: Hop[] };
  const startPorts = origin.kind === 'switch' && isSvi(from.iface) ? origin.ports.map((p) => p.name) : [parentPort(from.iface)];
  const queue: Node[] = [];
  const seen = new Set<string>([origin.id]);
  const push = (d: Device, port: string, hops: Hop[]) => {
    const l = linkAt(topo, d.id, port);
    if (!l) return;
    const st = topo.links.get(l.id);
    if (activeOnly && (!st?.up || st.blocked)) return;
    const peer = peerOf(l, d.id, port);
    queue.push({ device: peer.device, port: peer.port, hops: [...hops, { link: l.id, from: { device: d.id, port }, to: { ...peer } }] });
  };
  for (const p of startPorts) push(origin, p, []);
  while (queue.length) {
    const n = queue.shift()!;
    const d = net.devices[n.device];
    if (!d) continue;
    if (d.id === targetDevice && (n.port === targetPort || (d.kind === 'switch' && isSvi(targetIface)))) return { hops: n.hops };
    if ((d.kind !== 'switch' && d.kind !== 'ap') || seen.has(d.id)) continue;
    seen.add(d.id);
    for (const p of bridgePorts(topo, d)) if (p !== n.port) push(d, p, n.hops);
  }
  return null;
}

/**
 * Suit une trame le long du chemin physique vers la cible et renvoie le premier point de blocage :
 * port éteint, boucle, VLAN différent, trunk mal configuré, sous-interface absente...
 */
export function explainL2(topo: Topo, from: Receiver, targetDevice: string, targetIface: string): Diagnostic | null {
  const net = topo.net;
  const origin = net.devices[from.device];
  const path = physicalPath(topo, from, targetDevice, targetIface);
  if (!origin || !path) return null;
  let vlan: number | null = null; // VLAN courant dans un switch
  let tag: Tag = null; // étiquette sur le câble
  let source = ''; // où la trame a reçu son VLAN (port d'accès ou VLAN natif)
  if (origin.kind === 'switch' && isSvi(from.iface)) vlan = sviVlan(from.iface);
  else {
    const w = wireOut(origin, from.iface);
    if (!w) return { device: origin.label, iface: from.iface, reason: `La sous-interface ${from.iface} n'a pas d'encapsulation.`, hint: `interface ${from.iface}, puis encapsulation dot1Q <vlan>.` };
    tag = w.tag;
  }
  for (const h of path.hops) {
    const fd = net.devices[h.from.device];
    const td = net.devices[h.to.device];
    const l = net.links[h.link] ?? linkAt(topo, h.from.device, h.from.port);
    const st = topo.links.get(h.link);
    if (!fd || !td || !l || !st) return null;
    // Sortie d'un point d'accès : sans étiquette vers la radio, étiquette du VLAN du SSID sur le câble.
    if (fd.kind === 'ap') {
      tag = isRadio(h.from.port) ? null : apTag(fd);
      vlan = null;
    }
    // Sortie d'un switch : le port transporte-t-il le VLAN ?
    if (fd.kind === 'switch' && vlan !== null) {
      const op = portOp(topo, fd, h.from.port);
      const why = egressProblem(fd, h.from.port, op, vlan, td);
      if (why) return why;
      tag = egressTag(op, vlan);
    }
    // Le câble lui-même.
    if (!st.up) {
      const off = [l.a, l.b].find((e) => {
        const ed = net.devices[e.device];
        return ed && hasConfig(ed) && ed.running.interfaces[e.port]?.shutdown;
      });
      const offDev = off ? net.devices[off.device] : undefined;
      if (off && offDev) {
        return { device: offDev.label, iface: off.port, reason: `Interface ${shortIf(off.port)} éteinte (shutdown) sur le chemin.`, hint: `Sur ${offDev.label} : interface ${off.port}, puis no shutdown.` };
      }
      return { device: fd.label, iface: h.from.port, reason: st.reason ?? 'Lien inactif.', hint: 'Vérifiez le câblage.' };
    }
    if (fd.kind === 'switch' && td.kind === 'switch' && vlan !== null) {
      if (st.mismatch && (st.mismatch.a === vlan || st.mismatch.b === vlan)) {
        return {
          device: fd.label, iface: h.from.port,
          reason: `Le VLAN ${vlan} est bloqué sur le lien ${fd.label} ${shortIf(h.from.port)} ↔ ${td.label} ${shortIf(h.to.port)} : les deux côtés n'ont pas le même VLAN sans étiquette (VLAN ${st.mismatch.a} d'un côté, ${st.mismatch.b} de l'autre).`,
          hint: 'Mettez le même mode et le même VLAN natif des deux côtés (switchport mode trunk, switchport trunk native vlan <n>).',
        };
      }
      if (st.loopVlans?.includes(vlan)) {
        return {
          device: fd.label, iface: h.from.port,
          reason: `Le VLAN ${vlan} est bloqué sur ce lien pour éviter une boucle entre switchs (STP simplifié).`,
          hint: 'Retirez le câble en trop entre les switchs.',
        };
      }
    }
    // Arrivée sur l'équipement suivant.
    if (td.kind === 'switch') {
      const op = portOp(topo, td, h.to.port);
      const c = classify(td, op, tag);
      if ('error' in c) return ingressProblem(td, h.to.port, op, c, fd, h.from.port);
      if (tag === null && vlan === null) {
        source = op.mode === 'access'
          ? `le port ${td.label} ${shortIf(h.to.port)} est en accès dans le VLAN ${c.vlan}`
          : `${td.label} ${shortIf(h.to.port)} est un trunk : les trames sans étiquette y vont dans le VLAN natif ${c.vlan}`;
      }
      vlan = c.vlan;
      if (td.id === targetDevice && isSvi(targetIface) && sviVlan(targetIface) !== vlan) {
        return {
          device: td.label, iface: targetIface,
          reason: `La trame arrive sur ${td.label} dans le VLAN ${vlan}, mais l'adresse visée est sur l'interface ${targetIface}.`,
          hint: `L'adresse de gestion doit être sur l'interface du VLAN où se trouve l'émetteur (interface vlan ${vlan}).`,
        };
      }
    } else if (td.kind === 'ap') {
      if (!isRadio(h.to.port) && tag !== apTag(td)) {
        const mode = fd.kind === 'switch' ? (() => { const op = portOp(topo, fd, h.from.port); return op.mode === 'access' ? `en accès VLAN ${op.accessVlan}` : `trunk, VLAN natif ${op.native}`; })() : 'carte réseau';
        return apIngressDiag(td, fd, h.from.port, tag, mode);
      }
    } else if (isHost(td)) {
      if (tag !== null) {
        return {
          device: fd.label, iface: h.from.port,
          reason: `${td.label} reçoit des trames étiquetées 802.1Q (VLAN ${tag}) : ${fd.label} ${shortIf(h.from.port)} est en trunk, alors qu'un ${hostWord(td)} se branche sur un port en accès.`,
          hint: `Sur ${fd.label} : interface ${h.from.port}, switchport mode access, puis switchport access vlan <n>.`,
        };
      }
    } else if (td.kind === 'router') {
      const got = routerIngress(td, h.to.port, tag);
      const peerOp = fd.kind === 'switch' ? portOp(topo, fd, h.from.port) : undefined;
      if (got !== targetIface && td.id === targetDevice) return routerProblem(td, h.to.port, targetIface, tag, fd, h.from.port, vlan, peerOp, source);
    }
  }
  return null;
}

function egressProblem(sw: SwitchDevice, port: string, op: PortOp, v: number, peer: Device): Diagnostic | null {
  const base = { device: sw.label, iface: port };
  if (op.mode === 'access' && op.accessVlan !== v) {
    return {
      ...base,
      reason: `${sw.label} ${shortIf(port)} (vers ${peer.label}) est en accès dans le VLAN ${op.accessVlan} : la trame du VLAN ${v} ne sort pas par ce port.`,
      hint: peer.kind === 'ap' && peer.wifi.vlan !== 1
        ? `${peer.label} étiquette son réseau Wi-Fi (VLAN ${peer.wifi.vlan}) : le port en face doit être un trunk (interface ${port}, switchport mode trunk).`
        : peer.kind === 'switch' || peer.kind === 'router'
          ? `Si ce lien doit transporter plusieurs VLAN, mettez ${shortIf(port)} en trunk (switchport mode trunk).`
          : `Si ${peer.label} doit être dans le VLAN ${v} : interface ${port}, puis switchport access vlan ${v}.`,
    };
  }
  if (op.mode === 'trunk' && op.allowed !== null && !op.allowed.has(v)) {
    return { ...base, reason: `Le trunk ${sw.label} ${shortIf(port)} n'autorise pas le VLAN ${v}.`, hint: `interface ${port}, puis switchport trunk allowed vlan add ${v}.` };
  }
  return null;
}

function ingressProblem(sw: SwitchDevice, port: string, op: PortOp, c: { error: string; vlan: number }, peer: Device, peerPort: string): Diagnostic {
  const base = { device: sw.label, iface: port };
  if (c.error === 'tagged-on-access') {
    return {
      ...base,
      reason: `${sw.label} ${shortIf(port)} est en accès (VLAN ${op.accessVlan}) mais reçoit des trames étiquetées VLAN ${c.vlan} : en face, ${peer.label} ${shortIf(peerPort)} envoie en 802.1Q (${peer.kind === 'ap' ? `VLAN de son réseau Wi-Fi` : 'trunk ou sous-interface'}).`,
      hint: peer.kind === 'router'
        ? `Pour un routeur avec sous-interfaces, le port du switch doit être en trunk : interface ${port}, switchport mode trunk.`
        : peer.kind === 'ap'
          ? `${peer.label} place son réseau Wi-Fi dans le VLAN ${c.vlan} (trames étiquetées) : interface ${port}, switchport mode trunk. Ou mettez le VLAN 1 sur ${peer.label} et laissez ${shortIf(port)} en accès VLAN ${op.accessVlan}.`
          : 'Mettez les deux côtés du lien en trunk : switchport mode trunk.',
    };
  }
  if (c.error === 'not-allowed') {
    return { ...base, reason: `Le trunk ${sw.label} ${shortIf(port)} n'autorise pas le VLAN ${c.vlan}.`, hint: `interface ${port}, puis switchport trunk allowed vlan add ${c.vlan}.` };
  }
  return op.mode === 'access'
    ? { ...base, reason: `${sw.label} ${shortIf(port)} est affecté au VLAN ${c.vlan}, qui n'existe pas sur ${sw.label} : le port est inactif.`, hint: `Créez le VLAN (vlan ${c.vlan}) ou changez de VLAN (switchport access vlan <n>). Vérifiez avec show vlan brief.` }
    : { ...base, reason: `${sw.label} ne connaît pas le VLAN ${c.vlan} : les trames de ce VLAN arrivant par le trunk ${shortIf(port)} sont jetées.`, hint: `Sur ${sw.label} : configure terminal, puis vlan ${c.vlan}. Vérifiez avec show vlan brief.` };
}

function routerProblem(
  r: IosDevice, port: string, target: string, tag: Tag, peer: Device, peerPort: string,
  vlan: number | null, peerOp: PortOp | undefined, source: string,
): Diagnostic {
  const base = { device: r.label, iface: port };
  const enc = r.running.interfaces[target]?.encap;
  const origin = source ? ` (${source})` : '';
  if (isSubif(target) && enc && !enc.native && tag === null) {
    if (peerOp?.mode === 'trunk') {
      return {
        ...base,
        reason: `La trame circule dans le VLAN ${vlan ?? '?'}${origin}, VLAN natif du trunk ${peer.label} ${shortIf(peerPort)}, donc sans étiquette ; or la sous-interface ${shortIf(target)} attend le VLAN ${enc.vlan}.`,
        hint: `Vérifiez le VLAN du port de l'émetteur sur le switch (switchport access vlan ${enc.vlan}) et show vlan brief.`,
      };
    }
    return {
      ...base,
      reason: `${r.label} ${shortIf(port)} reçoit des trames sans étiquette${peer.kind === 'switch' ? ` : ${peer.label} ${shortIf(peerPort)} est en accès` : ''}, alors que la sous-interface ${shortIf(target)} attend le VLAN ${enc.vlan} étiqueté (802.1Q).`,
      hint: peer.kind === 'switch' ? `Sur ${peer.label} : interface ${peerPort}, puis switchport mode trunk.` : 'Reliez le routeur à un port de switch en trunk.',
    };
  }
  if (isSubif(target) && enc && tag !== null && enc.vlan !== tag) {
    return {
      ...base,
      reason: `La trame arrive sur ${r.label} dans le VLAN ${tag}${origin}, mais l'adresse visée est sur ${shortIf(target)}, en encapsulation dot1Q ${enc.vlan}.`,
      hint: `Le VLAN du port de l'émetteur et le numéro d'encapsulation de la sous-interface doivent correspondre (switchport access vlan / encapsulation dot1Q).`,
    };
  }
  if (!isSubif(target) && tag !== null) {
    return {
      ...base,
      reason: `${r.label} ${shortIf(port)} reçoit des trames étiquetées VLAN ${tag}${origin} : l'interface physique ne traite que les trames sans étiquette.`,
      hint: `Créez une sous-interface : interface ${port}.${tag}, encapsulation dot1Q ${tag}, puis ip address. Ou mettez le port du switch en accès.`,
    };
  }
  return { ...base, reason: `${r.label} ${shortIf(port)} n'accepte pas cette trame${origin}.`, hint: 'Vérifiez les sous-interfaces (show running-config) et le trunk du switch.' };
}
