// Analyseur de commandes façon IOS : arbre de mots-clés, abréviations,
// aide contextuelle (?), complétion (Tab), erreurs invalide / incomplète / ambiguë.

export interface Token {
  text: string;
  start: number;
}

export type Args = Record<string, string>;

export interface Node<C> {
  kind: 'kw' | 'param';
  /** Mot-clé, ou libellé du paramètre affiché par ? (A.B.C.D, WORD, LINE...). */
  word: string;
  help: string;
  /** Nom de l'argument (paramètres). */
  name?: string;
  /** Validation d'un paramètre. */
  match?: (tok: string) => boolean;
  /** Le paramètre avale toute la fin de ligne (LINE). */
  rest?: boolean;
  /** Mot-clé de type d'interface : accepte "g0/0" en un seul mot. */
  splitNum?: boolean;
  /** Commande IOS réelle mais non gérée par le simulateur : message à afficher. */
  unsupported?: string;
  /** Le reste de la ligne est analysé dans un autre arbre (commande "do"). */
  delegate?: () => Node<C>;
  children: Node<C>[];
  run?: (ctx: C, args: Args) => void;
}

export function root<C>(): Node<C> {
  return { kind: 'kw', word: '', help: '', children: [] };
}

export function tokenize(line: string): Token[] {
  const out: Token[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push({ text: m[0], start: m.index });
  return out;
}

export type Step =
  | { kw: string; help: string; splitNum?: boolean }
  | { param: string; label: string; help: string; match: (t: string) => boolean; rest?: boolean };

/** Ajoute une commande à l'arbre ; les préfixes communs sont partagés. */
export function add<C>(
  tree: Node<C>,
  steps: Step[],
  run: ((ctx: C, args: Args) => void) | undefined,
  extra: Partial<Pick<Node<C>, 'unsupported' | 'delegate'>> = {},
): Node<C> {
  let node = tree;
  for (const s of steps) {
    const isKw = 'kw' in s;
    const word = isKw ? s.kw : s.label;
    let child = node.children.find((c) => c.kind === (isKw ? 'kw' : 'param') && c.word === word);
    if (!child) {
      child = isKw
        ? { kind: 'kw', word, help: s.help, splitNum: s.splitNum, children: [] }
        : { kind: 'param', word, help: s.help, name: s.param, match: s.match, rest: s.rest, children: [] };
      node.children.push(child);
    }
    node = child;
  }
  if (run) node.run = run;
  if (extra.unsupported) node.unsupported = extra.unsupported;
  if (extra.delegate) node.delegate = extra.delegate;
  return node;
}

interface Candidate<C> {
  node: Node<C>;
  /** Partie numérique à réinjecter (ex. "g0/0" -> "0/0"). */
  split?: string;
}

function candidates<C>(nodes: Node<C>[], text: string): Candidate<C>[] {
  const low = text.toLowerCase();
  const pick = (pool: Node<C>[]): Candidate<C>[] => {
    const exact = pool.filter((n) => n.kind === 'kw' && n.word.toLowerCase() === low);
    if (exact.length) return exact.map((node) => ({ node }));
    const kws: Candidate<C>[] = pool.filter((n) => n.kind === 'kw' && n.word.toLowerCase().startsWith(low)).map((node) => ({ node }));
    const m = /^([a-z-]+)(\d.*)$/i.exec(text);
    if (m) {
      for (const n of pool) {
        if (n.kind === 'kw' && n.splitNum && n.word.toLowerCase().startsWith(m[1]!.toLowerCase())) kws.push({ node: n, split: m[2] });
      }
    }
    if (kws.length) return kws;
    const p = pool.find((n) => n.kind === 'param' && n.match?.(text));
    return p ? [{ node: p }] : [];
  };
  // Les branches qui ne mènent qu'à des commandes non gérées passent après les autres.
  const supported = pick(nodes.filter(usable));
  return supported.length ? supported : pick(nodes.filter((n) => !usable(n)));
}

export type ParseResult<C> =
  | { ok: true; node: Node<C>; args: Args; words: string[] }
  | { ok: false; error: 'invalid' | 'incomplete' | 'ambiguous'; pos: number; token?: string };

export function parse<C>(tree: Node<C>, line: string): ParseResult<C> {
  return parseTokens(tree, tokenize(line), line);
}

function parseTokens<C>(tree: Node<C>, input: Token[], line: string): ParseResult<C> {
  const tokens = [...input];
  let node = tree;
  const args: Args = {};
  const words: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (node.delegate) {
      const sub = parseTokens(node.delegate(), tokens.slice(i), line);
      if (sub.ok) return { ...sub, words: [...words, ...sub.words] };
      return sub;
    }
    const cands = candidates(node.children, tok.text);
    if (cands.length === 0) return { ok: false, error: 'invalid', pos: tok.start };
    if (cands.length > 1) return { ok: false, error: 'ambiguous', pos: tok.start, token: tok.text };
    const c = cands[0]!;
    node = c.node;
    if (node.kind === 'param') {
      if (node.rest) {
        args[node.name!] = line.slice(tok.start).trim();
        words.push(node.word);
        break;
      }
      args[node.name!] = tok.text;
    }
    words.push(node.word);
    if (c.split) tokens.splice(i + 1, 0, { text: c.split, start: tok.start + tok.text.length - c.split.length });
    if (node.unsupported) return { ok: true, node, args, words };
  }
  if (node.delegate) return { ok: false, error: 'incomplete', pos: line.length };
  if (!node.run && !node.unsupported) return { ok: false, error: 'incomplete', pos: line.length };
  return { ok: true, node, args, words };
}

