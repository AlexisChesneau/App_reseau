// Onglets propres aux postes : « Services » du serveur (DHCP, DNS, Web) et « Navigateur » du poste.

import { useEffect, useState } from 'react';
import {
  broadcastOf, httpGet, intToIp, ipToInt, isDnsName, isHostAddress, isIpv4, isValidMask, macWindows, networkOf, sameSubnet,
  type HostDevice, type HttpResult, type ServerPool,
} from '../engine';
import { store } from './store';

/** Champs d'adresse IP (pavé numérique, virgule → point, sans suggestion ni adresse d'exemple). */
export const IP_INPUT = { className: 'input', inputMode: 'decimal', autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false } as const;
export const ipText = (v: string) => v.trim().replace(/,/g, '.').replace(/[^0-9.]/g, '');
const TEXT_INPUT = { className: 'input', autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false } as const;
export const MASKS = ['255.255.255.0', '255.255.255.128', '255.255.255.192', '255.255.255.252', '255.255.0.0'];

type Msg = { kind: 'ok' | 'err' | 'warn'; text: string } | null;

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="switch">
      <span>{label}</span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => onChange(e.target.checked)} aria-label={`Service ${label}`} />
      <b>{on ? 'Activé' : 'Désactivé'}</b>
    </label>
  );
}

// --- Services du serveur ------------------------------------------------------------

export function ServicesForm({ dev }: { dev: HostDevice }) {
  const svc = dev.services;
  if (!svc) return null;
  return (
    <div className="nic svc">
      <DhcpSection dev={dev} />
      <DnsSection dev={dev} />
      <WebSection dev={dev} />
      <p className="muted-note">
        Ces services répondent aux autres équipements par de vrais paquets (DHCP, DNS en UDP 53, Web en TCP 80) :
        les ACL, la NAT et le pare-feu s'appliquent. Le serveur doit avoir une IP fixe (onglet Carte réseau).
      </p>
    </div>
  );
}

const emptyPool = { name: '', gateway: '', dns: '', start: '', mask: '', max: '' };

