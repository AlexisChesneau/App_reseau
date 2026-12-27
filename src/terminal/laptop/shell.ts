// Invite de commandes du laptop (style Windows, en français).

import {
  analyze, dnsQuery, hashSecret, ifState, isDnsName, isApipa, isIpv4, macWindows, ping, releaseLaptop, renewLaptop, settle, sshAuth, sshConnect, traceroute,
  type ConsoleLog, type DnsAnswer, type IosDevice, type LaptopDevice, type Network, isHost,
  hostNic, hostWord, securityText, visibleNetworks, wifiStatus, WIFI_IF,
} from '../../engine';
import { diagBlock, diagLines } from '../diag';
import { IosTerminal } from '../ios/ios';
import { trimTrace } from '../trace';
import { err, note, out, TIMING, type OutLine, type Terminal } from '../types';

const COMMANDS: [string, string][] = [
  ['arp', 'arp -a : affiche la table ARP'],
  ['cls', 'Efface l\'écran'],
  ['help', 'Liste des commandes'],
  ['ipconfig', 'ipconfig [/all] : configuration IP'],
  ['ipconfig', 'ipconfig /renew | /release : DHCP'],
  ['netsh', 'netsh wlan show interfaces | networks : Wi-Fi (laptop)'],
  ['nslookup', 'nslookup nom [serveur] : interroge le serveur DNS'],
  ['ping', 'ping [-n nombre] adresse ou nom : teste la connexion'],
  ['ssh', 'ssh -l utilisateur adresse : administration à distance'],
  ['tracert', 'tracert adresse ou nom : affiche le chemin'],
];

/** Nom d'utilisateur Windows utilisé par ssh quand on n'en donne pas. */
const WIN_USER = 'utilisateur';

/** Commandes Windows réelles que le simulateur ne gère pas (on le dit franchement). */
const KNOWN_UNSUPPORTED: Record<string, string> = {
  route: '',
  netstat: '',
  telnet: 'Utilisez ssh.',
  ftp: '',
  hostname: '',
  getmac: 'Utilisez ipconfig /all.',
  pathping: 'Utilisez tracert.',
  nbtstat: '',
};

interface SshPending {
  dev: IosDevice;
  user: string;
  host: string;
  from: string;
  tries: number;
}

export class LaptopTerminal implements Terminal {
  private hist: string[] = [];
  /** Effacement d'écran demandé (cls). */
  onClear?: () => void;
  /** Session SSH ouverte : les commandes partent vers l'équipement distant. */
  private remote?: { term: IosTerminal; host: string };
  private sshLogin?: SshPending;
  /** Question « Are you sure you want to continue connecting » en attente. */
  private hostKey?: { host: string; then: () => OutLine[] };
  /** Empreintes déjà acceptées (fichier known_hosts). */
  private known = new Map<string, string>();

  constructor(private net: Network, private deviceId: string, private onOtherLogs?: (logs: ConsoleLog[]) => void) {}

  get history(): string[] {
    return this.remote?.term.history ?? this.hist;
  }

  secret(): boolean {
    if (this.remote) return this.remote.term.secret();
    return !!this.sshLogin;
  }

  private get dev(): LaptopDevice {
    const d = this.net.devices[this.deviceId];
    if (!d || !isHost(d)) throw new Error('Laptop introuvable');
    return d;
  }

  prompt(): string {
    if (this.remote) return this.remote.term.prompt();
    if (this.sshLogin) return `${this.sshLogin.user}@${this.sshLogin.host}'s password: `;
    if (this.hostKey) return 'Are you sure you want to continue connecting (yes/no/[fingerprint])? ';
    return 'C:\\>';
  }

