import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { analyze, type DeviceKind, type LinkEnd } from '../engine';
import { labById } from '../labs';
import { DeviceScreen } from './DeviceScreen';
import { LabSheet } from './LabSheet';
import { AboutSheet, AddSheet, LabsSheet, LinkSheet, MenuSheet } from './MenuSheets';
import { PortPicker } from './PortPicker';
import { Icon } from './icons';
import { store } from './store';
import { Topology, type View } from './Topology';

type SheetState = null | 'add' | 'menu' | 'labs' | 'about' | 'lab' | { link: string };
type LinkMode = null | { a?: LinkEnd; picking?: string };

export function App() {
  const version = useSyncExternalStore(store.subscribe, store.getVersion);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const size = useRef({ w: 390, h: 600 });
  const [sheet, setSheet] = useState<SheetState>(null);
  const [linkMode, setLinkMode] = useState<LinkMode>(null);
  const [openDev, setOpenDev] = useState<string | null>(null);
  const wsId = store.ws.id;

  // Nouveau réseau ouvert : on cadre la vue sur les équipements.
  useEffect(() => {
    setView(fit(size.current));
    setOpenDev(null);
    setLinkMode(null);
  }, [wsId]);

  // Disparition automatique des messages.
  const toastId = store.toast?.id;
  useEffect(() => {
    if (!toastId) return;
    const t = setTimeout(() => {
      store.toast = null;
      store.bump(false);
    }, 2600);
    return () => clearTimeout(t);
  }, [toastId]);

  const net = store.net;
  const devices = Object.values(net.devices);
  const topo = analyze(net);
  const blocked = Object.values(net.links).find((l) => topo.links.get(l.id)?.blocked || topo.links.get(l.id)?.loopVlans?.length);
  const lab = store.ws.lab ? labById(store.ws.lab.id) : undefined;

  const addDevice = (kind: DeviceKind) => {
    const { w, h } = size.current;
    // Zone visible (en coordonnées du schéma), sans les bords ni la barre du haut.
    const box = { x0: view.x + 50 / view.k, y0: view.y + 70 / view.k, x1: view.x + (w - 70) / view.k, y1: view.y + (h - 90) / view.k };
    const spot = freeSpot(box);
    const d = store.addDevice(kind, spot.x, spot.y);
    if (!spot.visible) setView({ ...view, x: spot.x - w / (2 * view.k), y: spot.y - h / (2 * view.k) });
    setSheet(null);
    store.showToast(`${d.label} ajouté — touchez-le pour ouvrir son terminal`);
  };

  /** Place libre la plus proche du centre de l'écran, de préférence dans la zone visible. */
  const freeSpot = (box: { x0: number; y0: number; x1: number; y1: number }) => {
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    const free = (x: number, y: number) => devices.every((d) => Math.hypot(d.x - x, d.y - y) > 100);
    const inside = (x: number, y: number) => x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;
    let fallback: { x: number; y: number } | null = null;
    for (let r = 0; r < 20; r++) {
      const n = Math.max(1, r * 8);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const x = cx + Math.cos(a) * r * 45;
        const y = cy + Math.sin(a) * r * 45;
        if (!free(x, y)) continue;
        if (inside(x, y)) return { x, y, visible: true };
        fallback ??= { x, y };
      }
    }
    return { ...(fallback ?? { x: cx, y: cy }), visible: !fallback };
  };

  const onTapDevice = (id: string) => {
    if (linkMode) setLinkMode({ ...linkMode, picking: id });
    else setOpenDev(id);
  };

  const onPickPort = (port: string) => {
    if (!linkMode?.picking) return;
    const end = { device: linkMode.picking, port };
    if (!linkMode.a) {
      setLinkMode({ a: end });
      return;
    }
    const err = store.connect(linkMode.a, end);
    if (err) {
      store.showToast(err);
      setLinkMode({ a: linkMode.a });
      return;
    }
    setLinkMode(null);
    store.showToast('Câble ajouté');
  };

  const zoom = (f: number) => {
    const { w, h } = size.current;
    const k = Math.max(0.4, Math.min(2.5, view.k * f));
    const cx = view.x + w / (2 * view.k);
    const cy = view.y + h / (2 * view.k);
    setView({ k, x: cx - w / (2 * k), y: cy - h / (2 * k) });
  };

  const saveText = store.saveState === 'saved' ? '✓ Enregistré' : store.saveState === 'pending' ? '… Enregistrement' : '⚠ Sauvegarde impossible';
  const aLabel = linkMode?.a ? `${net.devices[linkMode.a.device]?.label} ${linkMode.a.port.replace('GigabitEthernet', 'Gi').replace('FastEthernet', 'Fa')}` : '';

  return (
    <div className="app">
      <header className="topbar">
        <div className="title">
          {lab ? `Lab ${lab.title}` : 'Bac à sable'}
          <small>Atelier Réseau TSSR · étape 5</small>
        </div>
        <span className={`save${store.saveState === 'error' ? ' error' : ''}`}>{saveText}</span>
      </header>

      <main className="canvas-wrap">
        <Topology
          net={net}
          version={version}
          view={view}
          setView={setView}
          selected={linkMode?.a?.device}
          onTapDevice={onTapDevice}
          onTapLink={(id) => !linkMode && setSheet({ link: id })}
          onDrag={(id, x, y) => store.dragDevice(id, x, y)}
          onDragEnd={(id, x, y) => store.endDrag(id, x, y)}
          onSize={(w, h) => { size.current = { w, h }; }}
        />
        {!devices.length && (
          <div className="empty-hint">
            <div>Réseau vide.<br />Touchez <b>Ajouter</b> pour placer un équipement,<br />puis <b>Relier</b> pour brancher un câble.<br /><br />Ou ouvrez un exercice : <b>Menu → Labs</b>.</div>
          </div>
        )}
        {linkMode ? (
          <div className="banner">
            <span>{linkMode.a ? <>Relier <b>{aLabel}</b> à… touchez le 2e équipement</> : 'Relier : touchez le 1er équipement'}</span>
            <button className="btn small" onClick={() => setLinkMode(null)}>Annuler</button>
          </div>
        ) : blocked ? (
          <div className="banner warn" onClick={() => setSheet({ link: blocked.id })}>
            <Icon name="warn" color="var(--amber)" /><span>Boucle entre switchs : un lien est bloqué (STP simplifié). Touchez pour voir.</span>
          </div>
        ) : null}
        {lab && (
          <div className="labcard">
            <div className="t"><b>{lab.title}</b>Consigne, indices, vérification</div>
            <button className="btn small primary" onClick={() => setSheet('lab')}>Ouvrir</button>
          </div>
        )}
        <div className="zoom">
          <button onClick={() => zoom(1.25)} aria-label="Zoomer"><Icon name="plus" /></button>
          <button onClick={() => zoom(0.8)} aria-label="Dézoomer"><Icon name="minus" /></button>
          <button onClick={() => setView(fit(size.current))} aria-label="Recadrer"><Icon name="fit" /></button>
        </div>
      </main>

      <nav className="toolbar">
        <button className="tool" onClick={() => { setLinkMode(null); setSheet('add'); }}><Icon name="plus" size={26} />Ajouter</button>
        <button className={`tool${linkMode ? ' on' : ''}`} disabled={devices.length < 2} onClick={() => setLinkMode(linkMode ? null : {})}><Icon name="link" size={26} />Relier</button>
        <button className="tool" disabled={!store.canUndo} onClick={() => store.undo()}><Icon name="undo" size={26} />Annuler</button>
        <button className="tool" onClick={() => setSheet('menu')}><Icon name="menu" size={26} />Menu</button>
      </nav>

      {sheet === 'add' && <AddSheet onAdd={addDevice} onClose={() => setSheet(null)} />}
      {sheet === 'menu' && <MenuSheet onClose={() => setSheet(null)} onLabs={() => setSheet('labs')} onAbout={() => setSheet('about')} />}
      {sheet === 'labs' && <LabsSheet onClose={() => setSheet(null)} onOpened={() => setSheet(store.ws.lab ? 'lab' : null)} />}
      {sheet === 'about' && <AboutSheet onClose={() => setSheet(null)} />}
      {sheet === 'lab' && <LabSheet onClose={() => setSheet(null)} />}
      {sheet && typeof sheet === 'object' && <LinkSheet id={sheet.link} onClose={() => setSheet(null)} />}
      {linkMode?.picking && (
        <PortPicker deviceId={linkMode.picking} step={linkMode.a ? 2 : 1} onPick={onPickPort} onClose={() => setLinkMode({ a: linkMode.a })} />
      )}
      {openDev && <DeviceScreen id={openDev} version={version} onClose={() => setOpenDev(null)} />}
      {store.toast && <div className="toast" key={store.toast.id}>{store.toast.text}</div>}
    </div>
  );
}

/** Cadre la vue sur l'ensemble des équipements. */
function fit(size: { w: number; h: number }): View {
  const ds = Object.values(store.net.devices);
  if (!ds.length) return { x: 0, y: 0, k: 1 };
  const xs = ds.map((d) => d.x);
  const ys = ds.map((d) => d.y);
  const minX = Math.min(...xs) - 60;
  const maxX = Math.max(...xs) + 60;
  const minY = Math.min(...ys) - 60;
  const maxY = Math.max(...ys) + 80;
  const k = Math.max(0.4, Math.min(1.2, size.w / (maxX - minX), (size.h - 90) / (maxY - minY)));
  return { k, x: (minX + maxX) / 2 - size.w / (2 * k), y: (minY + maxY) / 2 - (size.h - 70) / (2 * k) };
}
