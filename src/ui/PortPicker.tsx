// Choix du port lors d'une liaison.

import { linksOf, shortIf } from '../engine';
import { Sheet } from './Sheet';
import { store } from './store';

export function PortPicker({ deviceId, step, onPick, onClose }: {
  deviceId: string; step: 1 | 2; onPick: (port: string) => void; onClose: () => void;
}) {
  const d = store.net.devices[deviceId];
  if (!d) return null;
  const used = new Map<string, string>();
  for (const l of linksOf(store.net, deviceId)) {
    const mine = l.a.device === deviceId ? l.a : l.b;
    const other = l.a.device === deviceId ? l.b : l.a;
    used.set(mine.port, `→ ${store.net.devices[other.device]?.label ?? '?'}`);
  }
  return (
    <Sheet title={`Port de ${d.label} (extrémité ${step}/2)`} onClose={onClose}>
      <div className="ports">
        {d.ports.map((p) => {
          const u = used.get(p.name);
          return (
            <button key={p.name} className={`port${u ? '' : ' free'}`} disabled={!!u} onClick={() => onPick(p.name)}>
              {shortIf(p.name)}
              <small>{u ?? 'libre'}</small>
            </button>
          );
        })}
      </div>
    </Sheet>
  );
}
