// Types communs aux terminaux (IOS et laptop).

export type LineKind = 'out' | 'echo' | 'err' | 'note' | 'log';

export interface OutLine {
  text: string;
  /** out : sortie normale ; echo : commande tapée ; err : erreur ;
   *  note : explication du simulateur (en français) ; log : message console. */
  kind: LineKind;
  /** Affichage progressif (ping, traceroute) : attente en ms avant que la ligne apparaisse. */
  wait?: number;
  /** Puis la fin du texte apparaît par morceaux : [nombre de caractères, attente en ms].
   *  Le début de la ligne (ce qui n'est pas couvert par steps) s'affiche tout de suite. */
  steps?: Array<[number, number]>;
}

export interface Terminal {
  prompt(): string;
  /** Exécute une ligne (Entrée). */
  submit(line: string): OutLine[];
  /** Aide "?" : renvoie l'aide et le texte à laisser dans la saisie. */
  help(line: string): { lines: OutLine[]; keep: string };
  /** Complétion Tab. */
  complete(line: string): string;
  ctrlZ(line: string): OutLine[];
  ctrlC(line: string): OutLine[];
  /** Historique des commandes (plus récente en dernier). */
  history: string[];
  /** Saisie en cours masquée (mot de passe). */
  secret?(): boolean;
}

export const out = (text: string): OutLine => ({ text, kind: 'out' });
export const err = (text: string): OutLine => ({ text, kind: 'err' });
export const note = (text: string): OutLine => ({ text, kind: 'note' });

/** Durées « comme en vrai » utilisées pour l'affichage progressif (en ms). */
export const TIMING = {
  /** Windows : une requête par seconde, délai d'attente de 4 s. */
  winInterval: 1000,
  winTimeout: 4000,
  /** Windows : échec de la résolution ARP de l'hôte (« Impossible de joindre l'hôte »). */
  winArpFail: 2000,
  /** IOS / pare-feu : « ! » rapide, « . » = délai d'attente de 2 s, « U » limité en débit. */
  iosOk: 150,
  iosTimeout: 2000,
  iosUnreach: 300,
  /** traceroute IOS : 3 s par sonde sans réponse. */
  iosTraceTimeout: 3000,
};

/** Ligne « !!!!! » d'un ping IOS / pare-feu : chaque caractère apparaît à son rythme. */
export function marksLine(marks: string): OutLine {
  const wait = (m: string) => (m === '!' ? TIMING.iosOk : m === '.' ? TIMING.iosTimeout : TIMING.iosUnreach);
  return { text: marks, kind: 'out', steps: [...marks].map((m): [number, number] => [1, wait(m)]) };
}
