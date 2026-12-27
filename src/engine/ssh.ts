// SSH : connexion TCP 22 d'un client vers un routeur ou un switch, puis authentification.

import { entryLine, evalAcl } from './acl';
import { travelRetry, type Packet } from './l3';
import { analyze, settle } from './network';
import { checkSecret } from './secret';
import type { Diagnostic, IosDevice, LineConfig, Network } from './types';
import { isHost, hostWord } from './types';

export const DEFAULT_VTY: LineConfig = { login: 'line' };

export function vtyOf(d: { running: { vty?: LineConfig } }): LineConfig {
  return d.running.vty ?? DEFAULT_VTY;
}

export type SshStatus = 'ok' | 'refused' | 'timeout' | 'closed' | 'general-failure';

export interface SshAttempt {
  status: SshStatus;
  device?: IosDevice;
  /** Adresse source vue par l'équipement (après NAT éventuelle). */
  seenFrom?: string;
  diag?: Diagnostic;
  direction?: 'aller' | 'retour';
}

let nextPort = 49152;

/** Ouverture de la connexion TCP vers le port 22 (aller et retour), et contrôles côté serveur. */
export function sshConnect(net: Network, fromId: string, dst: string): SshAttempt {
  settle(net);
  const topo = analyze(net);
  const sport = nextPort++;
  if (nextPort > 65000) nextPort = 49152;
  const syn: Packet = { src: '', dst, ttl: 128, kind: 'data', proto: 'tcp', sport, dport: 22 };
  const go = travelRetry(topo, fromId, syn);
  if (go.type === 'dropped') return { status: go.local === 'general-failure' ? 'general-failure' : 'timeout', diag: go.diag, direction: 'aller' };
  if (go.type === 'icmp') return { status: 'timeout', diag: go.diag, direction: 'aller' };
  const d = go.device;
  if (d.kind === 'ap') return { status: 'refused', diag: { device: d.label, reason: `${d.label} est un point d'accès : il n'a pas d'adresse IP ni de serveur SSH.`, hint: 'Configurez-le en le touchant sur le schéma.' } };
  if (isHost(d) || d.kind === 'firewall') {
    return {
      status: 'refused',
      diag: isHost(d)
        ? { device: d.label, reason: d.kind === 'server' ? `Le simulateur ne gère pas SSH vers un serveur (${d.label}).` : `${d.label} est un ${hostWord(d)} : il n'a pas de serveur SSH.`, hint: 'On se connecte en SSH à un routeur ou à un switch.' }
        : { device: d.label, reason: `L'administration SSH du pare-feu ${d.label} n'est pas gérée par le simulateur.`, hint: 'Configurez le pare-feu depuis sa console (touchez-le sur le schéma).' },
    };
  }
  const name = d.running.hostname;
  const vty = vtyOf(d);
  if (vty.accessClass) {
    const v = evalAcl(d, vty.accessClass, { proto: 'tcp', src: go.pkt.src, dst: go.pkt.dst, sport, dport: 22 });
    if (!v.permit && !v.missing) {
      const acl = d.running.acls![vty.accessClass]!;
      return {
        status: 'refused', device: d,
        diag: {
          device: d.label, iface: 'line vty',
          reason: `${name} refuse la connexion de ${go.pkt.src} : access-class ${vty.accessClass} sur les lignes vty, ${v.entry ? `ligne « ${v.entry.seq} ${entryLine(acl, v.entry)} »` : 'deny any implicite'}.`,
          hint: 'Vérifiez l\'ACL appliquée par access-class (show access-lists) : elle doit autoriser l\'adresse du poste d\'administration.',
        },
      };
    }
  }
  if (!d.running.rsaBits) {
    const missing = d.running.hostname === 'Router' || d.running.hostname === 'Switch' ? 'un hostname, ' : '';
    return {
      status: 'refused', device: d,
      diag: {
        device: d.label,
        reason: `${name} n'accepte pas SSH : il n'a pas de clés RSA, donc le serveur SSH est éteint.`,
        hint: `Il faut ${missing}ip domain-name <domaine>, puis crypto key generate rsa (1024 bits). Vérifiez avec show ip ssh.`,
      },
    };
  }
  if (vty.transport === 'telnet' || vty.transport === 'none') {
    return {
      status: 'refused', device: d,
      diag: { device: d.label, iface: 'line vty', reason: `Les lignes vty de ${name} n'acceptent pas SSH (transport input ${vty.transport}).`, hint: 'line vty 0 4, puis transport input ssh.' },
    };
  }
  const synack: Packet = { src: go.pkt.dst, dst: go.pkt.src, ttl: 255, kind: 'data', proto: 'tcp', sport: 22, dport: go.pkt.sport, ack: true };
  const back = travelRetry(topo, d.id, synack);
  if (back.type !== 'delivered' || back.device.id !== fromId) {
    const diag = back.type === 'delivered'
      ? { device: back.device.label, reason: 'La réponse arrive sur un autre équipement.', hint: 'Adresse IP en double ?' }
      : { ...back.diag, reason: `La demande arrive sur ${name}, mais sa réponse ne revient pas. ${back.diag.reason}` };
    return { status: 'timeout', diag, direction: 'retour' };
  }
  if (d.running.rsaBits < 768) {
    return {
      status: 'closed', device: d,
      diag: { device: d.label, reason: `La clé RSA de ${name} fait ${d.running.rsaBits} bits : trop courte pour SSH version 2 (768 bits minimum).`, hint: 'crypto key generate rsa, puis 1024 (ou plus).' },
    };
  }
  return { status: 'ok', device: d, seenFrom: go.pkt.src };
}

export interface SshLogin {
  ok: boolean;
  privilege: number;
  /** Explication quand l'authentification est impossible quel que soit le mot de passe. */
  why?: string;
}

/** Authentification SSH : le simulateur exige login local (comptes username … secret). */
export function sshAuth(d: IosDevice, user: string, password: string): SshLogin {
  const vty = vtyOf(d);
  if (vty.login !== 'local') {
    return {
      ok: false, privilege: 0,
      why: vty.login === 'line'
        ? 'Les lignes vty utilisent « login » (mot de passe de ligne) : pour SSH, le simulateur exige des comptes locaux. Tapez login local dans line vty 0 4, et créez un compte avec username <nom> secret <mot de passe>.'
        : 'Les lignes vty n\'ont pas d\'authentification (no login) : pour SSH, configurez login local et username <nom> secret <mot de passe>.',
    };
  }
  const users = d.running.users ?? [];
  if (!users.length) return { ok: false, privilege: 0, why: 'login local est configuré, mais aucun compte n\'existe : username <nom> secret <mot de passe>.' };
  const u = users.find((x) => x.name === user);
  if (!u || !checkSecret(password, u.secret)) return { ok: false, privilege: 0 };
  return { ok: true, privilege: u.privilege ?? 1 };
}
