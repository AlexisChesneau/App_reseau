// Menu principal, liste des labs, ajout d'équipement, lien, à propos.

import { useRef, useState } from 'react';
import {
  analyze, formatVlanList, maskToPrefix, portOp, shortIf, subifsOf,
  type Device, type DeviceKind, type Topo, isHost,
} from '../engine';
import { LABS, STEP_TITLES, UPCOMING_LABS } from '../labs';
import { Icon } from './icons';
import { Confirm, KindIcon, Sheet } from './Sheet';
import { store } from './store';

export function AddSheet({ onAdd, onClose }: { onAdd: (k: DeviceKind) => void; onClose: () => void }) {
  const items: [DeviceKind, string, string][] = [
    ['router', 'Routeur', '3 ports G0/0 à G0/2, éteints par défaut'],
    ['switch', 'Switch L2', '24 ports Fa + 2 ports Gi, actifs, VLAN 1'],
    ['laptop', 'Laptop', 'Câble ou Wi-Fi, IP fixe ou DHCP'],
    ['pc', 'Poste fixe', 'PC de bureau : une carte réseau filaire, navigateur web'],
    ['server', 'Serveur', 'Services DHCP, DNS et Web à configurer'],
    ['ap', 'Point d\'accès', 'Wi-Fi : SSID, ouvert ou WPA2, VLAN ; un port Gi0'],
    ['firewall', 'Pare-feu', '3 ports G0/0 à G0/2 : inside (100), dmz (50), outside (0) à nommer'],
  ];
  return (
    <Sheet title="Ajouter un équipement" onClose={onClose}>
      <div className="list">
        {items.map(([k, t, s]) => (
          <button key={k} className="item" onClick={() => onAdd(k)}>
            <KindIcon kind={k} />
            <span className="txt">{t}<small>{s}</small></span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}

/** Rôle d'une extrémité de câble : port en accès / trunk, sous-interfaces, carte réseau. */
function endRole(topo: Topo, d: Device, port: string): string {
  if (isHost(d)) return 'carte réseau (trames sans étiquette)';
  if (d.kind === 'ap') return d.wifi.vlan === 1 ? 'point d\'accès (trames sans étiquette, VLAN 1)' : `point d'accès (trames étiquetées 802.1Q, VLAN ${d.wifi.vlan})`;
  if (d.kind === 'switch') {
    const op = portOp(topo, d, port);
    if (op.mode === 'access') return `accès, VLAN ${op.accessVlan}${op.admin.startsWith('dynamic') ? ` (mode ${op.admin})` : ''}`;
    return `trunk 802.1Q${op.negotiated ? ' négocié (DTP)' : ''}, VLAN natif ${op.native}, autorisés ${op.allowedText}`;
  }
  if (d.kind === 'firewall') {
    const c = d.running.interfaces[port];
    const ip = c?.ip;
    return `${c?.nameif ? `${c.nameif} (niveau ${c.securityLevel ?? 0})` : 'sans nameif'}${ip ? ` · ${ip.ip}/${maskToPrefix(ip.mask)}` : ''}`;
  }
  const subs = subifsOf(d, port);
  const ip = d.running.interfaces[port]?.ip;
  const parts: string[] = [];
  if (ip) parts.push(`${ip.ip}/${maskToPrefix(ip.mask)}`);
  for (const s of subs) {
    const c = d.running.interfaces[s]!;
    parts.push(`${s.slice(s.indexOf('.'))} : ${c.encap ? `dot1Q ${c.encap.vlan}${c.encap.native ? ' natif' : ''}` : 'sans encapsulation'}`);
  }
  return parts.length ? parts.join(' · ') : 'sans adresse IP';
}

export function LinkSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const l = store.net.links[id];
  if (!l) return null;
  const topo = analyze(store.net);
  const st = topo.links.get(id);
  const a = store.net.devices[l.a.device];
  const b = store.net.devices[l.b.device];
  const ok = !!st?.up && !st.blocked;
  return (
    <Sheet title="Câble" onClose={onClose}>
      <p style={{ fontSize: 17 }}><b>{a?.label} {shortIf(l.a.port)}</b> ↔ <b>{b?.label} {shortIf(l.b.port)}</b></p>
      <div className={`msg ${ok ? 'ok' : 'err'}`}>{ok ? 'Lien actif (vert) : les deux ports sont allumés.' : st?.reason ?? 'Lien inactif.'}</div>
      {ok && st?.warning && <div className="msg warn">{st.warning}</div>}
      <ul className="ends">
        {a && <li><b>{a.label} {shortIf(l.a.port)}</b> : {endRole(topo, a, l.a.port)}</li>}
        {b && <li><b>{b.label} {shortIf(l.b.port)}</b> : {endRole(topo, b, l.b.port)}</li>}
        {ok && st?.vlans && <li>VLAN qui passent sur ce lien : <b>{st.vlans.length ? formatVlanList(st.vlans) : 'aucun'}</b></li>}
      </ul>
      <button className="btn danger block" onClick={() => { store.disconnect(id); onClose(); }}>Débrancher ce câble</button>
    </Sheet>
  );
}

export function MenuSheet({ onClose, onLabs, onAbout }: { onClose: () => void; onLabs: () => void; onAbout: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState<null | 'clear' | { text: string }>(null);
  const isLab = !!store.ws.lab;

  const doExport = () => {
    const blob = new Blob([store.exportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const date = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `reseau-${store.ws.id.replace(':', '-')}-${date}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    store.showToast('Fichier JSON exporté');
    onClose();
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    const text = await f.text();
    setConfirm({ text });
  };

  return (
    <Sheet title="Menu" onClose={onClose}>
      <div className="list">
        <button className="item" onClick={onLabs}><span className="ico"><Icon name="target" /></span><span className="txt">Labs<small>Exercices guidés et bac à sable</small></span></button>
        <button className="item" onClick={doExport}><span className="ico"><Icon name="download" /></span><span className="txt">Exporter en JSON<small>Télécharger ce réseau</small></span></button>
        <button className="item" onClick={() => fileRef.current?.click()}><span className="ico"><Icon name="upload" /></span><span className="txt">Importer un JSON<small>Ouvre le fichier dans le bac à sable</small></span></button>
        {!isLab && <button className="item" onClick={() => setConfirm('clear')}><span className="ico"><Icon name="broom" /></span><span className="txt">Tout effacer<small>Vider le bac à sable</small></span></button>}
        <button className="item" onClick={onAbout}><span className="ico"><Icon name="info" /></span><span className="txt">À propos et limites<small>Ce que gère cette version</small></span></button>
      </div>
      <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
      {confirm === 'clear' && (
        <Confirm title="Tout effacer ?" text="Le bac à sable sera vidé. Pensez à exporter avant si besoin." ok="Effacer" danger
          onOk={() => { store.clearSandbox(); onClose(); }} onClose={() => setConfirm(null)} />
      )}
      {confirm && typeof confirm === 'object' && (
        <Confirm title="Importer ce fichier ?" text="Le contenu actuel du bac à sable sera remplacé." ok="Importer"
          onOk={() => {
            void store.importJson(confirm.text).then((e) => store.showToast(e ? `Import impossible : ${e}` : 'Réseau importé dans le bac à sable'));
            onClose();
          }}
          onClose={() => setConfirm(null)} />
      )}
    </Sheet>
  );
}

export function LabsSheet({ onClose, onOpened }: { onClose: () => void; onOpened: () => void }) {
  const current = store.ws.id;
  const open = (id: string) => void store.open(id).then(onOpened);
  return (
    <Sheet title="Labs" onClose={onClose}>
      <div className="list">
        <button className="item" onClick={() => open('sandbox')}>
          <span className="ico"><Icon name="flask" /></span>
          <span className="txt">Bac à sable{current === 'sandbox' ? ' · ouvert' : ''}<small>Construisez librement</small></span>
        </button>
        {[...new Set(LABS.map((l) => l.step))].map((step) => (
          <div key={step} className="list">
            <h3>Étape {step} — {STEP_TITLES[step]}</h3>
            {LABS.filter((l) => l.step === step).map((l) => (
              <button key={l.id} className="item" onClick={() => open(`lab:${l.id}`)}>
                <span className="ico"><Icon name="target" /></span>
                <span className="txt">{l.title}{current === `lab:${l.id}` ? ' · ouvert' : ''}<small>{l.summary}</small></span>
              </button>
            ))}
          </div>
        ))}
        {UPCOMING_LABS.length > 0 && <h3>À venir</h3>}
        {UPCOMING_LABS.map((l) => (
          <button key={l.title} className="item" disabled>
            <span className="ico"><Icon name="lock" /></span>
            <span className="txt">{l.title}<small>Étape {l.step}</small></span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}

export function AboutSheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="À propos" onClose={onClose}>
      <p>Simulateur réseau d'entraînement au TSSR. Tout reste sur votre appareil : aucun compte, aucun serveur, aucune publicité. Fonctionne hors ligne.</p>
      <h3>Étape 1 : bases</h3>
      <ul>
        <li>Routeur, switch L2, laptop en IP fixe</li>
        <li>hostname, interface, ip address, no shutdown, description, do, no, exit, end</li>
        <li>show running-config / startup-config / ip interface brief / arp / mac address-table</li>
        <li>copy running-config startup-config, write memory, reload</li>
        <li>ping et traceroute (IOS), ipconfig, ping, tracert, arp -a (laptop)</li>
        <li>ping et traceroute s'affichent au rythme réel (une réponse par seconde sur le laptop, « . » = 2 s d'attente sur IOS) ; ^C affiche tout de suite la fin du résultat</li>
        <li>ARP, commutation avec apprentissage MAC, routage entre réseaux connectés, TTL</li>
      </ul>
      <h3>Étape 2 : VLAN</h3>
      <ul>
        <li>vlan, name, no vlan ; mode (config-vlan)</li>
        <li>switchport mode access / trunk / dynamic, switchport access vlan, switchport trunk native vlan, switchport trunk allowed vlan</li>
        <li>Sous-interfaces de routeur : interface g0/0.10, encapsulation dot1Q (native) ; mode (config-subif)</li>
        <li>interface vlan N (gestion du switch), show vlan brief, show interfaces trunk</li>
        <li>Étiquettes 802.1Q, VLAN natif, négociation DTP simplifiée, table MAC par VLAN</li>
      </ul>
      <h3>Étape 3 : routage</h3>
      <ul>
        <li>ip route (passerelle, interface de sortie, distance), route par défaut, no ip route</li>
        <li>router ospf, network … area 0, router-id, passive-interface ; mode (config-router)</li>
        <li>show ip route [connected | static | ospf], show ip ospf neighbor, messages %OSPF-5-ADJCHG</li>
        <li>Distances administratives (C 0, S 1, O 110), plus long préfixe, proxy ARP des routeurs</li>
      </ul>
      <h3>Étape 4 : services</h3>
      <ul>
        <li>DHCP sur le routeur : ip dhcp pool (network, default-router, dns-server), ip dhcp excluded-address, show ip dhcp binding / pool ; laptop en DHCP, ipconfig /renew /release /all, adresse APIPA sans serveur</li>
        <li>Relais : ip helper-address</li>
        <li>ACL standard et étendues, numérotées ou nommées (ip access-list), ip access-group in/out, compteurs show access-lists</li>
        <li>NAT statique et PAT : ip nat inside / outside, ip nat inside source static / list … overload, show ip nat translations</li>
        <li>enable secret, username … secret, line con 0 / line vty (password, login, login local, transport input, access-class)</li>
        <li>SSH : ip domain-name, crypto key generate rsa, ip ssh version 2 ; commande ssh sur le laptop</li>
        <li>ip default-gateway sur le switch</li>
      </ul>
      <h3>Étape 5 : pare-feu à états</h3>
      <ul>
        <li>Pare-feu à 3 interfaces : nameif, security-level (inside 100 par défaut, 0 sinon), ip address</li>
        <li>route &lt;interface&gt; &lt;réseau&gt; &lt;masque&gt; &lt;passerelle&gt;</li>
        <li>access-list NOM extended …, access-group NOM in interface …, show access-list (hitcnt)</li>
        <li>object network (host, subnet) avec nat (réel,publié) dynamic interface (PAT) ou static</li>
        <li>Table des connexions : show conn, show xlate, clear conn ; les réponses passent sans règle</li>
        <li>Le pare-feu ne décrémente pas le TTL : il n'apparaît pas dans tracert</li>
      </ul>
      <h3>Poste fixe et serveur</h3>
      <ul>
        <li>Poste fixe : comme le laptop (carte réseau filaire, IP fixe ou DHCP, même terminal), avec un navigateur web</li>
        <li>Serveur : onglet Services avec DHCP (pools : passerelle, DNS, première adresse, masque, nombre de clients), DNS (nom → adresse) et Web (une page)</li>
        <li>Carte réseau : champ Serveur DNS ; terminal : ping et tracert par nom, nslookup nom [serveur]</li>
        <li>Chaque requête DNS (UDP 53) ou web (TCP 80) est un vrai paquet : ACL, NAT et pare-feu s'appliquent, et un blocage est expliqué</li>
      </ul>
      <h3>Point d'accès et Wi-Fi</h3>
      <ul>
        <li>Point d'accès : un port Gi0 et un formulaire (pas de terminal) : SSID, sécurité Ouvert ou WPA2-Personnel avec clé (8 à 63 caractères), VLAN</li>
        <li>VLAN 1 : trames sans étiquette sur le câble (port du switch en accès) ; autre VLAN : trames étiquetées 802.1Q (port du switch en trunk)</li>
        <li>Laptop : Câble ou Wi-Fi dans Carte réseau (une seule configuration IP, sur la carte active) ; la carte Wi-Fi a sa propre adresse MAC</li>
        <li>Réseaux visibles, clé refusée, SSID introuvable : expliqués ; la connexion Wi-Fi est dessinée en pointillé sur le schéma</li>
        <li>Terminal du laptop : netsh wlan show interfaces, netsh wlan show networks ; ipconfig affiche la carte réseau sans fil</li>
      </ul>
      <h3>Limites connues</h3>
      <ul>
        <li>STP simplifié, calculé VLAN par VLAN : un lien qui crée une boucle est bloqué pour ce VLAN, sans élection ni délai.</li>
        <li>VLAN natif différent ou accès face à un trunk : bloqué comme sur un vrai switch, sans messages CDP.</li>
        <li>VLAN 2 à 1001 seulement (pas de plage étendue), pas de VTP, pas d'interface range.</li>
        <li>OSPF simplifié : aire 0 seulement, un processus par routeur, coût 1 par lien, pas de temporisateurs, un seul chemin retenu en cas d'égalité.</li>
        <li>DHCP : les baux n'expirent pas pendant l'utilisation ; pas d'options avancées (lease, domain-name…).</li>
        <li>NAT du routeur : pas de pool (ip nat pool) ni de redirection de port ; les traductions n'expirent pas (clear ip nat translation *).</li>
        <li>enable secret / username secret : empreinte simplifiée, ce n'est pas un vrai chiffrement.</li>
        <li>SSH : le simulateur exige login local et des comptes username ; pas de Telnet.</li>
        <li>traceroute IOS et tracert utilisent ICMP (pas UDP).</li>
        <li>Pare-feu : ICMP est suivi comme une connexion (comme avec « inspect icmp ») ; les connexions n'expirent pas avec le temps : elles sont oubliées dès que la configuration du pare-feu change, ou avec clear conn ; pas de failover, de VPN ni d'administration SSH/ASDM ; access-group in seulement.</li>
        <li>Les commandes IOS non gérées sont signalées comme telles, jamais simulées.</li>
        <li>« Annuler » concerne le schéma (ajout, déplacement, câble, nom, suppression), pas les commandes tapées.</li>
        <li>Les temps de ping sont indicatifs (1 ms par routeur traversé).</li>
        <li>Serveur : DNS avec enregistrements A seulement (pas de recherche inverse, pas de redirection vers d'autres serveurs DNS) ; site web en texte simple, http:// seulement (pas de HTTPS) ; pas de FTP ni de messagerie ; pas de SSH vers un serveur.</li>
        <li>Les routeurs ne font pas de résolution de noms (ping par nom depuis IOS non géré).</li>
        <li>Wi-Fi : pas de portée radio ni de signal (tous les points d'accès sont « à portée »), un seul SSID par point d'accès, pas de WPA3 ni d'entreprise (802.1X), pas de contrôleur Wi-Fi ; le poste fixe et le serveur restent filaires ; avec deux points d'accès au même SSID, le laptop choisit le premier (pas d'itinérance).</li>
      </ul>
    </Sheet>
  );
}
