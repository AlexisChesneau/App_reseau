// Wi-Fi : points d'accès autonomes (un SSID, ouvert ou WPA2-Personnel, un VLAN) et laptops clients.
// L'association est calculée à partir des réglages (pas de portée radio : tous les points d'accès
// du schéma sont « à portée »). Un laptop associé est relié au point d'accès par un lien virtuel.

import { shortIf } from './devices';
import type { ApDevice, Device, Diagnostic, LaptopDevice, Network } from './types';

export const SSID_MAX = 32;
export const KEY_MIN = 8;
export const KEY_MAX = 63;

/** Le point d'accès diffuse-t-il un réseau ? (SSID renseigné, clé valide en WPA2) */
export function broadcasting(ap: ApDevice): boolean {
  const w = ap.wifi;
  return !!w.ssid && (w.security === 'open' || w.key.length >= KEY_MIN);
}

/** Étiquette 802.1Q posée par le point d'accès sur son câble : aucune pour le VLAN 1. */
export function apTag(ap: ApDevice): number | null {
  return ap.wifi.vlan === 1 ? null : ap.wifi.vlan;
}

export const securityText = (s: 'open' | 'wpa2') => (s === 'open' ? 'Ouvert (sans clé)' : 'WPA2-Personnel');

export type WifiStatus =
  | { state: 'off' }
  | { state: 'ok'; ap: ApDevice }
  | { state: 'no-ssid' | 'not-found' | 'bad-key'; diag: Diagnostic };

const aps = (net: Network) => Object.values(net.devices).filter((d): d is ApDevice => d.kind === 'ap').sort((a, b) => a.id.localeCompare(b.id, 'fr', { numeric: true }));

/** Réseaux Wi-Fi visibles (un SSID diffusé par un ou plusieurs points d'accès). */
export function visibleNetworks(net: Network): { ssid: string; security: 'open' | 'wpa2'; aps: string[] }[] {
  const res: { ssid: string; security: 'open' | 'wpa2'; aps: string[] }[] = [];
  for (const ap of aps(net)) {
    if (!broadcasting(ap)) continue;
    const same = res.find((n) => n.ssid === ap.wifi.ssid && n.security === ap.wifi.security);
    if (same) same.aps.push(ap.label);
    else res.push({ ssid: ap.wifi.ssid, security: ap.wifi.security, aps: [ap.label] });
  }
  return res;
}

/** Association d'un laptop : point d'accès choisi, ou la raison de l'échec. */
export function wifiStatus(net: Network, pc: LaptopDevice): WifiStatus {
  const w = pc.wifi;
  if (pc.kind !== 'laptop' || !w?.on) return { state: 'off' };
  const base = { device: pc.label, iface: 'Wi-Fi' };
  if (!w.ssid) {
    return { state: 'no-ssid', diag: { ...base, reason: `${pc.label} est en Wi-Fi mais n'est connecté à aucun réseau.`, hint: `Onglet Carte réseau de ${pc.label} : choisissez un réseau Wi-Fi, puis Se connecter.` } };
  }
  const all = aps(net);
  const same = all.filter((ap) => broadcasting(ap) && ap.wifi.ssid === w.ssid);
  if (!same.length) {
    const near = all.find((ap) => broadcasting(ap) && ap.wifi.ssid.toLowerCase() === w.ssid.toLowerCase());
    const silent = all.find((ap) => ap.wifi.ssid === w.ssid);
    const reason = near
      ? `Aucun point d'accès ne diffuse le réseau « ${w.ssid} » : ${near.label} diffuse « ${near.wifi.ssid} » (le SSID tient compte des majuscules).`
      : silent
        ? `Le réseau « ${w.ssid} » n'est pas diffusé : sur ${silent.label}, la sécurité WPA2 n'a pas de clé valide (${KEY_MIN} caractères minimum).`
        : `Aucun point d'accès ne diffuse le réseau « ${w.ssid} ».`;
    return { state: 'not-found', diag: { ...base, reason, hint: 'Vérifiez le SSID sur le point d\'accès (onglet Wi-Fi) et choisissez un réseau de la liste sur le laptop.' } };
  }
  const ok = same.find((ap) => ap.wifi.security === 'open' || ap.wifi.key === w.key);
  if (ok) return { state: 'ok', ap: ok };
  const ap = same[0]!;
  return {
    state: 'bad-key',
    diag: {
      ...base,
      reason: w.key
        ? `La clé saisie sur ${pc.label} ne correspond pas à celle du réseau « ${w.ssid} » (${securityText('wpa2')}, ${ap.label}) : l'authentification échoue.`
        : `Le réseau « ${w.ssid} » est protégé (${securityText('wpa2')}) et aucune clé n'a été saisie sur ${pc.label}.`,
      hint: `Saisissez sur ${pc.label} la même clé que sur ${ap.label} (majuscules comprises).`,
    },
  };
}

/** Laptops associés à un point d'accès. */
export function wifiClients(net: Network, apId: string): LaptopDevice[] {
  return Object.values(net.devices).filter((d): d is LaptopDevice => {
    if (d.kind !== 'laptop' || !d.wifi?.on) return false;
    const s = wifiStatus(net, d);
    return s.state === 'ok' && s.ap.id === apId;
  });
}

/** Explication quand une trame Wi-Fi est refusée sur le câble du point d'accès (VLAN / étiquette). */
export function apIngressDiag(ap: ApDevice, peer: Device, peerPort: string, tag: number | null, peerMode: string): Diagnostic {
  const want = apTag(ap);
  const base = { device: ap.label, iface: shortIf(ap.ports[0]!.name) };
  const from = `${peer.label} ${shortIf(peerPort)}`;
  if (want !== null && tag === null) {
    return {
      ...base,
      reason: `${ap.label} place le réseau « ${ap.wifi.ssid} » dans le VLAN ${want} : sur son câble, ces trames sont étiquetées 802.1Q. Or ${from} (${peerMode}) envoie des trames sans étiquette, que ${ap.label} n'associe à aucun réseau Wi-Fi.`,
      hint: peer.kind === 'switch'
        ? `Sur ${peer.label} : interface ${peerPort}, switchport mode trunk (et le VLAN ${want} doit exister : vlan ${want}). Ou remettez le VLAN 1 sur ${ap.label} et ${shortIf(peerPort)} en accès.`
        : `Reliez ${ap.label} à un port de switch en trunk, ou remettez le VLAN 1 sur ${ap.label}.`,
    };
  }
  if (want === null && tag !== null) {
    return {
      ...base,
      reason: `${ap.label} est en VLAN 1 (trames sans étiquette), mais reçoit des trames étiquetées VLAN ${tag} de ${from} (${peerMode}) : elles ne correspondent à aucun réseau Wi-Fi.`,
      hint: `Mettez le VLAN ${tag} dans les réglages Wi-Fi de ${ap.label}, ou ${shortIf(peerPort)} en accès dans le VLAN ${tag} (switchport mode access, switchport access vlan ${tag}).`,
    };
  }
  return {
    ...base,
    reason: `${ap.label} place le réseau « ${ap.wifi.ssid} » dans le VLAN ${want}, mais la trame arrive de ${from} étiquetée VLAN ${tag}.`,
    hint: `Le VLAN du réseau Wi-Fi (sur ${ap.label}) et le VLAN de l'émetteur doivent être les mêmes.`,
  };
}
