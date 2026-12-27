// Types communs aux terminaux (IOS et laptop).

export type LineKind = 'out' | 'echo' | 'err' | 'note' | 'log';

export interface OutLine {
  text: string;
  /** out : sortie normale ; echo : commande tapée ; err : erreur ;
   *  note : explication du simulateur (en français) ; log : message console. */
  kind: LineKind;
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
