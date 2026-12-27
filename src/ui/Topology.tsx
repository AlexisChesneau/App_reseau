// Schéma du réseau en SVG : déplacer (glisser), toucher (ouvrir), déplacer la vue, zoomer.

import { useEffect, useRef, useState } from 'react';
import { analyze, shortIf, wifiLinksOf, type Network } from '../engine';
import { DeviceGlyph } from './icons';

export interface View {
  x: number;
  y: number;
  k: number;
}

interface Props {
  net: Network;
  version: number;
  view: View;
  setView: (v: View) => void;
  selected?: string;
  onTapDevice: (id: string) => void;
  onTapLink: (id: string) => void;
  onDrag: (id: string, x: number, y: number) => void;
  onDragEnd: (id: string, fromX: number, fromY: number) => void;
  onSize: (w: number, h: number) => void;
}

type Gesture =
  | { type: 'device'; id: string; startX: number; startY: number; devX: number; devY: number; moved: boolean }
  | { type: 'pan'; startX: number; startY: number; view: View; moved: boolean; link?: string }
  | { type: 'pinch'; dist: number; mid: { x: number; y: number }; view: View };

const TAP_SLOP = 8;

/**
 * Après un toucher, le navigateur envoie un « clic » au même endroit. Si un panneau vient
 * de s'ouvrir sous le doigt, ce clic fantôme appuierait sur un de ses boutons : on l'avale.
 */
function swallowNextClick() {
  const handler = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
    cleanup();
  };
  const cleanup = () => {
    window.removeEventListener('click', handler, true);
    clearTimeout(timer);
  };
  window.addEventListener('click', handler, true);
  const timer = setTimeout(cleanup, 600);
}

