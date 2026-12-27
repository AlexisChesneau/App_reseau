// État de l'application : réseau courant, annulation, terminaux, sauvegarde automatique.

import {
  addLink, createDevice, emptyNetwork, exportNetwork, importNetwork, reloadDevice, removeDevice,
  removeLink, renewLaptop, settle, snapshotStatus, statusLogs,
  type ConsoleLog, type DhcpResult, type HttpResult, type ServerServices, type Device, type DeviceKind, type LaptopIpConfig, type Link, type LinkEnd, type Network, isHost,
  hasConfig, releaseBindings, wifiStatus, type ApWifi,
} from '../engine';
import { labById, type LabState } from '../labs';
import { idbGet, idbSet } from '../storage/idb';
import { FirewallTerminal, IosTerminal, LaptopTerminal, note, type OutLine, type Terminal } from '../terminal';

export interface LabProgress {
  id: string;
  state: LabState;
  /** Nombre d'indices dévoilés. */
  hints: number;
}

export interface Workspace {
  id: string;
  net: Network;
  lab?: LabProgress;
}

interface UndoOp {
  label: string;
  undo: () => void;
}

const SANDBOX = 'sandbox';

export interface BrowserState {
  url: string;
  result?: HttpResult;
  timer?: ReturnType<typeof setTimeout>;
}

/** Ce que l'utilisateur avait commencé dans un terminal (non sauvegardé dans le navigateur). */
export interface TermDraft {
  /** Commande en cours de frappe. */
  value: string;
  /** Position dans l'historique (↑ ↓), et texte tapé avant d'y entrer. */
  histIdx: number | null;
  typed: string;
  /** Position de défilement de la sortie ; null = tout en bas. */
  scrollTop: number | null;
}
const MAX_LINES = 600;

export class Store {
  ws: Workspace = { id: SANDBOX, net: emptyNetwork() };
  version = 0;
  saveState: 'saved' | 'pending' | 'error' = 'saved';
  toast: { text: string; id: number } | null = null;

  private undoStack: UndoOp[] = [];
  private terms = new Map<string, Terminal>();
  private scroll = new Map<string, OutLine[]>();
  /** Saisie en cours de chaque terminal : gardée quand on change d'onglet ou qu'on revient au schéma. */
  private drafts = new Map<string, TermDraft>();
  private browsers = new Map<string, BrowserState>();
  /** Affichages progressifs en cours (ping, traceroute), par terminal. */
  private plays = new Map<string, { events: Array<{ delay: number; apply: () => void }>; timer?: ReturnType<typeof setTimeout> }>();
  private listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getVersion = () => this.version;

  /** Signale un changement à l'interface (et planifie la sauvegarde si demandé). */
  bump(save = true) {
    this.version++;
    if (save) this.scheduleSave();
    for (const l of this.listeners) l();
  }

  get net(): Network {
    return this.ws.net;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get undoLabel(): string | undefined {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }

  showToast(text: string) {
    this.toast = { text, id: Date.now() };
    this.bump(false);
  }

  // --- Chargement / sauvegarde ------------------------------------------------
  async init() {
    try {
      const current = (await idbGet<string>('current')) ?? SANDBOX;
      await this.open(current);
    } catch {
      this.saveState = 'error';
      this.bump(false);
    }
  }

  private async load(id: string): Promise<Workspace | undefined> {
    const raw = await idbGet<{ net: string; lab?: LabProgress }>(`ws:${id}`);
    if (!raw) return undefined;
    const net = importNetwork(raw.net);
    if (typeof net === 'string') return undefined;
    return { id, net, lab: raw.lab };
  }

  private scheduleSave() {
    this.saveState = 'pending';
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flush(), 400);
  }