  submit(raw: string): OutLine[] {
    if (this.remote) {
      const r = this.remote;
      const lines = r.term.submit(raw);
      if (r.term.closed) {
        this.remote = undefined;
        lines.push(out(`Connection to ${r.host} closed.`), out(''));
      }
      return lines;
    }
    if (this.sshLogin) return this.password(raw);
    if (this.hostKey) {
      const hk = this.hostKey;
      this.hostKey = undefined;
      const echo: OutLine = { text: this.prompt() + raw, kind: 'echo' };
      const a = raw.trim().toLowerCase();
      if (a === 'yes') return [{ ...echo, text: 'Are you sure you want to continue connecting (yes/no/[fingerprint])? ' + raw }, out(`Warning: Permanently added '${hk.host}' (RSA) to the list of known hosts.`), ...hk.then()];
      return [{ ...echo, text: 'Are you sure you want to continue connecting (yes/no/[fingerprint])? ' + raw }, out('Host key verification failed.'), out('')];
    }
    const echo: OutLine = { text: this.prompt() + raw, kind: 'echo' };
    const line = raw.trim();
    if (!line) return [echo];
    this.hist.push(line);
    if (this.hist.length > 100) this.hist.shift();
    const [cmd = '', ...args] = line.split(/\s+/);
    const c = cmd.toLowerCase().replace(/\.exe$/, '');
    let res: OutLine[];
    switch (c) {
      case 'ipconfig': res = this.ipconfig(args); break;
      case 'ping': res = this.ping(args); break;
      case 'tracert': res = this.tracert(args); break;
      case 'nslookup': res = this.nslookup(args); break;
      case 'netsh': res = this.netsh(args); break;
      case 'arp': res = this.arp(args); break;
      case 'ssh': return [echo, ...this.ssh(args)];
      case 'help':
      case '?': res = this.helpList(); break;
      case 'cls': this.onClear?.(); return [];
      case 'exit': res = [note('Fermez le terminal avec le bouton ← en haut.')]; break;
      default:
        if (c in KNOWN_UNSUPPORTED) {
          const extra = KNOWN_UNSUPPORTED[c];
          res = [err(`La commande « ${cmd} » existe sous Windows mais n'est pas gérée par le simulateur.${extra ? ' ' + extra : ''}`)];
        } else {
          res = [out(`'${cmd}' n'est pas reconnu en tant que commande interne`), out('ou externe, un programme exécutable ou un fichier de commandes.')];
        }
    }
    return [echo, ...res, out('')];
  }

  private helpList(): OutLine[] {
    return [out('Commandes disponibles :'), ...COMMANDS.map(([n, h]) => out(`  ${n.padEnd(10)}${h}`))];
  }

  private ipconfig(args: string[]): OutLine[] {
    const opts = args.map((a) => a.toLowerCase());
    const other = opts.find((a) => !['/all', '/renew', '/release'].includes(a));
    if (other) return [err(`Option « ${other} » non gérée par le simulateur. Options gérées : /all, /renew, /release.`)];
    const d = this.dev;
    if (opts.includes('/renew') || opts.includes('/release')) {
      if (d.ipConfig.mode !== 'dhcp') {
        return [
          out(''), out('L\'opération a échoué car aucune carte n\'est dans l\'état autorisé pour cette opération.'),
          note('DHCP n\'est pas activé sur cette carte : elle est en IP fixe. Choisissez « DHCP » dans l\'onglet Carte réseau.'),
        ];
      }
      settle(this.net);
      const nic = hostNic(d).name;
      if (ifState(analyze(this.net), d, nic) !== 'up') {
        const w = wifiStatus(this.net, d);
        return [
          out(''), out(`Aucune opération ne peut être effectuée sur ${nic} tant que son média est déconnecté.`),
          ...(w.state !== 'ok' && w.state !== 'off' ? diagBlock(w.diag, undefined, 'Wi-Fi non connecté') : []),
        ];
      }
      if (opts.includes('/release')) {
        releaseLaptop(this.net, this.deviceId);
        return this.ipconfigText(false);
      }
      const r = renewLaptop(this.net, this.deviceId);
      const lines: OutLine[] = [];
      if (!r.lease) {
        lines.push(out(''), out('Une erreur s\'est produite lors du renouvellement de l\'interface Ethernet : impossible de contacter votre serveur DHCP. Le délai d\'attente de la demande est dépassé.'));
      }
      lines.push(...this.ipconfigText(false));
      lines.push(...r.notes.map(note));
      if (r.diag) lines.push(...diagBlock(r.diag, undefined, 'Pas de réponse DHCP'));
      return lines;
    }
    return this.ipconfigText(opts.includes('/all'));
  }

