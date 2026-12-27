// Wi-Fi : formulaire du point d'accès (SSID, sécurité, clé, VLAN, clients) et choix Câble / Wi-Fi du laptop.

import { useState } from 'react';
import {
  analyze, KEY_MAX, KEY_MIN, linkAt, macWindows, peerOf, portOp, securityText, shortIf, SSID_MAX, visibleNetworks, wifiClients, wifiStatus,
  type ApDevice, type DhcpResult, type LaptopDevice,
} from '../engine';
import { Icon } from './icons';
import { store } from './store';

type Msg = { kind: 'ok' | 'err' | 'warn'; text: string } | null;

/** Clé WPA2-Personnel : 8 à 63 caractères ASCII imprimables (comme sur un vrai point d'accès). */
export function keyError(key: string): string | null {
  if (key.length < KEY_MIN || key.length > KEY_MAX) return `La clé WPA2 doit faire de ${KEY_MIN} à ${KEY_MAX} caractères (actuellement ${key.length}).`;
  if (!/^[\x20-\x7e]*$/.test(key)) return 'La clé WPA2 ne doit contenir que des lettres sans accent, des chiffres, des espaces et des signes simples.';
  return null;
}

function KeyInput({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  const [show, setShow] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="key-row">
        <input id={id} className="input" type={show ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)}
          autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} maxLength={KEY_MAX} />
        <button type="button" className="btn small" aria-pressed={show} onClick={() => setShow(!show)}>{show ? 'Masquer' : 'Afficher'}</button>
      </div>
    </div>
  );
}

// --- Point d'accès ----------------------------------------------------------------

