// Mise en forme des explications du simulateur (en français, distinctes de la sortie IOS).

import { mainDiagnostic, shortIf, type Diagnostic, type EchoResult } from '../engine';
import { note, type OutLine } from './types';

export function diagLines(results: EchoResult[]): OutLine[] {
  const lines: OutLine[] = [];
  const arpLoss = results.some((r) => r.arpPending);
  const failures = results.filter((r) => r.status !== 'ok' && !r.arpPending);
  if (arpLoss && !failures.length) {
    lines.push(note('Info : Paquet perdu pendant la résolution ARP d\'un routeur : c\'est normal, relancez le ping.'));
    return lines;
  }
  const main = mainDiagnostic(failures.length ? failures : results);
  if (!main?.diag) return lines;
  return diagBlock(main.diag, main.direction);
}

/** Bloc « ⚠ Blocage — Raison — Indice » pour un diagnostic. */
export function diagBlock(d: Diagnostic, direction?: 'aller' | 'retour', title?: string): OutLine[] {
  const where = `${d.device}${d.iface ? ` (${shortIf(d.iface)})` : ''}`;
  return [
    note(title ? `⚠ ${title} — ${where}` : `⚠ Blocage ${direction === 'retour' ? 'au retour' : 'à l\'aller'} — ${where}`),
    note(`Raison : ${d.reason}`),
    note(`Indice : ${d.hint}`),
  ];
}
