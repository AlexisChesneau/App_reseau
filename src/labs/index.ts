import { lanLab, troubleshootLab } from './lan';
import { interVlanLab, troubleshootVlanLab, vlanLab } from './vlan';
import { agencesLab, ospfLab, troubleshootRoutingLab } from './routing';
import { aclLab, dhcpLab, natLab } from './services';
import { firewallLab } from './firewall';
import type { Lab } from './types';

export * from './types';
export * from './checks';

/** Labs disponibles, dans l'ordre du parcours. */
export const LABS: Lab[] = [
  lanLab, troubleshootLab, vlanLab, interVlanLab, troubleshootVlanLab, agencesLab, ospfLab, troubleshootRoutingLab,
  dhcpLab, aclLab, natLab, firewallLab,
];

/** Titre de chaque étape du parcours. */
export const STEP_TITLES: Record<number, string> = {
  1: 'Bases',
  2: 'VLAN',
  3: 'Routage',
  4: 'Services',
  5: 'Pare-feu à états',
};

/** Labs prévus, affichés comme « à venir ». */
export const UPCOMING_LABS: { title: string; step: number }[] = [];

export function labById(id: string): Lab | undefined {
  return LABS.find((l) => l.id === id);
}