function DhcpSection({ dev }: { dev: HostDevice }) {
  const dhcp = dev.services!.dhcp;
  const [f, setF] = useState(emptyPool);
  const [editing, setEditing] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const set = (k: keyof typeof emptyPool, v: string) => setF({ ...f, [k]: v });

  const save = () => {
    const errors: string[] = [];
    const name = f.name.trim();
    if (!name) errors.push('Donnez un nom au pool.');
    else if (dhcp.pools.some((p) => p.name.toLowerCase() === name.toLowerCase() && p.name !== editing)) errors.push('Ce nom de pool existe déjà.');
    if (!isIpv4(f.start)) errors.push('Première adresse invalide.');
    if (!isValidMask(f.mask)) errors.push('Masque invalide.');
    if (f.gateway && !isIpv4(f.gateway)) errors.push('Passerelle invalide.');
    if (f.dns && !isIpv4(f.dns)) errors.push('Serveur DNS invalide.');
    const max = Number(f.max);
    if (!Number.isInteger(max) || max < 1) errors.push('Nombre maximal de clients : un nombre entier, au moins 1.');
    if (isIpv4(f.start) && isValidMask(f.mask) && !isHostAddress(f.start, f.mask)) errors.push('La première adresse est l\'adresse du réseau ou de broadcast.');
    if (errors.length) { setMsg({ kind: 'err', text: errors.join(' ') }); return; }
    const room = ipToInt(broadcastOf(f.start, f.mask)) - ipToInt(f.start);
    const pool: ServerPool = { name, gateway: f.gateway, dns: f.dns, start: f.start, mask: f.mask, max: Math.min(max, room) };
    store.updateServices(dev.id, (s) => {
      const i = s.dhcp.pools.findIndex((p) => p.name === editing);
      if (i >= 0) s.dhcp.pools[i] = pool;
      else s.dhcp.pools.push(pool);
    });
    const warn = [
      max > room ? `Nombre de clients ramené à ${room} : le réseau s'arrête à ${intToIp(ipToInt(broadcastOf(f.start, f.mask)) - 1)}.` : '',
      f.gateway && !sameSubnet(f.gateway, f.start, f.mask) ? 'La passerelle n\'est pas dans le réseau du pool.' : '',
      !f.gateway ? 'Sans passerelle, les clients ne pourront pas sortir de leur réseau.' : '',
    ].filter(Boolean);
    setMsg(warn.length ? { kind: 'warn', text: `Pool ${name} enregistré. ${warn.join(' ')}` } : { kind: 'ok', text: `Pool ${name} enregistré${dhcp.on ? '' : ' (pensez à activer le service DHCP)'}.` });
    setF(emptyPool);
    setEditing(null);
  };

  const edit = (p: ServerPool) => {
    setEditing(p.name);
    setF({ name: p.name, gateway: p.gateway, dns: p.dns, start: p.start, mask: p.mask, max: String(p.max) });
    setMsg(null);
  };

  const bindings = dev.state?.dhcpBindings ?? [];
  return (
    <section className="svc-box">
      <Toggle label="DHCP" on={dhcp.on} onChange={(v) => store.updateServices(dev.id, (s) => { s.dhcp.on = v; })} />
      {dhcp.pools.length > 0 && (
        <ul className="rows">
          {dhcp.pools.map((p) => (
            <li key={p.name}>
              <span><b>{p.name}</b> : {p.start} → {intToIp(ipToInt(p.start) + p.max - 1)} /{maskBits(p.mask)} ({p.max} client{p.max > 1 ? 's' : ''})<small>Passerelle {p.gateway || '—'} · DNS {p.dns || '—'} · réseau {networkOf(p.start, p.mask)}</small></span>
              <button className="chip" onClick={() => edit(p)}>Modifier</button>
              <button className="chip" onClick={() => { store.updateServices(dev.id, (s) => { s.dhcp.pools = s.dhcp.pools.filter((x) => x.name !== p.name); }); if (editing === p.name) { setEditing(null); setF(emptyPool); } }}>Supprimer</button>
            </li>
          ))}
        </ul>
      )}
      <h4>{editing ? `Modifier le pool ${editing}` : 'Nouveau pool'}</h4>
      <div className="field"><label htmlFor="p-name">Nom du pool</label><input id="p-name" {...TEXT_INPUT} maxLength={20} value={f.name} onChange={(e) => set('name', e.target.value)} /></div>
      <div className="field"><label htmlFor="p-gw">Passerelle par défaut</label><input id="p-gw" {...IP_INPUT} value={f.gateway} onChange={(e) => set('gateway', ipText(e.target.value))} /></div>
      <div className="field"><label htmlFor="p-dns">Serveur DNS</label><input id="p-dns" {...IP_INPUT} value={f.dns} onChange={(e) => set('dns', ipText(e.target.value))} /></div>
      <div className="field"><label htmlFor="p-start">Première adresse distribuée</label><input id="p-start" {...IP_INPUT} value={f.start} onChange={(e) => set('start', ipText(e.target.value))} /></div>
      <div className="field">
        <label htmlFor="p-mask">Masque de sous-réseau</label>
        <input id="p-mask" {...IP_INPUT} value={f.mask} onChange={(e) => set('mask', ipText(e.target.value))} />
        <div className="chips">{MASKS.map((m) => <button key={m} className="chip" onClick={() => set('mask', m)}>/{maskBits(m)}</button>)}</div>
      </div>
      <div className="field"><label htmlFor="p-max">Nombre maximal de clients</label><input id="p-max" className="input" inputMode="numeric" autoComplete="off" value={f.max} onChange={(e) => set('max', e.target.value.replace(/\D/g, '').slice(0, 5))} /></div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <div className="row-btns">
        <button className="btn primary" onClick={save}>{editing ? 'Enregistrer le pool' : 'Ajouter le pool'}</button>
        {editing && <button className="btn" onClick={() => { setEditing(null); setF(emptyPool); setMsg(null); }}>Annuler</button>}
      </div>
      {bindings.length > 0 && (
        <>
          <h4>Baux attribués</h4>
          <ul className="rows mono">{bindings.map((b) => <li key={b.mac + b.pool}><span>{b.ip} — {macWindows(b.mac).toUpperCase()} ({b.pool})</span></li>)}</ul>
        </>
      )}
    </section>
  );
}

function DnsSection({ dev }: { dev: HostDevice }) {
  const dns = dev.services!.dns;
  const [name, setName] = useState('');
  const [ip, setIp] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const add = () => {
    const n = name.trim().toLowerCase().replace(/\.$/, '');
    const errors: string[] = [];
    if (!isDnsName(n)) errors.push('Nom invalide : lettres, chiffres et tirets, séparés par des points (exemple de forme : nom.domaine).');
    if (!isIpv4(ip)) errors.push('Adresse IP invalide.');
    if (!errors.length && dns.records.some((r) => r.name === n)) errors.push(`« ${n} » existe déjà : supprimez-le d'abord pour le changer.`);
    if (errors.length) { setMsg({ kind: 'err', text: errors.join(' ') }); return; }
    store.updateServices(dev.id, (s) => { s.dns.records.push({ name: n, ip }); });
    setMsg({ kind: 'ok', text: `${n} → ${ip} ajouté${dns.on ? '' : ' (pensez à activer le service DNS)'}.` });
    setName('');
    setIp('');
  };
  return (
    <section className="svc-box">
      <Toggle label="DNS" on={dns.on} onChange={(v) => store.updateServices(dev.id, (s) => { s.dns.on = v; })} />
      {dns.records.length > 0 && (
        <ul className="rows mono">
          {dns.records.map((r) => (
            <li key={r.name}>
              <span>{r.name} → {r.ip}</span>
              <button className="chip" onClick={() => store.updateServices(dev.id, (s) => { s.dns.records = s.dns.records.filter((x) => x.name !== r.name); })}>Supprimer</button>
            </li>
          ))}
        </ul>
      )}
      <h4>Nouvel enregistrement (nom → adresse)</h4>
      <div className="field"><label htmlFor="d-name">Nom</label><input id="d-name" {...TEXT_INPUT} inputMode="url" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="field"><label htmlFor="d-ip">Adresse IP</label><input id="d-ip" {...IP_INPUT} value={ip} onChange={(e) => setIp(ipText(e.target.value))} /></div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <button className="btn primary block" onClick={add}>Ajouter l'enregistrement</button>
    </section>
  );
}

