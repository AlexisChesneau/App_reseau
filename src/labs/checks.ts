// Vérifications fonctionnelles : on teste ce qui marche, pas une solution unique.
// Chaque test tourne sur une copie du réseau, pour ne pas toucher à celui de l'élève.

import {
  BROADCAST, analyze, echo, findByLabel, isSaved, linksOf, portOp, sendFrame, shortIf, type Device, type Network, hasConfig, hostNic, isHost } from '../engine';
import type { CheckResult, LabCheck } from './types';

export const cloneNet = (net: Network): Network => JSON.parse(JSON.stringify(net)) as Network;

/** Équipement par identifiant du lab, ou à défaut par son nom affiché. */
export function dev(net: Network, idOrLabel: string): Device | undefined {
  return net.devices[idOrLabel] ?? findByLabel(net, idOrLabel);
}

const missing = (name: string): CheckResult => ({ ok: false, detail: `${name} est introuvable sur le schéma.` });

export function pingCheck(label: string, from: string, to: string): LabCheck {
  return {
    label,
    run: (net) => {
      const sim = cloneNet(net);
      const src = dev(sim, from);
      if (!src) return missing(from);
      // Plusieurs essais : le premier peut être perdu pendant la résolution ARP.
      let last = echo(sim, src.id, to);
      for (let i = 0; i < 3 && last.status !== 'ok'; i++) last = echo(sim, src.id, to);
      if (last.status === 'ok') return { ok: true };
      const d = last.diag;
      return { ok: false, detail: d ? `${d.device}${d.iface ? ' ' + shortIf(d.iface) : ''} : ${d.reason} Indice : ${d.hint}` : 'Pas de réponse.' };
    },
  };
}

export function hostnameCheck(id: string, expected: string): LabCheck {
  return {
    label: `Le hostname de ${id} est « ${expected} »`,
    run: (net) => {
      const d = dev(net, id);
      if (!d) return missing(id);
      if (!hasConfig(d)) return { ok: false, detail: `${id} n'est pas un équipement IOS.` };
      return d.running.hostname === expected ? { ok: true } : { ok: false, detail: `Hostname actuel : « ${d.running.hostname} ». Commande : hostname ${expected}` };
    },
  };
}

export function linkedCheck(a: string, b: string): LabCheck {
  return {
    label: `${a} est relié à ${b}`,
    run: (net) => {
      const da = dev(net, a);
      const db = dev(net, b);
      if (!da) return missing(a);
      if (!db) return missing(b);
      const ok = linksOf(net, da.id).some((l) => l.a.device === db.id || l.b.device === db.id);
      return ok ? { ok: true } : { ok: false, detail: `Ajoutez un câble entre ${a} et ${b} (bouton « Relier »).` };
    },
  };
}

export function savedCheck(ids: string[]): LabCheck {
  return {
    label: `Configuration enregistrée sur ${ids.join(' et ')}`,
    run: (net) => {
      for (const id of ids) {
        const d = dev(net, id);
        if (!d) return missing(id);
        if (!hasConfig(d)) continue;
        if (!isSaved(d)) return { ok: false, detail: `${id} : la running-config diffère de la startup-config. Commande : copy running-config startup-config` };
      }
      return { ok: true };
    },
  };
}

/**
 * Séparation des VLAN : un broadcast de chaque poste n'atteint que les postes de son groupe.
 * groups = [['PC1', 'PC3'], ['PC2', 'PC4']]
 */
export function isolationCheck(label: string, groups: string[][]): LabCheck {
  return {
    label,
    run: (net) => {
      const topo = analyze(net);
      for (const g of groups) {
        for (const from of g) {
          const d = dev(net, from);
          if (!d) return missing(from);
          const port = isHost(d) ? hostNic(d) : d.ports[0];
          if (!port) continue;
          const reached = new Set(sendFrame(topo, { device: d.id, iface: port.name }, { srcMac: port.mac, dstMac: BROADCAST }).map((r) => r.device));
          for (const other of groups.flat()) {
            if (g.includes(other)) continue;
            const od = dev(net, other);
            if (od && reached.has(od.id)) {
              return { ok: false, detail: `Un broadcast de ${from} atteint ${other} : ils sont dans le même VLAN (même domaine de diffusion). Vérifiez switchport access vlan et show vlan brief.` };
            }
          }
        }
      }
      return { ok: true };
    },
  };
}

/** Un câble entre deux switchs fonctionne en trunk des deux côtés et transporte ces VLAN (avec ce VLAN natif). */
export function trunkCheck(a: string, b: string, vlans: number[], native?: number): LabCheck {
  return {
    label: `Le lien ${a} ↔ ${b} est un trunk 802.1Q qui transporte les VLAN ${vlans.join(' et ')}${native ? `, VLAN natif ${native}` : ''}`,
    run: (net) => {
      const da = dev(net, a);
      const db = dev(net, b);
      if (!da) return missing(a);
      if (!db) return missing(b);
      if (da.kind !== 'switch' || db.kind !== 'switch') return { ok: false, detail: `${a} et ${b} doivent être des switchs.` };
      const topo = analyze(net);
      const between = linksOf(net, da.id).filter((l) => l.a.device === db.id || l.b.device === db.id);
      if (!between.length) return { ok: false, detail: `Aucun câble entre ${a} et ${b}.` };
      let detail = '';
      for (const l of between) {
        const pa = l.a.device === da.id ? l.a.port : l.b.port;
        const pb = l.a.device === da.id ? l.b.port : l.a.port;
        const oa = portOp(topo, da, pa);
        const ob = portOp(topo, db, pb);
        const st = topo.links.get(l.id);
        const where = `${a} ${shortIf(pa)} ↔ ${b} ${shortIf(pb)}`;
        if (oa.mode !== 'trunk' || ob.mode !== 'trunk') {
          detail = `${where} : les deux côtés doivent être en trunk (switchport mode trunk). Vérifiez avec show interfaces trunk.`;
          continue;
        }
        if (native && (oa.native !== native || ob.native !== native)) {
          detail = `${where} : VLAN natif ${oa.native} côté ${a}, ${ob.native} côté ${b} ; attendu ${native} des deux côtés (switchport trunk native vlan ${native}).`;
          continue;
        }
        const miss = vlans.filter((v) => !st?.vlans?.includes(v));
        if (miss.length) {
          detail = `${where} : le VLAN ${miss.join(', ')} ne passe pas (VLAN à créer des deux côtés, ou à autoriser sur le trunk).`;
          continue;
        }
        return { ok: true };
      }
      return { ok: false, detail };
    },
  };
}

export function customCheck(label: string, run: (net: Network) => CheckResult): LabCheck {
  return { label, run };
}

export function runChecks(checks: LabCheck[], net: Network): { label: string; result: CheckResult }[] {
  return checks.map((c) => ({ label: c.label, result: c.run(net) }));
}
