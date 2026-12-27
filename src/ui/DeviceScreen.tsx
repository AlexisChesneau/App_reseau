// Écran d'un équipement : terminal, carte réseau (laptop), actions.

import { useState } from 'react';
import { KIND_LABEL, hasConfig, isApipa, isHost, isHostAddress, isIpv4, isValidMask, sameSubnet, type DhcpResult, type LaptopDevice } from '../engine';
import { Icon } from './icons';
import { Confirm, KindIcon, Sheet, Toast } from './Sheet';
import { BrowserView, IP_INPUT, MASKS, ServicesForm, ipText } from './HostTabs';
import { TerminalView } from './TerminalView';
import { ApForm, ConnPanel } from './WifiTabs';
import { store } from './store';

interface Props {
  id: string;
  version: number;
  onClose: () => void;
}

export function DeviceScreen({ id, version, onClose }: Props) {
  const d = store.net.devices[id];
  const [tab, setTab] = useState<'term' | 'nic' | 'app'>('term');
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<null | 'rename' | 'delete' | 'reboot'>(null);
  // Retour à la ligne : activé par défaut sur petit écran ; le choix fait avec le bouton est mémorisé.
  const [wrap, setWrapState] = useState(() => {
    const saved = localStorage.getItem('termWrap');
    return saved ? saved === '1' : window.matchMedia('(max-width: 600px)').matches;
  });
  const setWrap = (w: boolean) => { localStorage.setItem('termWrap', w ? '1' : '0'); setWrapState(w); };
  const [font, setFont] = useState(() => Number(localStorage.getItem('termFont')) || 12.5);
  const nextFont = () => {
    const sizes = [12.5, 11, 14];
    const f = sizes[(sizes.indexOf(font) + 1) % sizes.length] ?? 12.5;
    localStorage.setItem('termFont', String(f));
    setFont(f);
  };
  if (!d) return null;
  const sub = hasConfig(d) ? `${KIND_LABEL[d.kind]} · hostname ${d.running.hostname}` : KIND_LABEL[d.kind];

  return (
    <div className="screen">
      <div className="screen-head">
        <button className="iconbtn" onClick={onClose} aria-label="Retour au schéma"><Icon name="back" /></button>
        <KindIcon kind={d.kind} size={36} />
        <div className="name">{d.label}<small>{sub}</small></div>
        {d.kind !== 'ap' && <button className="iconbtn txt" onClick={nextFont} aria-label="Taille du texte" title="Taille du texte">Aa</button>}
        {d.kind !== 'ap' && <button className={`iconbtn${wrap ? ' on' : ''}`} onClick={() => setWrap(!wrap)} aria-label="Retour à la ligne" aria-pressed={wrap} title={wrap ? 'Retour à la ligne activé' : 'Retour à la ligne désactivé'}><Icon name="wrap" /></button>}
        <button className="iconbtn" onClick={() => setMenu(true)} aria-label="Actions"><Icon name="more" size={26} /></button>
      </div>
      {isHost(d) && (
        <div className="subtabs">
          <button className={`tab${tab === 'term' ? ' on' : ''}`} onClick={() => setTab('term')}>Terminal</button>
          <button className={`tab${tab === 'nic' ? ' on' : ''}`} onClick={() => setTab('nic')}>Carte réseau</button>
          <button className={`tab${tab === 'app' ? ' on' : ''}`} onClick={() => setTab('app')}>{d.kind === 'server' ? 'Services' : 'Navigateur'}</button>
        </div>
      )}
      <Toast inline />
      {d.kind === 'ap' ? <ApForm key={id} dev={d} />
        : isHost(d) && tab === 'nic' ? <NicForm key={id} dev={d} />
        : isHost(d) && tab === 'app' ? (d.kind === 'server' ? <ServicesForm key={id} dev={d} /> : <BrowserView key={id} dev={d} />)
          : <TerminalView key={id} deviceId={id} version={version} wrap={wrap} font={font} />}

      {menu && (
        <Sheet title={d.label} onClose={() => setMenu(false)}>
          <div className="list">
            <button className="item" onClick={() => { setMenu(false); setDialog('rename'); }}><span className="ico"><Icon name="edit" /></span><span className="txt">Renommer<small>Nom affiché sur le schéma</small></span></button>
            {hasConfig(d) && (
              <button className="item" onClick={() => { setMenu(false); setDialog('reboot'); }}><span className="ico"><Icon name="power" /></span><span className="txt">Redémarrer<small>Éteindre et rallumer : la running-config non enregistrée est perdue</small></span></button>
            )}
            <button className="item" onClick={() => { setMenu(false); setDialog('delete'); }}><span className="ico"><Icon name="trash" /></span><span className="txt">Supprimer<small>Retire l'équipement et ses câbles (annulable)</small></span></button>
          </div>
        </Sheet>
      )}
      {dialog === 'rename' && <RenameSheet id={id} current={d.label} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && (
        <Confirm title={`Supprimer ${d.label} ?`} text="L'équipement et ses câbles seront retirés. Vous pourrez annuler." ok="Supprimer" danger
          onOk={() => { store.deleteDevice(id); onClose(); }} onClose={() => setDialog(null)} />
      )}
      {dialog === 'reboot' && (
        <Confirm title={`Redémarrer ${d.label} ?`} ok="Redémarrer"
          text={hasConfig(d) && d.startup ? 'La configuration enregistrée (startup-config) sera rechargée. Les changements non enregistrés seront perdus.' : 'Aucune configuration enregistrée : l\'équipement repartira en configuration d\'usine.'}
          onOk={() => store.reboot(id)} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

export function RenameSheet({ id, current, onClose }: { id: string; current: string; onClose: () => void }) {
  const [v, setV] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    const e = store.renameDevice(id, v);
    if (e) setError(e);
    else onClose();
  };
  return (
    <Sheet title="Renommer" onClose={onClose}>
      <div className="field">
        <label htmlFor="rn">Nom sur le schéma (le hostname IOS se change dans le terminal)</label>
        <input id="rn" className="input" value={v} maxLength={20} autoFocus onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
      </div>
      {error && <div className="msg err">{error}</div>}
      <button className="btn primary block" onClick={save}>Valider</button>
    </Sheet>
  );
}

/** Onglet Carte réseau : connexion (laptop : câble ou Wi-Fi), puis configuration IP de la carte active. */
function NicForm({ dev }: { dev: LaptopDevice }) {
  const [dhcpMsg, setDhcpMsg] = useState<{ r: DhcpResult | null; n: number } | null>(null);
  return (
    <div className="nic">
      {dev.kind === 'laptop' && dev.wifi && <ConnPanel dev={dev} onDhcp={(r) => r && setDhcpMsg({ r, n: Date.now() })} />}
      {dev.kind === 'laptop' && <h4 className="nic-title">Adresse IP — carte {dev.wifi?.on ? 'Wi-Fi' : 'Ethernet'}</h4>}
      <IpForm key={dhcpMsg?.n ?? 0} dev={dev} initial={dhcpMsg?.r ?? null} />
    </div>
  );
}

function IpForm({ dev, initial }: { dev: LaptopDevice; initial: DhcpResult | null }) {
  const nicName = isHost(dev) && dev.kind === 'laptop' && dev.wifi?.on ? 'Wi-Fi' : 'Ethernet';
  const [mode, setMode] = useState(dev.ipConfig.mode);
  const fixed = dev.ipConfig.mode === 'static';
  const [ip, setIp] = useState(fixed ? dev.ipConfig.ip : '');
  const [mask, setMask] = useState(fixed ? dev.ipConfig.mask : '');
  const [gw, setGw] = useState(fixed ? dev.ipConfig.gateway : '');
  const [dns, setDns] = useState(fixed ? dev.ipConfig.dns ?? '' : '');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err' | 'warn'; text: string } | null>(() => dhcpMessage(initial, nicName));

  const dhcp = () => {
    setMode('dhcp');
    const r = store.setLaptopDhcp(dev.id);
    setMsg(dhcpMessage(r, nicName));
  };

  if (mode === 'dhcp') {
    const cur = store.net.devices[dev.id];
    const c = cur && isHost(cur) ? cur.ipConfig : dev.ipConfig;
    return (
      <>
        <div className="radio">
          <label><input type="radio" checked={false} onChange={() => { setMode('static'); setMsg(null); }} /> IP fixe</label>
          <label><input type="radio" checked readOnly /> DHCP</label>
        </div>
        <dl className="lease">
          <dt>Adresse IPv4</dt><dd>{c.ip ? (isApipa(c.ip) ? `${c.ip} (APIPA)` : c.ip) : '(aucune)'}</dd>
          <dt>Masque</dt><dd>{c.mask || '—'}</dd>
          <dt>Passerelle</dt><dd>{c.gateway || '—'}</dd>
          <dt>Serveur DHCP</dt><dd>{c.dhcpServer ?? '—'}</dd>
          {c.dns && <><dt>DNS</dt><dd>{c.dns}</dd></>}
        </dl>
        {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
        <button className="btn primary block" onClick={dhcp}>Renouveler le bail (ipconfig /renew)</button>
        <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.5 }}>
          Le détail d'un échec s'affiche dans l'onglet Terminal avec <b>ipconfig /renew</b>.
        </p>
      </>
    );
  }

  const apply = () => {
    const errors: string[] = [];
    if (ip && !isIpv4(ip)) errors.push('Adresse IP invalide (format attendu : 192.168.10.11).');
    if (mask && !isValidMask(mask)) errors.push('Masque invalide (exemple : 255.255.255.0).');
    if ((ip && !mask) || (!ip && mask)) errors.push('Renseignez l\'adresse IP et le masque ensemble.');
    if (gw && !isIpv4(gw)) errors.push('Passerelle invalide.');
    if (dns && !isIpv4(dns)) errors.push('Serveur DNS invalide.');
    if (!errors.length && ip && mask && !isHostAddress(ip, mask)) errors.push('Cette adresse est l\'adresse du réseau ou de broadcast : choisissez une adresse d\'hôte.');
    if (errors.length) {
      setMsg({ kind: 'err', text: errors.join(' ') });
      return;
    }
    store.setLaptopIp(dev.id, { mode: 'static', ip, mask, gateway: gw, ...(dns ? { dns } : {}) });
    // Comme sous Windows : on prévient, mais on laisse faire (utile pour s'entraîner au dépannage).
    if (ip && mask && gw && !sameSubnet(ip, gw, mask)) setMsg({ kind: 'warn', text: 'Enregistré. Attention : la passerelle n\'est pas dans le même réseau que l\'adresse IP.' });
    else setMsg({ kind: 'ok', text: 'Configuration appliquée.' });
  };

  return (
    <>
      <div className="radio">
        <label><input type="radio" checked readOnly /> IP fixe</label>
        <label><input type="radio" checked={false} onChange={dhcp} /> DHCP</label>
      </div>
      <div className="field">
        <label htmlFor="ip">Adresse IPv4</label>
        <input id="ip" {...IP_INPUT} value={ip} onChange={(e) => setIp(ipText(e.target.value))} />
      </div>
      <div className="field">
        <label htmlFor="mask">Masque de sous-réseau</label>
        <input id="mask" {...IP_INPUT} value={mask} onChange={(e) => setMask(ipText(e.target.value))} />
        <div className="chips">
          {MASKS.map((m) => <button key={m} className="chip" onClick={() => setMask(m)}>/{maskBits(m)} {m.replace('255.255.', '…')}</button>)}
        </div>
      </div>
      <div className="field">
        <label htmlFor="gw">Passerelle par défaut</label>
        <input id="gw" {...IP_INPUT} value={gw} onChange={(e) => setGw(ipText(e.target.value))} />
      </div>
      <div className="field">
        <label htmlFor="dns">Serveur DNS</label>
        <input id="dns" {...IP_INPUT} value={dns} onChange={(e) => setDns(ipText(e.target.value))} />
      </div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <button className="btn primary block" onClick={apply}>Appliquer</button>
      <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.5 }}>
        Vérifiez ensuite dans l'onglet Terminal avec <b>ipconfig</b> et <b>ping</b>.
      </p>
    </>
  );
}

function dhcpMessage(r: DhcpResult | null, nic = 'Ethernet'): { kind: 'ok' | 'err' | 'warn'; text: string } | null {
  if (!r) return null;
  if (r.noMedia) return { kind: 'err', text: nic === 'Wi-Fi' ? 'Wi-Fi non connecté : aucune demande DHCP envoyée.' : 'Câble débranché ou lien inactif : aucune demande DHCP envoyée.' };
  if (!r.lease) return { kind: 'err', text: `Aucun serveur DHCP n'a répondu (adresse APIPA 169.254.x.x). ${r.diag?.reason ?? ''}` };
  if (r.notes.length) return { kind: 'warn', text: `Adresse ${r.lease.ip} obtenue. ${r.notes.join(' ')}` };
  return { kind: 'ok', text: `Adresse ${r.lease.ip} obtenue auprès de ${r.lease.server}.` };
}

function maskBits(m: string) {
  return m.split('.').reduce((n, o) => n + (Number(o).toString(2).match(/1/g)?.length ?? 0), 0);
}
