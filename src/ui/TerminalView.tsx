// Terminal tactile : sortie, saisie, et touches rapides (Tab, ?, flèches, Ctrl+Z, Ctrl+C).

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { store } from './store';

interface Props {
  deviceId: string;
  version: number;
  wrap: boolean;
  font: number;
}

export function TerminalView({ deviceId, version, wrap, font }: Props) {
  const [value, setValue] = useState('');
  const histIdx = useRef<number | null>(null);
  const draft = useRef('');
  const outRef = useRef<HTMLDivElement>(null);
  const inRef = useRef<HTMLInputElement>(null);
  const term = store.terminal(deviceId);
  const lines = store.lines(deviceId);

  // Message d'accueil la première fois.
  useEffect(() => {
    if (store.lines(deviceId).length) return;
    const d = store.net.devices[deviceId];
    if (!d) return;
    store.append(deviceId, d.kind === 'laptop'
      ? [{ text: 'Invite de commandes — tapez help pour la liste des commandes.', kind: 'note' }, { text: '', kind: 'out' }]
      : [{ text: `Console de ${d.label}. Touche ? = aide, Tab = compléter.`, kind: 'note' }, { text: 'Press RETURN to get started!', kind: 'out' }, { text: '', kind: 'out' }]);
  }, [deviceId]);

  useLayoutEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [version, lines.length]);

  if (!term) return null;
  const busy = store.busy(deviceId);

  const focus = () => inRef.current?.focus({ preventScroll: true });

  const submit = () => {
    const v = value;
    setValue('');
    histIdx.current = null;
    store.runTerminal(deviceId, (t) => t.submit(v));
  };

  const askHelp = (text: string) => {
    store.runTerminal(deviceId, (t) => {
      const r = t.help(text);
      setValue(r.keep);
      return r.lines;
    });
  };

  const tab = () => setValue(term.complete(value));

  const history = (dir: -1 | 1) => {
    const h = term.history;
    if (!h.length) return;
    if (histIdx.current === null) {
      if (dir === 1) return;
      draft.current = value;
      histIdx.current = h.length - 1;
    } else {
      histIdx.current += dir;
    }
    if (histIdx.current >= h.length) {
      histIdx.current = null;
      setValue(draft.current);
      return;
    }
    histIdx.current = Math.max(0, histIdx.current);
    setValue(h[histIdx.current] ?? '');
  };

  const moveCursor = (dir: -1 | 1) => {
    const el = inRef.current;
    if (!el) return;
    const pos = Math.max(0, Math.min(value.length, (el.selectionStart ?? value.length) + dir));
    el.setSelectionRange(pos, pos);
  };

  const ctrl = (k: 'z' | 'c') => {
    // Ctrl+C pendant un ping : affiche tout de suite la fin du résultat.
    if (k === 'c' && store.skipPlay(deviceId)) return;
    const v = value;
    setValue('');
    histIdx.current = null;
    store.runTerminal(deviceId, (t) => (k === 'z' ? t.ctrlZ(v) : t.ctrlC(v)));
  };

  const onChange = (v: string) => {
    const q = term.secret?.() ? -1 : v.indexOf('?');
    if (q >= 0) {
      // Comme sur IOS : « ? » affiche l'aide immédiatement, sans Entrée.
      askHelp(v.slice(0, q));
      return;
    }
    setValue(v);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'Tab') { e.preventDefault(); tab(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); history(-1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); history(1); }
    else if (e.ctrlKey && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); ctrl('z'); }
    else if (e.ctrlKey && (e.key === 'c' || e.key === 'C') && !window.getSelection()?.toString()) { e.preventDefault(); ctrl('c'); }
  };

  // Les touches rapides ne doivent pas fermer le clavier : on garde le focus.
  const keep = (fn: () => void) => ({
    onPointerDown: (e: React.PointerEvent) => e.preventDefault(),
    onClick: () => { fn(); focus(); },
  });

  return (
    <div className="term" data-busy={busy ? 'oui' : undefined}>
      <div ref={outRef} className={`term-out${wrap ? ' wrap' : ''}`} style={{ '--term-font': `${font}px` } as React.CSSProperties} onClick={() => { if (!window.getSelection()?.toString()) focus(); }}>
        {lines.map((l, i) => (
          <div key={i} className={`l ${l.kind}`}>{l.text}</div>
        ))}
      </div>
      <div className="term-in">
        <span className="prompt">{busy ? '' : term.prompt()}</span>
        <input
          ref={inRef}
          type={term.secret?.() ? 'password' : 'text'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKey}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="send"
          aria-label="Commande"
        />
        <button className="send" {...keep(submit)} aria-label="Entrée"><Icon name="enter" /></button>
      </div>
      <div className="keys">
        <button className="key" {...keep(tab)}>Tab</button>
        <button className="key" {...keep(() => askHelp(value))}>?</button>
        <button className="key" {...keep(() => history(-1))} aria-label="Commande précédente">↑</button>
        <button className="key" {...keep(() => history(1))} aria-label="Commande suivante">↓</button>
        <button className="key" {...keep(() => moveCursor(-1))} aria-label="Curseur à gauche">←</button>
        <button className="key" {...keep(() => moveCursor(1))} aria-label="Curseur à droite">→</button>
        <button className="key" {...keep(() => ctrl('z'))}>^Z</button>
        <button className="key" {...keep(() => ctrl('c'))}>^C</button>
      </div>
    </div>
  );
}
