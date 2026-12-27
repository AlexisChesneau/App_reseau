// Export / import JSON du réseau, avec vérification de la structure.

import { AP_PORT, defaultServices, ensureWifi, LAPTOP_PORT, ROUTER_PORTS, SWITCH_PORTS } from './devices';
import { FW_PORTS } from './fw';
import { isIpv4 } from './ip';
import { VLAN_NORMAL_MAX } from './vlan';
import { SSID_MAX } from './wifi';
import type { Device, Network } from './types';

export function exportNetwork(net: Network): string {
  return JSON.stringify(net, null, 2);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Lit un fichier exporté. Renvoie le réseau ou un message d'erreur en français. */
export function importNetwork(text: string): Network | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return 'Ce fichier n\'est pas un JSON valide.';
  }
  if (!isObj(data) || data.format !== 'atelier-reseau') return 'Ce fichier ne vient pas de cette application.';
  if (data.version !== 1) return `Version de fichier non gérée (${String(data.version)}).`;
  if (!isObj(data.devices) || !isObj(data.links) || !isObj(data.counters)) return 'Fichier incomplet.';
  for (const [id, d] of Object.entries(data.devices)) {
    const err = checkDevice(id, d);
    if (err) return err;
  }
  const devices = data.devices as Record<string, Device>;
  for (const [id, l] of Object.entries(data.links)) {
    if (!isObj(l) || l.id !== id || !isObj(l.a) || !isObj(l.b)) return `Liaison ${id} invalide.`;
    for (const e of [l.a, l.b]) {
      const d = devices[String(e.device)];
      if (!d || !d.ports.some((p) => p.name === e.port)) return `Liaison ${id} : extrémité inconnue.`;
    }
  }
  const net = data as unknown as Network;
  // Fichiers de l'étape 1 : pas encore de base de VLAN sur les switchs.
  for (const d of Object.values(net.devices)) if (d.kind === 'switch') d.vlans ??= {};
  for (const d of Object.values(net.devices)) if (d.kind === 'server') d.services ??= defaultServices(d.label);
  // Fichiers d'avant le Wi-Fi : le laptop reçoit sa carte Wi-Fi (désactivée, nouvelle adresse MAC).
  for (const d of Object.values(net.devices)) if (d.kind === 'laptop') ensureWifi(net, d);
  return net;
}

const HOST_KINDS = ['laptop', 'pc', 'server'];

function checkDevice(id: string, d: unknown): string | null {
  if (!isObj(d) || d.id !== id || typeof d.label !== 'string') return `Équipement ${id} invalide.`;
  if (typeof d.x !== 'number' || typeof d.y !== 'number' || !Array.isArray(d.ports) || !Array.isArray(d.arp)) return `Équipement ${id} invalide.`;
  const expected = d.kind === 'router' ? ROUTER_PORTS : d.kind === 'switch' ? SWITCH_PORTS : HOST_KINDS.includes(d.kind as string) ? [LAPTOP_PORT] : d.kind === 'firewall' ? FW_PORTS : d.kind === 'ap' ? [AP_PORT] : null;
  if (!expected) return `Type d'équipement inconnu : ${String(d.kind)}.`;
  const names = (d.ports as unknown[]).map((p) => (isObj(p) ? p.name : null));
  if (names.join() !== expected.join()) return `Ports inattendus sur ${d.label}.`;
  if (d.kind === 'ap') {
    const w = d.wifi;
    if (!isObj(w) || typeof w.ssid !== 'string' || w.ssid.length > SSID_MAX || (w.security !== 'open' && w.security !== 'wpa2') || typeof w.key !== 'string'
      || typeof w.vlan !== 'number' || !Number.isInteger(w.vlan) || w.vlan < 1 || w.vlan > 4094) return `Réglages Wi-Fi invalides sur ${d.label}.`;
    return null;
  }
  if (HOST_KINDS.includes(d.kind as string)) {
    const c = d.ipConfig;
    if (!isObj(c) || (c.mode !== 'static' && c.mode !== 'dhcp')) return `Configuration IP invalide sur ${d.label}.`;
    for (const k of ['ip', 'mask', 'gateway'] as const) {
      if (typeof c[k] !== 'string' || (c[k] !== '' && !isIpv4(c[k] as string))) return `Adresse invalide sur ${d.label}.`;
    }
    for (const k of ['dns', 'dhcpServer'] as const) {
      if (c[k] !== undefined && (typeof c[k] !== 'string' || !isIpv4(c[k] as string))) return `Adresse invalide sur ${d.label}.`;
    }
    if (d.kind === 'server' && d.services !== undefined) {
      const v = d.services;
      if (!isObj(v) || !isObj(v.dhcp) || !isObj(v.dns) || !isObj(v.http)) return `Services invalides sur ${d.label}.`;
      if (!Array.isArray(v.dhcp.pools) || !Array.isArray(v.dns.records) || typeof v.http.title !== 'string' || typeof v.http.body !== 'string') return `Services invalides sur ${d.label}.`;
      for (const p of v.dhcp.pools as unknown[]) {
        if (!isObj(p) || typeof p.name !== 'string' || typeof p.start !== 'string' || typeof p.mask !== 'string' || typeof p.gateway !== 'string' || typeof p.dns !== 'string' || typeof p.max !== 'number') return `Pool DHCP invalide sur ${d.label}.`;
      }
      for (const r of v.dns.records as unknown[]) {
        if (!isObj(r) || typeof r.name !== 'string' || typeof r.ip !== 'string' || !isIpv4(r.ip)) return `Enregistrement DNS invalide sur ${d.label}.`;
      }
    }
    if (d.wifi !== undefined) {
      const w = d.wifi;
      if (d.kind !== 'laptop' || !isObj(w) || typeof w.mac !== 'string' || typeof w.on !== 'boolean' || typeof w.ssid !== 'string' || typeof w.key !== 'string') return `Carte Wi-Fi invalide sur ${d.label}.`;
    }
    if (d.state !== undefined && !isObj(d.state)) return `État invalide sur ${d.label}.`;
  } else {
    if (!isObj(d.running) || typeof d.running.hostname !== 'string' || !isObj(d.running.interfaces)) return `Configuration invalide sur ${d.label}.`;
    if (d.state !== undefined && !isObj(d.state)) return `État invalide sur ${d.label}.`;
    for (const k of ['acls', 'dhcpPools', 'nat', 'con', 'vty', 'objects'] as const) {
      if (d.running[k] !== undefined && !isObj(d.running[k])) return `Configuration invalide sur ${d.label}.`;
    }
    for (const k of ['users', 'routes', 'dhcpExcluded', 'fwRoutes', 'accessGroups'] as const) {
      if (d.running[k] !== undefined && !Array.isArray(d.running[k])) return `Configuration invalide sur ${d.label}.`;
    }
    if (d.kind === 'switch' && (typeof d.baseMac !== 'string' || !Array.isArray(d.macTable))) return `Switch ${d.label} invalide.`;
    if (d.kind === 'switch' && d.vlans !== undefined) {
      if (!isObj(d.vlans)) return `VLAN invalides sur ${d.label}.`;
      for (const [v, info] of Object.entries(d.vlans)) {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 2 || n > VLAN_NORMAL_MAX || !isObj(info) || typeof info.name !== 'string') return `VLAN ${v} invalide sur ${d.label}.`;
      }
    }
  }
  return null;
}