  private ipconfigText(all: boolean): OutLine[] {
    settle(this.net);
    const d = this.dev;
    const nic = hostNic(d);
    const up = ifState(analyze(this.net), d, nic.name) === 'up';
    const c = d.ipConfig;
    const dhcp = c.mode === 'dhcp';
    const lines = ['', 'Configuration IP', ''];
    if (all) lines.push(`   Nom de l'hôte . . . . . . . . . . : ${d.label}`, '');
    lines.push(nic.name === WIFI_IF ? 'Carte réseau sans fil Wi-Fi :' : 'Carte Ethernet Ethernet :', '');
    if (!up) {
      lines.push('   Statut du média. . . . . . . . . . . . : Média déconnecté');
    } else {
      if (all) {
        lines.push(`   Adresse physique . . . . . . . . . . . : ${macWindows(nic.mac).toUpperCase()}`);
        lines.push(`   DHCP activé. . . . . . . . . . . . . . : ${dhcp ? 'Oui' : 'Non'}`);
      }
      if (dhcp && isApipa(c.ip)) lines.push(`   Adresse IPv4 d'autoconfiguration . . . : ${c.ip}(préféré)`);
      else if (c.ip || !dhcp) lines.push(`   Adresse IPv4. . . . . . . . . . . . . .: ${c.ip || '(aucune)'}`);
      if (c.ip || !dhcp) lines.push(`   Masque de sous-réseau. . . . . . . . . : ${c.mask || '(aucun)'}`);
      lines.push(`   Passerelle par défaut. . . . . . . . . : ${c.gateway}`);
      if (all && dhcp && c.dhcpServer) lines.push(`   Serveur DHCP . . . . . . . . . . . . . : ${c.dhcpServer}`);
      if (all && c.dns) lines.push(`   Serveurs DNS. . . . . . . . . . . . .  : ${c.dns}`);
    }
    const res = lines.map(out);
    if (up && dhcp && isApipa(c.ip)) res.push(note('Adresse 169.254.x.x (APIPA) : aucun serveur DHCP n\'a répondu. Tapez ipconfig /renew après avoir corrigé le réseau.'));
    return res;
  }

  // --- Wi-Fi (netsh wlan) --------------------------------------------------------
  private netsh(args: string[]): OutLine[] {
    const a = args.map((x) => x.toLowerCase());
    const d = this.dev;
    const known = a[0] === 'wlan' && a[1] === 'show' && ['interfaces', 'interface', 'networks', 'network'].includes(a[2] ?? '') && a.length === 3;
    if (!known) {
      const connect = a[0] === 'wlan' && a[1] === 'connect';
      return [err(`Cette commande netsh n'est pas gérée par le simulateur. Formes gérées : netsh wlan show interfaces, netsh wlan show networks.${connect ? ' Pour se connecter, utilisez l\'onglet « Carte réseau ».' : ''}`)];
    }
    if (d.kind !== 'laptop' || !d.wifi) {
      return [out('Le service de configuration automatique de réseau sans fil (wlansvc) n\'est pas en cours d\'exécution.'), note(`${d.label} est un ${hostWord(d)} : il n'a pas de carte Wi-Fi (seul le laptop en a une).`)];
    }
    if (!d.wifi.on) {
      return [out('Il n\'y a aucune interface sans fil sur le système.'), note(`${d.label} utilise le câble : sa carte Wi-Fi est désactivée. Onglet Carte réseau, choisissez « Wi-Fi ».`)];
    }
    const colon = (mac: string) => macWindows(mac).toLowerCase().replace(/-/g, ':');
    const auth = (sec: 'open' | 'wpa2') => (sec === 'open' ? 'Ouvrir' : 'WPA2 - Personnel');
    const enc = (sec: 'open' | 'wpa2') => (sec === 'open' ? 'Aucun' : 'CCMP');
    if (a[2]!.startsWith('network')) {
      const nets = visibleNetworks(this.net);
      const lines = [out(''), out('Nom de l\'interface : Wi-Fi'), out(`Il y a actuellement ${nets.length} réseau${nets.length > 1 ? 'x' : ''} visible${nets.length > 1 ? 's' : ''}.`)];
      nets.forEach((n, i) => lines.push(
        out(''), out(`SSID ${i + 1} : ${n.ssid}`),
        out('    Type de réseau          : Infrastructure'),
        out(`    Authentification        : ${auth(n.security)}`),
        out(`    Chiffrement             : ${enc(n.security)}`),
      ));
      if (!nets.length) lines.push(note('Aucun point d\'accès ne diffuse de réseau : configurez un SSID sur un point d\'accès (touchez-le sur le schéma).'));
      return lines;
    }
    const w = wifiStatus(this.net, d);
    const lines = [
      out(''), out('Il existe 1 interface sur le système :'), out(''),
      out('    Nom                    : Wi-Fi'),
      out('    Description            : Carte réseau sans fil (simulée)'),
      out(`    Adresse physique       : ${colon(d.wifi.mac)}`),
      out(`    État                   : ${w.state === 'ok' ? 'connecté' : 'déconnecté'}`),
    ];
    if (w.state === 'ok') {
      lines.push(
        out(`    SSID                   : ${w.ap.wifi.ssid}`),
        out(`    BSSID                  : ${colon(w.ap.ports[0]!.mac)}`),
        out('    Type de réseau         : Infrastructure'),
        out(`    Authentification       : ${auth(w.ap.wifi.security)}`),
        out(`    Chiffrement            : ${enc(w.ap.wifi.security)}`),
        out('    Mode de connexion      : Profil'),
        out(`    Profil                 : ${w.ap.wifi.ssid}`),
        note(`Associé à ${w.ap.label} (${securityText(w.ap.wifi.security)}, VLAN ${w.ap.wifi.vlan}). La portée radio et le signal ne sont pas simulés.`),
      );
    } else if (w.state !== 'off') lines.push(...diagBlock(w.diag, undefined, 'Wi-Fi non connecté'));
    return lines;
  }