export function ApForm({ dev }: { dev: ApDevice }) {
  const [ssid, setSsid] = useState(dev.wifi.ssid);
  const [sec, setSec] = useState(dev.wifi.security);
  const [key, setKey] = useState(dev.wifi.key);
  const [vlan, setVlan] = useState(String(dev.wifi.vlan));
  const [msg, setMsg] = useState<Msg>(null);

  const save = () => {
    const name = ssid.trim();
    const errors: string[] = [];
    if (name.length > SSID_MAX) errors.push(`Le SSID fait au plus ${SSID_MAX} caractères.`);
    if (sec === 'wpa2') {
      const e = keyError(key);
      if (e) errors.push(e);
    }
    const v = Number(vlan);
    if (!/^\d+$/.test(vlan.trim()) || v < 1 || v > 4094) errors.push('Le VLAN est un nombre de 1 à 4094.');
    if (errors.length) {
      setMsg({ kind: 'err', text: errors.join(' ') });
      return;
    }
    store.updateAp(dev.id, { ssid: name, security: sec, key: sec === 'wpa2' ? key : '', vlan: v });
    setSsid(name);
    setMsg(name
      ? { kind: 'ok', text: `Réglages enregistrés : le réseau « ${name} » est diffusé.` }
      : { kind: 'warn', text: 'Enregistré : aucun SSID, le point d\'accès ne diffuse aucun réseau.' });
  };

  const cur = store.net.devices[dev.id];
  const ap = cur?.kind === 'ap' ? cur : dev;
  const topo = analyze(store.net);
  const port = ap.ports[0]!.name;
  const l = linkAt(topo, ap.id, port);
  const peer = l ? peerOf(l, ap.id, port) : undefined;
  const pd = peer ? store.net.devices[peer.device] : undefined;
  let wire = 'non relié : les clients Wi-Fi ne communiquent qu\'entre eux.';
  if (peer && pd) {
    wire = `relié à ${pd.label} ${shortIf(peer.port)}`;
    if (pd.kind === 'switch') {
      const op = portOp(topo, pd, peer.port);
      wire += op.mode === 'access' ? ` (port en accès, VLAN ${op.accessVlan})` : ` (trunk, VLAN natif ${op.native})`;
    }
  }
  const clients = wifiClients(store.net, ap.id);

  return (
    <div className="nic svc">
      <section className="svc-box">
        <h4><Icon name="wifi" /> Réseau Wi-Fi</h4>
        <div className="field">
          <label htmlFor="ap-ssid">Nom du réseau (SSID)</label>
          <input id="ap-ssid" className="input" value={ssid} maxLength={SSID_MAX} onChange={(e) => setSsid(e.target.value)}
            autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} />
        </div>
        <div className="field">
          <span className="label">Sécurité</span>
          <div className="radio">
            <label><input type="radio" name="ap-sec" checked={sec === 'open'} onChange={() => setSec('open')} /> Ouvert</label>
            <label><input type="radio" name="ap-sec" checked={sec === 'wpa2'} onChange={() => setSec('wpa2')} /> WPA2-Personnel</label>
          </div>
        </div>
        {sec === 'wpa2'
          ? <KeyInput id="ap-key" label={`Clé (mot de passe, ${KEY_MIN} à ${KEY_MAX} caractères)`} value={key} onChange={setKey} />
          : <p className="muted-note">Réseau ouvert : tout le monde peut se connecter et le trafic n'est pas chiffré.</p>}
        <div className="field">
          <label htmlFor="ap-vlan">VLAN du réseau Wi-Fi</label>
          <input id="ap-vlan" className="input" inputMode="numeric" value={vlan} onChange={(e) => setVlan(e.target.value.replace(/[^\d]/g, ''))} />
          <p className="muted-note">
            VLAN 1 : trames <b>sans étiquette</b> sur le câble Gi0, le port du switch peut rester en accès.
            Autre VLAN : trames <b>étiquetées 802.1Q</b>, le port du switch doit être en trunk (et le VLAN créé).
          </p>
        </div>
        {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
        <button className="btn primary block" onClick={save}>Enregistrer</button>
      </section>

      <section className="svc-box">
        <h4>État</h4>
        <p className="muted-note">
          {ap.wifi.ssid
            ? <>Diffuse « <b>{ap.wifi.ssid}</b> » ({securityText(ap.wifi.security)}), VLAN {ap.wifi.vlan}.</>
            : 'Aucun réseau diffusé : saisissez un SSID.'}
          <br />Câble Gi0 : {wire}
        </p>
        <h4>Clients connectés ({clients.length})</h4>
        {clients.length ? (
          <ul className="rows">
            {clients.map((c) => (
              <li key={c.id}><span><b>{c.label}</b> — {c.ipConfig.ip || 'pas d\'adresse'}<small>{macWindows(c.wifi!.mac).toUpperCase()}</small></span></li>
            ))}
          </ul>
        ) : <p className="muted-note">Aucun laptop connecté. Sur un laptop : onglet Carte réseau, Wi-Fi, choisissez ce réseau.</p>}
        <p className="muted-note">Le point d'accès n'a pas d'adresse IP ni de terminal : il se configure ici. La portée radio n'est pas simulée.</p>
      </section>
    </div>
  );
}

// --- Laptop : câble ou Wi-Fi --------------------------------------------------------

export function ConnPanel({ dev, onDhcp }: { dev: LaptopDevice; onDhcp: (r: DhcpResult | null) => void }) {
  const cur = store.net.devices[dev.id];
  const d = cur?.kind === 'laptop' ? cur : dev;
  const w = d.wifi!;
  const nets = visibleNetworks(store.net);
  const [pick, setPick] = useState(w.ssid);
  const [key, setKey] = useState(w.key);
  const [msg, setMsg] = useState<Msg>(null);
  const status = wifiStatus(store.net, d);
  const cable = Object.values(store.net.links).some((l) => l.a.device === d.id || l.b.device === d.id);
  const chosen = nets.find((n) => n.ssid === pick);

  const setMode = (on: boolean) => {
    setMsg(null);
    onDhcp(store.setLaptopWifi(d.id, { on, ssid: w.ssid, key: w.key }));
  };
  const connect = () => {
    if (!pick) {
      setMsg({ kind: 'err', text: 'Choisissez un réseau dans la liste.' });
      return;
    }
    const r = store.setLaptopWifi(d.id, { on: true, ssid: pick, key: chosen?.security === 'wpa2' ? key : '' });
    setMsg(null);
    onDhcp(r);
  };

  return (
    <section className="svc-box conn">
      <h4>Connexion</h4>
      <div className="radio">
        <label><input type="radio" name="conn" checked={!w.on} onChange={() => setMode(false)} /> Câble</label>
        <label><input type="radio" name="conn" checked={w.on} onChange={() => setMode(true)} /> Wi-Fi</label>
      </div>
      {!w.on ? (
        <p className="muted-note">{cable ? 'Carte Ethernet utilisée (câble branché).' : 'Câble débranché : reliez le laptop avec « Relier », ou passez en Wi-Fi.'}</p>
      ) : (
        <>
          {status.state === 'ok'
            ? <div className="msg ok" role="status">Connecté à « {status.ap.wifi.ssid} » ({status.ap.label}, {securityText(status.ap.wifi.security)}).</div>
            : status.state !== 'off' && <div className="msg err" role="status">Non connecté. {status.diag.reason}</div>}
          <span className="label">Réseaux disponibles</span>
          {nets.length ? (
            <div className="nets" role="listbox" aria-label="Réseaux Wi-Fi">
              {nets.map((n) => (
                <button key={n.ssid + n.security} role="option" aria-selected={pick === n.ssid} className={`net${pick === n.ssid ? ' on' : ''}`} onClick={() => { setPick(n.ssid); setMsg(null); }}>
                  <Icon name="wifi" />
                  <span>{n.ssid}<small>{securityText(n.security)} · {n.aps.join(', ')}</small></span>
                  {n.security === 'wpa2' && <Icon name="lock" size={18} />}
                </button>
              ))}
            </div>
          ) : <p className="muted-note">Aucun réseau Wi-Fi visible : ajoutez un point d'accès et donnez-lui un SSID.</p>}
          {chosen?.security === 'wpa2' && <KeyInput id="wifi-key" label="Clé de sécurité du réseau" value={key} onChange={setKey} />}
          {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
          {nets.length > 0 && <button className="btn primary block" onClick={connect}>Se connecter</button>}
          {cable && <p className="muted-note">Le câble reste branché, mais la carte Ethernet est désactivée tant que le laptop est en Wi-Fi.</p>}
        </>
      )}
    </section>
  );
}