function WebSection({ dev }: { dev: HostDevice }) {
  const http = dev.services!.http;
  const [title, setTitle] = useState(http.title);
  const [body, setBody] = useState(http.body);
  const [msg, setMsg] = useState<Msg>(null);
  const save = () => {
    store.updateServices(dev.id, (s) => { s.http.title = title.trim(); s.http.body = body.trim(); });
    setMsg({ kind: 'ok', text: 'Page enregistrée.' });
  };
  return (
    <section className="svc-box">
      <Toggle label="Web" on={http.on} onChange={(v) => store.updateServices(dev.id, (s) => { s.http.on = v; })} />
      <div className="field"><label htmlFor="w-title">Titre de la page</label><input id="w-title" className="input" maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} /></div>
      <div className="field"><label htmlFor="w-body">Texte de la page (texte simple)</label><textarea id="w-body" className="input area" maxLength={1000} rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <button className="btn primary block" onClick={save}>Enregistrer la page</button>
    </section>
  );
}

function maskBits(m: string) {
  return m.split('.').reduce((n, o) => n + (Number(o).toString(2).match(/1/g)?.length ?? 0), 0);
}

// --- Navigateur du poste ------------------------------------------------------------

export function BrowserView({ dev }: { dev: HostDevice }) {
  const st = store.browserState(dev.id);
  const [url, setUrlState] = useState(st.url);
  const setUrl = (v: string) => { st.url = v; setUrlState(v); };
  const [, force] = useState(0);
  const [loading, setLoading] = useState<string | null>(null);

  useEffect(() => () => { if (st.timer) clearTimeout(st.timer); st.timer = undefined; }, [st]);

  const go = () => {
    const u = url.trim();
    if (!u) return;
    const r = httpGet(store.net, dev.id, u);
    store.bump();
    // Comme un vrai navigateur : la page arrive vite, un délai d'attente prend plusieurs secondes.
    const delay = r.status === 'ok' ? 400 : r.status === 'timeout' ? 3000 : r.status === 'bad-url' || r.status === 'https' ? 0 : 500;
    if (st.timer) clearTimeout(st.timer);
    st.result = undefined;
    setLoading(r.host);
    st.timer = setTimeout(() => { st.result = r; st.timer = undefined; setLoading(null); force((n) => n + 1); }, delay);
  };

  const r = st.result;
  return (
    <div className="nic browser">
      <div className="urlbar">
        <input {...TEXT_INPUT} inputMode="url" enterKeyHint="go" aria-label="Adresse web" value={url}
          onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } }} />
        <button className="btn primary" onClick={go}>Ouvrir</button>
      </div>
      {loading !== null && <div className="page loading" data-loading="oui">Connexion à {loading}…</div>}
      {loading === null && r && <PageView r={r} />}
      {loading === null && !r && (
        <p className="muted-note">Tapez l'adresse d'un serveur web : son nom (si un serveur DNS est configuré dans la carte réseau) ou son adresse IP. Seul http:// est géré.</p>
      )}
    </div>
  );
}

function PageView({ r }: { r: HttpResult }) {
  if (r.status === 'ok' && r.page) {
    return (
      <div className="page">
        <div className="page-url">http://{r.host}/{r.ip && r.ip !== r.host ? <small> ({r.ip}, {r.page.server})</small> : <small> ({r.page.server})</small>}</div>
        <h2>{r.page.title || '(page sans titre)'}</h2>
        <p>{r.page.body}</p>
      </div>
    );
  }
  const title = r.status === 'bad-url' ? 'Adresse non valide'
    : r.status === 'https' ? 'HTTPS non géré par le simulateur'
      : r.status === 'dns' ? 'Ce site est inaccessible : adresse DNS introuvable'
        : r.status === 'refused' ? 'Ce site est inaccessible : connexion refusée'
          : r.status === 'general-failure' ? 'Pas de connexion réseau'
            : 'Ce site est inaccessible : délai de connexion dépassé';
  const detail = r.status === 'bad-url' ? 'Exemples de formes acceptées : http://nom.domaine, nom.domaine ou une adresse IP.'
    : r.status === 'https' ? 'Le simulateur ne gère que http:// (TCP 80) : retirez le « s ».' : '';
  return (
    <div className="page error">
      <h2>{title}</h2>
      {detail && <p>{detail}</p>}
      {r.diag && (
        <div className="diag">
          <div>⚠ {r.direction === 'retour' ? 'Blocage au retour' : r.direction === 'aller' ? 'Blocage à l\'aller' : 'Blocage'} — {r.diag.device}</div>
          <div>Raison : {r.diag.reason}</div>
          <div>Indice : {r.diag.hint}</div>
        </div>
      )}
    </div>
  );
}
