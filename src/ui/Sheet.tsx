import type { ReactNode } from 'react';
import type { DeviceKind } from '../engine';
import { DeviceGlyph, Icon } from './icons';
import { store } from './store';

export function Sheet({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <div className="backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true">
        <div className="grab" />
        <h2>
          <span>{title}</span>
          <button className="close" onClick={onClose} aria-label="Fermer"><Icon name="close" /></button>
        </h2>
        {children}
      </div>
    </div>
  );
}

export function KindIcon({ kind, size = 34 }: { kind: DeviceKind; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="-32 -32 64 64" aria-hidden="true">
      <DeviceGlyph kind={kind} />
    </svg>
  );
}

export function Confirm({ title, text, ok, danger, onOk, onClose }: {
  title: string; text: ReactNode; ok: string; danger?: boolean; onOk: () => void; onClose: () => void;
}) {
  return (
    <Sheet title={title} onClose={onClose}>
      <div style={{ marginBottom: 16 }}>{text}</div>
      <div className="row">
        <button className="btn" onClick={onClose}>Annuler</button>
        <button className={`btn ${danger ? 'danger' : 'primary'}`} onClick={() => { onOk(); onClose(); }}>{ok}</button>
      </div>
    </Sheet>
  );
}

/** Message temporaire (voir styles : il ne recouvre jamais un bouton). */
export function Toast({ inline }: { inline?: boolean }) {
  if (!store.toast) return null;
  return <div className={`toast${inline ? ' inline' : ''}`} role="status" key={store.toast.id}><span>{store.toast.text}</span></div>;
}