export function Topology(p: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 390, h: 600 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture | null>(null);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize({ w: r.width, h: r.height });
      p.onSize(r.width, r.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { view } = p;
  const toWorld = (cx: number, cy: number) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: view.x + (cx - r.left) / view.k, y: view.y + (cy - r.top) / view.k };
  };

  const startPinch = () => {
    const pts = [...pointers.current.values()];
    if (pts.length < 2) return;
    const [a, b] = pts as [{ x: number; y: number }, { x: number; y: number }];
    gesture.current = { type: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, view };
  };

  const onDown = (e: React.PointerEvent, deviceId?: string) => {
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      startPinch();
      return;
    }
    if (deviceId) {
      const d = p.net.devices[deviceId];
      if (!d) return;
      gesture.current = { type: 'device', id: deviceId, startX: e.clientX, startY: e.clientY, devX: d.x, devY: d.y, moved: false };
    } else {
      const link = (e.target as Element).getAttribute('data-link') ?? undefined;
      gesture.current = { type: 'pan', startX: e.clientX, startY: e.clientY, view, moved: false, link };
    }
  };

  const onMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    if (g.type === 'pinch') {
      const pts = [...pointers.current.values()];
      if (pts.length < 2) return;
      const [a, b] = pts as [{ x: number; y: number }, { x: number; y: number }];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const k = clamp(g.view.k * (dist / g.dist), 0.4, 2.5);
      const r = svgRef.current!.getBoundingClientRect();
      const wx = g.view.x + (g.mid.x - r.left) / g.view.k;
      const wy = g.view.y + (g.mid.y - r.top) / g.view.k;
      p.setView({ k, x: wx - (g.mid.x - r.left) / k, y: wy - (g.mid.y - r.top) / k });
      return;
    }
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (!g.moved && Math.hypot(dx, dy) < TAP_SLOP) return;
    g.moved = true;
    if (g.type === 'device') p.onDrag(g.id, g.devX + dx / view.k, g.devY + dy / view.k);
    else p.setView({ ...g.view, x: g.view.x - dx / g.view.k, y: g.view.y - dy / g.view.k });
  };

  const onUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (pointers.current.size > 0) {
      if (g?.type === 'pinch') gesture.current = null;
      return;
    }
    gesture.current = null;
    if (!g || g.type === 'pinch') return;
    if (g.type === 'device') {
      if (g.moved) p.onDragEnd(g.id, g.devX, g.devY);
      else {
        swallowNextClick();
        p.onTapDevice(g.id);
      }
    } else if (!g.moved && g.link) {
      swallowNextClick();
      p.onTapLink(g.link);
    }
  };

  const onCancel = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    gesture.current = null;
  };

  const onWheel = (e: React.WheelEvent) => {
    const k = clamp(view.k * (e.deltaY < 0 ? 1.1 : 0.9), 0.4, 2.5);
    const w = toWorld(e.clientX, e.clientY);
    const r = svgRef.current!.getBoundingClientRect();
    p.setView({ k, x: w.x - (e.clientX - r.left) / k, y: w.y - (e.clientY - r.top) / k });
  };

  const topo = analyze(p.net);
  const devices = Object.values(p.net.devices);
  const links = Object.values(p.net.links);
  // Câbles parallèles entre les deux mêmes équipements : on les écarte pour les voir tous.
  const pairIndex = new Map<string, number>();
  const pairCount = new Map<string, number>();
  for (const l of links) {
    const k = [l.a.device, l.b.device].sort().join('|');
    pairIndex.set(l.id, pairCount.get(k) ?? 0);
    pairCount.set(k, (pairCount.get(k) ?? 0) + 1);
  }

  return (
    <svg
      ref={svgRef}
      className="canvas"
      viewBox={`${view.x} ${view.y} ${size.w / view.k} ${size.h / view.k}`}
      onPointerDown={(e) => onDown(e)}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onCancel}
      onWheel={onWheel}
      data-version={p.version}
    >
      {links.map((l) => {
        const da = p.net.devices[l.a.device];
        const db = p.net.devices[l.b.device];
        if (!da || !db) return null;
        const n = pairCount.get([l.a.device, l.b.device].sort().join('|')) ?? 1;
        const shift = ((pairIndex.get(l.id) ?? 0) - (n - 1) / 2) * 16;
        // Décalage perpendiculaire, toujours dans le même sens quel que soit l'ordre a/b.
        const [p1, p2] = l.a.device < l.b.device ? [da, db] : [db, da];
        const L = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        const sx = (-(p2.y - p1.y) / L) * shift;
        const sy = ((p2.x - p1.x) / L) * shift;
        const a = { x: da.x + sx, y: da.y + sy };
        const b = { x: db.x + sx, y: db.y + sy };
        const st = topo.links.get(l.id);
        const ok = !!st?.up && !st.blocked;
        const color = ok ? 'var(--green)' : 'var(--red)';
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / len;
        const uy = (b.y - a.y) / len;
        // Noms de ports : près de chaque équipement, de part et d'autre du câble pour ne pas se chevaucher.
        const off = Math.max(Math.min(50, len * 0.4), Math.min(len / 2 - 4, 36));
        // Câble qui part vers le bas : le nom de port irait sur le nom de l'équipement (écrit sous l'icône) ; on le pousse plus loin.
        const down = (dy: number) => (dy > 0.55 ? Math.max(off, Math.min(64, len / 2 - 4)) : off);
        const offA = down(uy);
        const offB = down(-uy);
        const nx = -uy * 11;
        const ny = ux * 11;
        return (
          <g key={l.id}>
            <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={color} strokeWidth={3.5} strokeDasharray={st?.blocked ? '8 6' : undefined} />
            <text className="port-label" x={a.x + ux * offA + nx} y={a.y + uy * offA + ny + 3.5} textAnchor="middle">{shortIf(l.a.port)}</text>
            <text className="port-label" x={b.x - ux * offB - nx} y={b.y - uy * offB - ny + 3.5} textAnchor="middle">{shortIf(l.b.port)}</text>
            <line data-link={l.id} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="transparent" strokeWidth={26} />
            {ok && st?.warning && (
              // Lien actif mais incohérent (VLAN natif, accès face à un trunk...) : pastille à toucher.
              <g className="link-warn" transform={`translate(${(a.x + b.x) / 2} ${(a.y + b.y) / 2})`}>
                <circle data-link={l.id} r={10} />
                <text data-link={l.id} y={4.5} textAnchor="middle">!</text>
              </g>
            )}
          </g>
        );
      })}
      {wifiLinksOf(topo).map((l) => {
        // Connexion Wi-Fi : trait pointillé entre le laptop et son point d'accès (pas un câble).
        const da = p.net.devices[l.a.device];
        const db = p.net.devices[l.b.device];
        if (!da || !db) return null;
        return <line key={l.id} data-wifi={l.a.device} className="wifi-link" x1={da.x} y1={da.y} x2={db.x} y2={db.y} />;
      })}
      {devices.map((d) => (
        <g
          key={d.id}
          className={`dev${p.selected === d.id ? ' selected' : ''}`}
          transform={`translate(${d.x} ${d.y})`}
          onPointerDown={(e) => onDown(e, d.id)}
          data-device={d.id}
        >
          <rect className="halo" x={-38} y={-36} width={76} height={86} rx={14} fill="transparent" stroke="transparent" />
          <DeviceGlyph kind={d.kind} />
          <text className="dev-label" y={44} textAnchor="middle">{d.label}</text>
        </g>
      ))}
    </svg>
  );
}

function clamp(v: number, a: number, b: number) {
  return Math.max(a, Math.min(b, v));
}
