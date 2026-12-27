import type { Network } from '../engine';

export interface CheckResult {
  ok: boolean;
  /** Explication (surtout utile en cas d'échec). */
  detail?: string;
}

export interface LabCheck {
  label: string;
  run: (net: Network) => CheckResult;
}

export interface AddressRow {
  device: string;
  iface: string;
  ip: string;
  mask: string;
  gateway?: string;
  /** VLAN du poste ou de l'interface (étape 2). */
  vlan?: string;
}

/** État propre à une partie (ex. pannes tirées au sort en dépannage). */
export interface LabState {
  faults?: string[];
}

export interface Lab {
  id: string;
  title: string;
  /** Étape du parcours à laquelle le lab appartient. */
  step: number;
  summary: string;
  consigne: string[];
  adressage: AddressRow[];
  indices: string[];
  /** Crée le réseau de départ. */
  setup: (rng?: () => number) => { net: Network; state: LabState };
  checks: (state: LabState) => LabCheck[];
  /** Correction : explications et commandes, par équipement. */
  correction: (state: LabState) => { title: string; lines: string[] }[];
}