  async flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      await idbSet(`ws:${this.ws.id}`, { net: exportNetwork(this.ws.net), lab: this.ws.lab });
      await idbSet('current', this.ws.id);
      this.saveState = 'saved';
    } catch {
      this.saveState = 'error';
    }
    this.bump(false);
  }

  private reset(ws: Workspace) {
    this.ws = ws;
    this.undoStack = [];
    this.terms.clear();
    this.scroll.clear();
    this.drafts.clear();
    this.browsers.clear();
    this.stopPlays();
    settle(ws.net);
  }

  /** Ouvre le bac à sable ou un lab (reprend la partie en cours s'il y en a une). */
  async open(id: string) {
    if (this.saveTimer) await this.flush();
    const saved = await this.load(id).catch(() => undefined);
    if (saved) this.reset(saved);
    else if (id.startsWith('lab:')) {
      this.startLab(id.slice(4));
      return;
    } else this.reset({ id, net: emptyNetwork() });
    await idbSet('current', id).catch(() => undefined);
    this.bump(false);
  }

  /** (Re)commence un lab depuis son état initial. */
  startLab(labId: string) {
    const lab = labById(labId);
    if (!lab) return;
    const { net, state } = lab.setup();
    this.reset({ id: `lab:${labId}`, net, lab: { id: labId, state, hints: 0 } });
    this.bump();
  }

  clearSandbox() {
    this.reset({ id: SANDBOX, net: emptyNetwork() });
    this.bump();
  }

  exportJson(): string {
    return exportNetwork(this.net);
  }

  /** Importe un fichier dans le bac à sable. Renvoie un message d'erreur ou null. */
  async importJson(text: string): Promise<string | null> {
    const net = importNetwork(text);
    if (typeof net === 'string') return net;
    if (this.saveTimer) await this.flush();
    this.reset({ id: SANDBOX, net });
    this.bump();
    return null;
  }

  revealHint() {
    if (!this.ws.lab) return;
    this.ws.lab.hints++;
    this.bump();
  }

  // --- Modifications avec messages console et annulation ----------------------
  /** Applique un changement, puis remet les tables en ordre et diffuse les messages %LINK. */
  private mutate(fn: () => void, undo?: UndoOp) {
    const before = snapshotStatus(this.net);
    fn();
    settle(this.net);
    for (const l of statusLogs(this.net, before)) this.append(l.device, l.lines.map((text) => ({ text, kind: 'log' as const })));
    if (undo) {
      this.undoStack.push(undo);
      if (this.undoStack.length > 100) this.undoStack.shift();
    }
    this.bump();
  }

  undo() {
    const op = this.undoStack.pop();
    if (!op) return;
    this.mutate(op.undo);
    this.showToast(`Annulé : ${op.label}`);
  }

  addDevice(kind: DeviceKind, x: number, y: number): Device {
    let dev!: Device;
    this.mutate(() => {
      dev = createDevice(this.net, kind, Math.round(x), Math.round(y));
    }, { label: 'ajout', undo: () => this.dropDevice(dev.id) });
    return dev;
  }

  private dropDevice(id: string) {
    removeDevice(this.net, id);
    this.terms.delete(id);
    this.scroll.delete(id);
    this.drafts.delete(id);
    this.browsers.delete(id);
    this.stopPlays(id);
  }

  /** Déplacement en direct (sans sauvegarde à chaque image). */
  dragDevice(id: string, x: number, y: number) {
    const d = this.net.devices[id];
    if (!d) return;
    d.x = Math.round(x);
    d.y = Math.round(y);
    this.bump(false);
  }

  endDrag(id: string, fromX: number, fromY: number) {
    const d = this.net.devices[id];
    if (!d) return;
    this.mutate(() => {}, {
      label: 'déplacement',
      undo: () => {
        d.x = fromX;
        d.y = fromY;
      },
    });
  }

  renameDevice(id: string, label: string): string | null {
    const d = this.net.devices[id];
    const name = label.trim();
    if (!d) return 'Équipement introuvable.';
    if (!name) return 'Le nom ne peut pas être vide.';
    if (name.length > 20) return '20 caractères maximum.';
    if (Object.values(this.net.devices).some((o) => o.id !== id && o.label.toLowerCase() === name.toLowerCase())) return 'Ce nom est déjà pris.';
    const old = d.label;
    this.mutate(() => { d.label = name; }, { label: 'renommage', undo: () => { d.label = old; } });
    return null;
  }

  deleteDevice(id: string) {
    let removed: { device: Device; links: Link[] } | undefined;
    this.mutate(() => {
      removed = removeDevice(this.net, id);
      this.terms.delete(id);
      this.scroll.delete(id);
      this.drafts.delete(id);
    this.browsers.delete(id);
      this.stopPlays(id);
    }, {
      label: 'suppression',
      undo: () => {
        if (!removed) return;
        this.net.devices[removed.device.id] = removed.device;
        for (const l of removed.links) this.net.links[l.id] = l;
      },
    });
  }

  connect(a: LinkEnd, b: LinkEnd): string | null {
    let result: Link | string = '';
    this.mutate(() => {
      result = addLink(this.net, a, b);
    });
    if (typeof result === 'string') return result;
    const link = result as Link;
    this.undoStack.push({ label: 'liaison', undo: () => { removeLink(this.net, link.id); } });
    return null;
  }

  disconnect(id: string) {
    const l = this.net.links[id];
    if (!l) return;
    this.mutate(() => { removeLink(this.net, id); }, { label: 'suppression du lien', undo: () => { this.net.links[l.id] = l; } });
  }

  setLaptopIp(id: string, cfg: LaptopIpConfig) {
    const d = this.net.devices[id];
    if ((!d || !isHost(d))) return;
    this.mutate(() => { d.ipConfig = { ...cfg }; });
  }

  /** Serveur : modification des services (DHCP, DNS, Web). */
  updateServices(id: string, fn: (s: ServerServices) => void) {
    const d = this.net.devices[id];
    if (d?.kind !== 'server' || !isHost(d) || !d.services) return;
    const svc = d.services;
    this.mutate(() => fn(svc));
  }

  /** Carte utilisée par chaque laptop (« eth », ou « wifi:<point d'accès> » / « wifi: » si non associé). */
  private attachments(): Map<string, string> {
    const m = new Map<string, string>();
    for (const d of Object.values(this.net.devices)) {
      if (d.kind !== 'laptop') continue;
      const s = wifiStatus(this.net, d);
      m.set(d.id, d.wifi?.on ? `wifi:${s.state === 'ok' ? s.ap.id : ''}` : 'eth');
    }
    return m;
  }

  /**
   * Applique un changement Wi-Fi. Comme Windows, un laptop en DHCP qui change de carte ou de point d'accès
   * rend son bail puis redemande une adresse. Renvoie le résultat DHCP du laptop « focus ».
   */
  private rewire(change: () => void, focus?: string): DhcpResult | null {
    let r: DhcpResult | null = null;
    this.mutate(() => {
      const before = this.attachments();
      change();
      for (const [id, now] of this.attachments()) {
        const was = before.get(id);
        const d = this.net.devices[id];
        if (was === now || !d || !isHost(d) || d.ipConfig.mode !== 'dhcp') continue;
        // Bail rendu par l'ancienne carte (identifié par son adresse MAC), puis nouvelle demande.
        releaseBindings(this.net, was === 'eth' ? d.ports[0]!.mac : d.wifi!.mac);
        d.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
        const res = renewLaptop(this.net, id);
        if (id === focus) r = res;
      }
    });
    return r;
  }

  /** Point d'accès : nouveaux réglages Wi-Fi (les laptops concernés se reconnectent). */
  updateAp(id: string, wifi: ApWifi) {
    const d = this.net.devices[id];
    if (d?.kind !== 'ap') return;
    this.rewire(() => { d.wifi = { ...wifi }; });
  }

  /** Laptop : câble ou Wi-Fi, réseau choisi et clé. Renvoie la demande DHCP faite à la reconnexion. */
  setLaptopWifi(id: string, w: { on: boolean; ssid: string; key: string }): DhcpResult | null {
    const d = this.net.devices[id];
    if (d?.kind !== 'laptop' || !isHost(d) || !d.wifi) return null;
    const wifi = d.wifi;
    return this.rewire(() => { Object.assign(wifi, w); }, id);
  }

  /** Navigateur d'un poste : adresse tapée et dernière page (gardées en changeant d'onglet). */
  browserState(id: string): BrowserState {
    let b = this.browsers.get(id);
    if (!b) this.browsers.set(id, (b = { url: '' }));
    return b;
  }

  /** Carte réseau en DHCP : demande d'adresse immédiate (comme Windows). */
  setLaptopDhcp(id: string): DhcpResult | null {
    const d = this.net.devices[id];
    if ((!d || !isHost(d))) return null;
    let r: DhcpResult | null = null;
    this.mutate(() => {
      d.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
      r = renewLaptop(this.net, id);
    });
    return r;
  }

  /** Éteindre / rallumer : la running-config non enregistrée est perdue. */
  reboot(id: string) {
    const d = this.net.devices[id];
    if (!d || !hasConfig(d)) return;
    const had = !!d.startup;
    this.mutate(() => reloadDevice(this.net, id));
    const t = this.terms.get(id);
    if (t instanceof IosTerminal || t instanceof FirewallTerminal) t.reset();
    this.append(id, [
      note(had ? 'Redémarrage : configuration rechargée depuis la startup-config.' : 'Redémarrage : aucune startup-config, retour à la configuration d\'usine.'),
      { text: 'Press RETURN to get started!', kind: 'out' },
    ]);
  }

  // --- Terminaux ----------------------------------------------------------------
  terminal(id: string): Terminal | undefined {
    let t = this.terms.get(id);
    const d = this.net.devices[id];
    if (!d) return undefined;
    if (!t) {
      const onOtherLogs = (logs: ConsoleLog[]) => {
        for (const l of logs) this.append(l.device, l.lines.map((text) => ({ text, kind: 'log' as const })), false);
      };
      t = isHost(d)
        ? new LaptopTerminal(this.net, id, onOtherLogs)
        : d.kind === 'firewall'
          ? new FirewallTerminal(this.net, id)
          : new IosTerminal({ net: this.net, deviceId: id, onOtherLogs });
      if (t instanceof LaptopTerminal) t.onClear = () => { this.scroll.set(id, []); };
      this.terms.set(id, t);
    }
    return t;
  }

  /** Saisie en cours du terminal (objet modifiable, propre à l'équipement). */
  termDraft(id: string): TermDraft {
    let d = this.drafts.get(id);
    if (!d) this.drafts.set(id, (d = { value: '', histIdx: null, typed: '', scrollTop: null }));
    return d;
  }

  lines(id: string): OutLine[] {
    return this.scroll.get(id) ?? [];
  }

  append(id: string, lines: OutLine[], notify = true) {
    const cur = this.scroll.get(id) ?? [];
    cur.push(...lines);
    if (cur.length > MAX_LINES) cur.splice(0, cur.length - MAX_LINES);
    this.scroll.set(id, cur);
    if (notify) this.bump(false);
  }

  /** Exécute une action terminal ; les commandes peuvent modifier le réseau.
   *  Le résultat est calculé tout de suite, mais les lignes « wait » / « steps »
   *  (ping, traceroute) s'affichent au rythme d'un vrai équipement. */
  runTerminal(id: string, fn: (t: Terminal) => OutLine[]) {
    const t = this.terminal(id);
    if (!t) return;
    this.skipPlay(id);
    const lines = fn(t);
    this.play(id, lines);
    this.bump();
  }

  // --- Affichage progressif -------------------------------------------------------

  /** Un affichage progressif est en cours sur ce terminal. */
  busy(id: string): boolean {
    return this.plays.has(id);
  }

  private play(id: string, lines: OutLine[]) {
    const events: Array<{ delay: number; apply: () => void }> = [];
    for (const l of lines) {
      const steps = l.steps ?? [];
      const hidden = steps.reduce((s, [n]) => s + n, 0);
      const shown: OutLine = { text: l.text.slice(0, l.text.length - hidden), kind: l.kind };
      let at = shown.text.length;
      events.push({ delay: l.wait ?? 0, apply: () => this.append(id, [shown], false) });
      for (const [n, delay] of steps) {
        const end = (at += n);
        events.push({ delay, apply: () => { shown.text = l.text.slice(0, end); } });
      }
    }
    const p = { events } as { events: typeof events; timer?: ReturnType<typeof setTimeout> };
    this.plays.set(id, p);
    this.advance(id, true);
  }

  /** Applique les évènements dont l'attente est écoulée, puis programme le suivant. */
  private advance(id: string, first = false) {
    const p = this.plays.get(id);
    if (!p) return;
    p.timer = undefined;
    let ev = p.events[0];
    if (ev && !first) { ev.apply(); p.events.shift(); ev = p.events[0]; }
    while (ev && ev.delay <= 0) { ev.apply(); p.events.shift(); ev = p.events[0]; }
    if (!ev) this.plays.delete(id);
    else p.timer = setTimeout(() => this.advance(id), ev.delay);
    if (!first) this.bump(false);
  }

  /** Abandonne l'affichage en cours (équipement supprimé, autre réseau ouvert). */
  private stopPlays(id?: string) {
    for (const [k, p] of this.plays) {
      if (id !== undefined && k !== id) continue;
      if (p.timer) clearTimeout(p.timer);
      this.plays.delete(k);
    }
  }

  /** Ctrl+C pendant un ping : on affiche tout de suite la suite du résultat. */
  skipPlay(id: string): boolean {
    const p = this.plays.get(id);
    if (!p) return false;
    if (p.timer) clearTimeout(p.timer);
    for (const ev of p.events) ev.apply();
    this.plays.delete(id);
    this.bump(false);
    return true;
  }
}

export const store = new Store();