  // --- SSH ---------------------------------------------------------------------
  private ssh(args: string[]): OutLine[] {
    let user: string | undefined;
    let target: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '-l') user = args[++i];
      else if (a === '-p') {
        const p = args[++i];
        if (p !== '22') return [err(`Port ${p ?? '?'} : le simulateur ne gère SSH que sur le port 22.`), out('')];
      } else if (a.startsWith('-')) return [err(`Option « ${a} » non gérée par le simulateur. Forme gérée : ssh -l utilisateur adresse (ou ssh utilisateur@adresse).`), out('')];
      else if (!target) target = a;
      else return [err('Les commandes à distance (ssh … commande) ne sont pas gérées : connectez-vous, puis tapez les commandes.'), out('')];
    }
    if (!target || (user !== undefined && !user)) return [out('usage: ssh [-l login_name] [-p port] destination'), out('')];
    const at = target.lastIndexOf('@');
    if (at >= 0) {
      user = target.slice(0, at);
      target = target.slice(at + 1);
    }
    user ??= WIN_USER;
    let ip = target;
    if (!isIpv4(target)) {
      const dns = dnsQuery(this.net, this.deviceId, target);
      if (!dns.ip) return [out(`ssh: Could not resolve hostname ${target.toLowerCase()}: Hôte inconnu.`), ...dnsDiag(dns), out('')];
      ip = dns.ip;
    }
    const host = target;
    const c = sshConnect(this.net, this.deviceId, ip);
    const fail = (msg: string) => [out(msg), ...(c.diag ? diagBlock(c.diag, c.direction, c.direction ? undefined : 'Connexion SSH refusée') : []), out('')];
    switch (c.status) {
      case 'timeout': return fail(`ssh: connect to host ${host} port 22: Connection timed out`);
      case 'refused': return fail(`ssh: connect to host ${host} port 22: Connection refused`);
      case 'general-failure': return fail(`ssh: connect to host ${host} port 22: Network is unreachable`);
      case 'closed': return fail(`Connection closed by ${host} port 22`);
      case 'ok': break;
    }
    const dev = c.device!;
    const login = () => {
      this.sshLogin = { dev, user: user!, host, from: c.seenFrom ?? '', tries: 0 };
      return [] as OutLine[];
    };
    const fp = 'SHA256:' + hashSecret(`${dev.id}|${dev.running.rsaBits}|${dev.running.hostname}`, 'kh').slice(7);
    if (this.known.get(host) === fp) return login();
    const changed = this.known.has(host);
    this.known.set(host, fp);
    if (changed) {
      return [out('@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@'), out('@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @'), out('@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@'),
        note('Les clés RSA de l\'équipement ont été régénérées (ou ce n\'est plus le même équipement) : le simulateur accepte la nouvelle clé.'), ...login()];
    }
    this.hostKey = { host, then: login };
    return [out(`The authenticity of host '${host} (${ip})' can't be established.`), out(`RSA key fingerprint is ${fp}.`)];
  }

  private password(raw: string): OutLine[] {
    const p = this.sshLogin!;
    const echo: OutLine = { text: this.prompt(), kind: 'echo' };
    const auth = sshAuth(p.dev, p.user, raw);
    if (auth.ok) {
      this.sshLogin = undefined;
      const term = new IosTerminal({ net: this.net, deviceId: p.dev.id, onOtherLogs: this.onOtherLogs, vty: { user: p.user, from: p.from, privilege: auth.privilege } });
      this.remote = { term, host: p.host };
      return [echo, out('')];
    }
    p.tries++;
    const why = auth.why && p.tries === 1 ? [note(`Connexion refusée par ${p.dev.label} : ${auth.why}`)] : [];
    if (p.tries < 3) return [echo, out('Permission denied, please try again.'), ...why];
    this.sshLogin = undefined;
    return [echo, out(`${p.user}@${p.host}: Permission denied (password,keyboard-interactive).`), ...why, out('')];
  }

  private ping(args: string[]): OutLine[] {
    let count = 4;
    let target: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a.toLowerCase() === '-n') {
        const n = Number(args[++i]);
        if (!Number.isInteger(n) || n < 1 || n > 20) return [err('Valeur incorrecte pour l\'option -n (1 à 20 dans le simulateur).')];
        count = n;
      } else if (a.startsWith('-') || a.startsWith('/')) {
        return [err(`Option « ${a} » non gérée par le simulateur. Option gérée : -n.`)];
      } else target = a;
    }
    if (!target) return [out('Utilisation : ping [-n nombre] adresse')];
    let shown = target;
    if (!isIpv4(target)) {
      // Comme Windows : le nom est d'abord traduit en adresse par le serveur DNS.
      const dns = dnsQuery(this.net, this.deviceId, target);
      if (!dns.ip) {
        const l = out(`La requête Ping n'a pas pu trouver l'hôte ${target}. Vérifiez le nom et essayez à nouveau.`);
        l.wait = dnsWait(dns);
        return [l, ...dnsDiag(dns)];
      }
      shown = `${dns.name} [${dns.ip}]`;
      target = dns.ip;
    }
    const r = ping(this.net, this.deviceId, target, count);
    const lines: OutLine[] = [out(''), out(`Envoi d'une requête 'Ping'  ${shown} avec 32 octets de données :`)];
    let received = 0;
    const times: number[] = [];
    // Affichage progressif comme sous Windows : une requête par seconde ; une requête
    // sans réponse n'apparaît qu'après le délai d'attente (4 s).
    r.results.forEach((x, i) => {
      const before = lines.length;
      switch (x.status) {
        case 'ok':
          received++;
          times.push(x.hops);
          lines.push(out(`Réponse de ${target} : octets=32 temps${x.hops === 0 ? '<1ms' : `=${x.hops} ms`} TTL=${x.ttl}`));
          break;
        case 'unreachable':
          received++;
          lines.push(out(`Réponse de ${x.from} : Impossible de joindre le réseau de destination.`));
          break;
        case 'ttl-exceeded':
          received++;
          lines.push(out(`Réponse de ${x.from} : TTL expiré lors du transit.`));
          break;
        case 'local-unreachable':
          received++;
          lines.push(out(`Réponse de ${x.from ?? this.dev.ipConfig.ip} : Impossible de joindre l'hôte de destination.`));
          break;
        case 'general-failure':
          lines.push(out('Échec de la transmission. Défaillance générale.'));
          break;
        default:
          lines.push(out('Délai d\'attente de la demande dépassé.'));
      }
      const reply = x.status === 'ok' ? Math.max(1, x.hops) : x.status === 'timeout' ? TIMING.winTimeout
        : x.status === 'local-unreachable' ? TIMING.winArpFail : x.status === 'general-failure' ? 0 : 20;
      const l = lines[before];
      if (l) l.wait = (i > 0 ? TIMING.winInterval : 0) + reply;
    });
    const lost = count - received;
    lines.push(out(''), out(`Statistiques Ping pour ${target}:`));
    lines.push(out(`    Paquets : envoyés = ${count}, reçus = ${received}, perdus = ${lost} (perte ${Math.round((lost / count) * 100)}%),`));
    if (times.length) {
      const avg = Math.round(times.reduce((s, v) => s + v, 0) / times.length);
      lines.push(out('Durée approximative des boucles en millisecondes :'));
      lines.push(out(`    Minimum = ${Math.min(...times)}ms, Maximum = ${Math.max(...times)}ms, Moyenne = ${avg}ms`));
    }
    if (received > r.success) lines.push(note('Info : Windows compte les messages d\'erreur comme « reçus » : seules les lignes « octets=32 » sont de vraies réponses.'));
    lines.push(...diagLines(r.results));
    return lines;
  }

  private tracert(args: string[]): OutLine[] {
    let target = args.find((a) => !a.startsWith('-'));
    const opt = args.find((a) => a.startsWith('-'));
    if (opt) return [err(`Option « ${opt} » non gérée par le simulateur.`)];
    if (!target) return [out('Utilisation : tracert adresse')];
    let shown = target;
    if (!isIpv4(target)) {
      const dns = dnsQuery(this.net, this.deviceId, target);
      if (!dns.ip) {
        const l = out(`Impossible de résoudre le nom système cible ${target}.`);
        l.wait = dnsWait(dns);
        return [l, ...dnsDiag(dns)];
      }
      shown = `${dns.name} [${dns.ip}]`;
      target = dns.ip;
    }
    const { hops, cut } = trimTrace(traceroute(this.net, this.deviceId, target));
    const lines: OutLine[] = [out(''), out(`Détermination de l'itinéraire vers ${shown} avec un maximum de 30 sauts.`), out('')];
    const cell = (p: { status: string; hops: number }) =>
      p.status === 'ok' || p.status === 'ttl-exceeded' || p.status === 'unreachable'
        ? (p.hops === 0 ? '<1 ms' : `${p.hops} ms`).padStart(6) + '  '
        : '     *  ';
    for (const h of hops) {
      const gf = h.probes.find((p) => p.status === 'general-failure' || p.status === 'local-unreachable');
      if (gf) {
        const l = out(gf.status === 'general-failure' ? 'Échec de la transmission. Défaillance générale.' : `  ${String(h.ttl).padStart(2)}  ${gf.from ?? this.dev.ipConfig.ip}  rapports : Impossible de joindre l'hôte de destination.`);
        l.wait = gf.status === 'general-failure' ? 0 : TIMING.winArpFail;
        lines.push(l);
        break;
      }
      const from = h.probes.find((p) => p.from)?.from;
      const unreach = h.probes.some((p) => p.status === 'unreachable');
      const tail = from ? (unreach ? `${from} rapports : Impossible de joindre le réseau de destination.` : from) : 'Délai d\'attente de la demande dépassé.';
      const cells = h.probes.map(cell);
      const l = out(`  ${String(h.ttl).padStart(2)}  ${cells.join('')}${tail}`);
      // Comme sous Windows : chaque sonde s'affiche à son retour, « * » après 4 s d'attente.
      l.steps = [...cells.map((c): [number, number] => [c.length, c.includes('*') ? TIMING.winTimeout : 80]), [tail.length, 0]];
      lines.push(l);
    }
    if (cut) lines.push(note(`Arrêt après ${hops.length} sauts : les sauts suivants (jusqu'à 30) ne répondraient pas non plus.`));
    lines.push(out(''), out('Itinéraire déterminé.'));
    const last = hops[hops.length - 1];
    if (last && !last.probes.some((p) => p.status === 'ok')) lines.push(...diagLines(last.probes));
    return lines;
  }

  // --- DNS ---------------------------------------------------------------------
  private nslookup(args: string[]): OutLine[] {
    const opt = args.find((a) => a.startsWith('-'));
    if (opt) return [err(`Option « ${opt} » non gérée par le simulateur. Forme gérée : nslookup nom [serveur].`)];
    const [name, server, extra] = args;
    if (!name) return [err('Le mode interactif de nslookup n\'est pas géré par le simulateur : tapez nslookup <nom> [serveur].')];
    if (extra) return [out('Utilisation : nslookup nom [serveur]')];
    if (isIpv4(name)) return [err('La recherche inverse (adresse → nom) n\'est pas gérée par le simulateur : nslookup <nom>.')];
    if (server && !isIpv4(server)) return [err('Indiquez le serveur DNS par son adresse IP (nslookup nom 192.168.1.10).')];
    if (!isDnsName(name)) return [out(`*** UnKnown ne parvient pas à trouver ${name} : Nom non valide`)];
    const a = dnsQuery(this.net, this.deviceId, name, server);
    if (a.status === 'no-server') {
      return [out('*** Le serveur par défaut n\'est pas disponible : aucun serveur DNS configuré.'), ...dnsDiag(a)];
    }
    const head = [out('Serveur :   UnKnown'), out(`Address:  ${a.server}`), out('')];
    if (a.status === 'ok') {
      const lines = [...head, out(`Nom :    ${a.name}`), out(`Address:  ${a.ip}`)];
      lines[0]!.wait = 30;
      return lines;
    }
    if (a.status === 'nxdomain') return [...head, out(`*** UnKnown ne parvient pas à trouver ${a.name} : Non-existent domain`), ...dnsDiag(a)];
    // Pas de réponse : nslookup attend 2 s par essai.
    const t1 = out('DNS request timed out.');
    t1.wait = 2000;
    const t2 = out('DNS request timed out.');
    t2.wait = 2000;
    return [t1, out('    timeout was 2 seconds.'), ...head, t2, out('    timeout was 2 seconds.'), out(`*** Le délai de la requête vers UnKnown a expiré`), ...dnsDiag(a)];
  }

  private arp(args: string[]): OutLine[] {
    const a = args[0]?.toLowerCase();
    if (a !== '-a' && a !== '-g') {
      if (a === '-d' || a === '-s') return [err(`Option « ${args[0]} » non gérée par le simulateur. Option gérée : arp -a.`)];
      return [out('Utilisation : arp -a')];
    }
    settle(this.net);
    const d = this.dev;
    if (!d.arp.length) return [out('Aucune entrée ARP trouvée.')];
    return [
      out(''),
      out(`Interface : ${d.ipConfig.ip || '0.0.0.0'} --- 0x3`),
      out('  Adresse Internet      Adresse physique      Type'),
      ...d.arp.map((e) => out(`  ${e.ip.padEnd(22)}${macWindows(e.mac).padEnd(22)}dynamique`)),
    ];
  }

  help(line: string): { lines: OutLine[]; keep: string } {
    if (this.remote) return this.remote.term.help(line);
    if (this.sshLogin || this.hostKey) return { lines: [], keep: line };
    return { lines: [{ text: this.prompt() + line + '?', kind: 'echo' }, ...this.helpList()], keep: line };
  }

  complete(line: string): string {
    if (this.remote) return this.remote.term.complete(line);
    if (line.includes(' ') || this.sshLogin || this.hostKey) return line;
    const m = [...new Set(COMMANDS.map(([n]) => n))].filter((n) => n.startsWith(line.toLowerCase()));
    return m.length === 1 ? m[0] + ' ' : line;
  }

  ctrlZ(line: string): OutLine[] {
    if (this.remote) return this.remote.term.ctrlZ(line);
    return [{ text: this.prompt() + line + '^Z', kind: 'echo' }];
  }

  ctrlC(line: string): OutLine[] {
    if (this.remote) return this.remote.term.ctrlC(line);
    if (this.sshLogin || this.hostKey) {
      const echo: OutLine = { text: this.prompt() + '^C', kind: 'echo' };
      this.sshLogin = undefined;
      this.hostKey = undefined;
      return [echo, out('')];
    }
    return [{ text: this.prompt() + line + '^C', kind: 'echo' }];
  }
}

/** Explication d'un échec de résolution DNS. */
function dnsDiag(a: DnsAnswer): OutLine[] {
  return a.diag ? diagBlock(a.diag, a.direction, a.direction ? undefined : 'Nom introuvable') : [];
}

/** Temps avant le message d'échec : immédiat sans serveur, sinon le temps de la requête (ou du délai d'attente). */
function dnsWait(a: DnsAnswer): number | undefined {
  if (a.status === 'no-server') return undefined;
  return a.status === 'nxdomain' || a.status === 'refused' ? 50 : 2000;
}