/** Aide contextuelle : ce que IOS affiche quand on tape "?". */
export function help<C>(tree: Node<C>, line: string): { lines: string[] } | { error: 'invalid' | 'ambiguous'; pos: number; token?: string } {
  const endsWithSpace = line.length === 0 || /\s$/.test(line);
  const tokens = tokenize(line);
  const partial = endsWithSpace ? '' : (tokens.pop()?.text ?? '');
  const reached = walk(tree, tokens);
  if ('error' in reached) return reached;
  const node = reached.node;
  if (!endsWithSpace) {
    const words = visible(node.children)
      .filter((n) => n.kind === 'kw' && n.word.toLowerCase().startsWith(partial.toLowerCase()))
      .map((n) => n.word)
      .sort();
    const params = visible(node.children).filter((n) => n.kind === 'param' && n.match?.(partial));
    if (!words.length && !params.length) return { lines: ['% Unrecognized command'] };
    return { lines: [...(words.length ? [words.join('  ')] : []), ...params.map((p) => fmtHelp(p.word, p.help, p.word.length))] };
  }
  const kids = visible(node.children).sort((a, b) => a.word.localeCompare(b.word));
  const width = Math.max(14, ...kids.map((k) => k.word.length)) + 2;
  const lines = kids.map((k) => fmtHelp(k.word, k.help, width));
  if (node.run) lines.push(fmtHelp('<cr>', '', width));
  if (!lines.length) lines.push('% Unrecognized command');
  return { lines };
}

function fmtHelp(word: string, h: string, width: number): string {
  return `  ${word.padEnd(width)}${h}`.trimEnd();
}

/** Ce que ? et Tab proposent : ni les commandes non gérées, ni les branches qui n'en contiennent que. */
function usable<C>(n: Node<C>): boolean {
  if (n.unsupported) return false;
  return !!n.run || !!n.delegate || n.children.some(usable);
}

function visible<C>(nodes: Node<C>[]): Node<C>[] {
  return nodes.filter(usable);
}

/** Avance dans l'arbre sur des mots complets (pour ? et Tab). */
function walk<C>(tree: Node<C>, input: Token[]): { node: Node<C> } | { error: 'invalid' | 'ambiguous'; pos: number; token?: string } {
  const tokens = [...input];
  let node = tree;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (node.delegate) node = node.delegate();
    if (node.rest) return { node };
    const cands = candidates(node.children, tok.text);
    if (!cands.length) return { error: 'invalid', pos: tok.start };
    if (cands.length > 1) return { error: 'ambiguous', pos: tok.start, token: tok.text };
    node = cands[0]!.node;
    if (node.unsupported) return { error: 'invalid', pos: tok.start };
    const split = cands[0]!.split;
    if (split) tokens.splice(i + 1, 0, { text: split, start: tok.start + tok.text.length - split.length });
  }
  if (node.delegate) node = node.delegate();
  return { node };
}

/** Complétion Tab : complète le dernier mot s'il n'y a qu'une possibilité. */
export function complete<C>(tree: Node<C>, line: string): string {
  if (!line.trim() || /\s$/.test(line)) return line;
  const tokens = tokenize(line);
  const last = tokens.pop()!;
  const reached = walk(tree, tokens);
  if ('error' in reached) return line;
  const low = last.text.toLowerCase();
  const kws = visible(reached.node.children).filter((n) => n.kind === 'kw');
  const m = /^([a-z-]+)(\d.*)$/i.exec(last.text);
  if (m) {
    const t = kws.filter((n) => n.splitNum && n.word.toLowerCase().startsWith(m[1]!.toLowerCase()));
    if (t.length === 1) return line.slice(0, last.start) + t[0]!.word + m[2];
  }
  const matches = kws.filter((n) => n.word.toLowerCase().startsWith(low));
  const exact = matches.find((n) => n.word.toLowerCase() === low);
  const pick = exact ? [exact] : matches;
  if (pick.length !== 1) return line;
  return line.slice(0, last.start) + pick[0]!.word + ' ';
}
