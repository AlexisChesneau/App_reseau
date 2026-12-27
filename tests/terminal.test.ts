import { describe, expect, it } from 'vitest';
import { createDevice, type RouterDevice, type SwitchDevice } from '../src/engine';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';
import { lan, net0 } from './helpers';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function router() {
  const net = net0();
  const r = createDevice(net, 'router', 0, 0, { id: 'R', label: 'R' }) as RouterDevice;
  const t = new IosTerminal({ net, deviceId: 'R' });
  const run = (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
  return { net, r, t, run };
}

describe('modes IOS', () => {
  it('enchaîne les modes et les invites', () => {
    const { t, run } = router();
    expect(t.prompt()).toBe('Router>');
    run('enable');
    expect(t.prompt()).toBe('Router#');
    expect(run('configure terminal')).toContain('Enter configuration commands');
    expect(t.prompt()).toBe('Router(config)#');
    run('interface g0/0');
    expect(t.prompt()).toBe('Router(config-if)#');
    run('exit');
    expect(t.prompt()).toBe('Router(config)#');
    run('int gigabitEthernet 0/1');
    expect(t.prompt()).toBe('Router(config-if)#');
    expect(run('end')).toContain('%SYS-5-CONFIG_I');
    expect(t.prompt()).toBe('Router#');
    run('disable');
    expect(t.prompt()).toBe('Router>');
  });

  it('abréviations : en, conf t, sh ip int br', () => {
    const { t, run } = router();
    run('en', 'conf t');
    expect(t.prompt()).toBe('Router(config)#');
    run('end');
    expect(run('sh ip int br')).toContain('GigabitEthernet0/0     unassigned      YES unset  administratively down down');
  });

  it('erreurs : invalide (avec ^), incomplète, ambiguë, inconnue', () => {
    const { run } = router();
    run('enable');
    const inv = run('show ipp');
    expect(inv).toContain('% Invalid input detected at \'^\' marker.');
    expect(inv.split('\n')[1]).toBe(' '.repeat('Router#show '.length) + '^');
    expect(run('show')).toContain('% Incomplete command.');
    run('conf t');
    expect(run('s')).toContain('% Ambiguous command:  "s"'); // ? pas ambigu en config... vérifié plus bas
    run('end');
    expect(run('blabla')).toContain('% Unknown command or computer name');
  });

  it('configure terminal refusé en mode utilisateur', () => {
    const { run } = router();
    expect(run('configure terminal')).toContain('% Invalid input');
  });

  it('commande réelle non gérée : le dire clairement', () => {
    const { run } = router();
    run('enable');
    expect(run('show version')).toContain('non gérée par ce simulateur');
    run('conf t');
    expect(run('ip nat pool PUB 203.0.113.10 203.0.113.20 netmask 255.255.255.0')).toContain('NAT dynamique avec pool non gérée');
    expect(run('vlan 10')).toContain('% Invalid input'); // pas de base VLAN sur un routeur
    expect(run('banner motd #x#')).toContain('non gérée par ce simulateur');
  });

  it('hostname, ip address, no shutdown, description et messages console', () => {
    const { r, t, run } = router();
    run('en', 'conf t', 'hostname R1');
    expect(t.prompt()).toBe('R1(config)#');
    run('int g0/0', 'ip address 192.168.10.1 255.255.255.0', 'description Vers le LAN');
    const out = run('no shutdown');
    // Pas de câble : le port s'allume mais reste "down".
    expect(out).toContain('%LINK-3-UPDOWN: Interface GigabitEthernet0/0, changed state to down');
    const c = r.running.interfaces['GigabitEthernet0/0']!;
    expect(c).toEqual({ shutdown: false, ip: { ip: '192.168.10.1', mask: '255.255.255.0' }, description: 'Vers le LAN' });
    expect(run('no description', 'shutdown')).toContain('administratively down');
    expect(c.description).toBeUndefined();
  });

  it('contrôle des adresses : masque, adresse réseau, chevauchement', () => {
    const { run } = router();
    run('en', 'conf t', 'int g0/0');
    expect(run('ip address 192.168.1.1 255.0.255.0')).toContain('Bad mask 0xFF00FF00 for address 192.168.1.1');
    expect(run('ip address 192.168.1.0 255.255.255.0')).toContain('Bad mask 0xFFFFFF00');
    expect(run('ip address 127.0.0.1 255.0.0.0')).toContain('Not a valid host address');
    run('ip address 192.168.1.1 255.255.255.0', 'int g0/1');
    expect(run('ip address 192.168.1.2 255.255.255.0')).toContain('% 192.168.1.0 overlaps with GigabitEthernet0/0');
  });

  it('commande globale tapée depuis une interface : exécutée, retour en (config)', () => {
    const { t, run } = router();
    run('en', 'conf t', 'int g0/0', 'hostname Paris');
    expect(t.prompt()).toBe('Paris(config)#');
  });

  it('do : commandes du mode privilégié depuis la configuration', () => {
    const { t, run } = router();
    run('en', 'conf t', 'int g0/0');
    expect(run('do sh ip int br')).toContain('Interface              IP-Address');
    expect(t.prompt()).toBe('Router(config-if)#');
    expect(run('do conf t')).toContain('% Invalid input');
  });

  it('no hostname remet le nom par défaut', () => {
    const { t, run } = router();
    run('en', 'conf t', 'hostname X', 'no hostname');
    expect(t.prompt()).toBe('Router(config)#');
  });

  it('hostname invalide', () => {
    const { run } = router();
    run('en', 'conf t');
    expect(run('hostname 1abc')).toContain('illegal characters');
  });
});

describe('aide ? et Tab', () => {
  it('? liste les commandes du mode avec leur aide', () => {
    const { t, run } = router();
    run('en');
    const h = text(t.help('show ').lines);
    expect(h).toContain('running-config');
    expect(h).toContain('Current operating configuration');
    expect(h).not.toContain('route'); // non gérée : pas proposée
    expect(text(t.help('sh').lines)).toContain('show');
    expect(text(t.help('show running-config ').lines)).toContain('<cr>');
    expect(t.help('co').keep).toBe('co');
  });

  it('? sur un paramètre', () => {
    const { t, run } = router();
    run('en', 'conf t', 'int g0/0');
    expect(text(t.help('ip address ').lines)).toContain('A.B.C.D');
    expect(text(t.help('').lines)).toContain('shutdown');
    run('exit');
    expect(text(t.help('interface ').lines)).toContain('GigabitEthernet');
  });

  it('Tab complète un mot unique, ne fait rien si ambigu', () => {
    const { t, run } = router();
    expect(t.complete('ena')).toBe('enable ');
    run('en');
    expect(t.complete('sh')).toBe('show ');
    expect(t.complete('show run')).toBe('show running-config ');
    expect(t.complete('co')).toBe('co'); // configure / copy
    run('conf t');
    expect(t.complete('int g0/0')).toBe('int GigabitEthernet0/0');
  });

  it('Ctrl+Z et Ctrl+C sortent de la configuration', () => {
    const { t, run } = router();
    run('en', 'conf t', 'int g0/0');
    expect(text(t.ctrlZ(''))).toContain('^Z');
    expect(t.prompt()).toBe('Router#');
    run('conf t');
    t.ctrlC('hostn');
    expect(t.prompt()).toBe('Router#');
  });

  it('historique', () => {
    const { t, run } = router();
    run('en', 'show arp', '');
    expect(t.history).toEqual(['en', 'show arp']);
  });
});

describe('enregistrement et redémarrage', () => {
  it('copy run start puis reload : la config reste', () => {
    const { t, run } = router();
    run('en', 'conf t', 'hostname R1', 'end');
    expect(run('copy running-config startup-config')).toContain('');
    expect(t.prompt()).toBe('Destination filename [startup-config]? ');
    expect(run('')).toContain('[OK]');
    expect(run('show startup-config')).toContain('hostname R1');
    run('reload');
    expect(t.prompt()).toBe('Proceed with reload? [confirm]');
    expect(run('')).toContain('rechargée depuis la startup-config');
    expect(t.prompt()).toBe('R1>');
  });

  it('reload sans enregistrer : la running-config est perdue', () => {
    const { t, run } = router();
    run('en', 'conf t', 'hostname R1', 'end', 'reload');
    expect(t.prompt()).toBe('System configuration has been modified. Save? [yes/no]: ');
    run('no');
    run('');
    expect(t.prompt()).toBe('Router>');
  });

  it('reload en répondant yes enregistre', () => {
    const { t, run } = router();
    run('en', 'conf t', 'hostname R2', 'end', 'reload', 'yes', '');
    expect(t.prompt()).toBe('R2>');
  });

  it('show running-config au format IOS', () => {
    const { run } = router();
    run('en', 'conf t', 'int g0/0', 'ip add 10.0.0.1 255.255.255.252', 'no sh', 'end');
    const s = run('show running-config');
    expect(s).toContain('Building configuration...');
    expect(s).toMatch(/Current configuration : \d+ bytes/);
    expect(s).toContain('interface GigabitEthernet0/0\n ip address 10.0.0.1 255.255.255.252\n!');
    expect(s).toContain('interface GigabitEthernet0/1\n no ip address\n shutdown');
    expect(run('show startup-config')).toContain('startup-config is not present');
    expect(run('write memory')).toContain('[OK]');
  });
});

describe('ping et traceroute depuis IOS', () => {
  it('premier paquet perdu pour l\'ARP (.!!!!), puis 100 %', () => {
    const { net } = lan();
    const t = new IosTerminal({ net, deviceId: 'R1' });
    const a = text(t.submit('ping 192.168.10.11'));
    expect(a).toContain('.!!!!');
    expect(a).toContain('Success rate is 80 percent (4/5)');
    expect(a).toContain('résolution ARP');
    expect(text(t.submit('ping 192.168.10.11'))).toContain('!!!!!');
  });

  it('ping en échec avec explication', () => {
    const { net } = lan();
    const t = new IosTerminal({ net, deviceId: 'R1' });
    const a = text(t.submit('ping 172.16.1.1'));
    expect(a).toContain('.....');
    expect(a).toContain('Success rate is 0 percent (0/5)');
    expect(a).toContain('Raison :');
    expect(a).toContain('Indice :');
    expect(text(t.submit('ping abc'))).toContain('% Unrecognized host');
  });

  it('traceroute', () => {
    const { net } = lan();
    const t = new IosTerminal({ net, deviceId: 'R1' });
    t.submit('ping 192.168.20.10');
    const a = text(t.submit('traceroute 192.168.20.10'));
    expect(a).toContain('Tracing the route to 192.168.20.10');
    expect(a).toMatch(/ {2} 1 192\.168\.20\.10 0 msec 0 msec 0 msec/);
  });

  it('show arp et show ip interface brief', () => {
    const { net } = lan();
    const t = new IosTerminal({ net, deviceId: 'R1' });
    t.submit('ping 192.168.10.11');
    const a = text(t.submit('show arp'));
    expect(a).toMatch(/Internet {2}192\.168\.10\.1 +- {3}\S+ +ARPA {3}GigabitEthernet0\/0/);
    expect(a).toMatch(/Internet {2}192\.168\.10\.11 +0/);
    expect(text(t.submit('show ip interface brief'))).toMatch(/GigabitEthernet0\/0 +192\.168\.10\.1 +YES manual up +up/);
  });

  it('messages console envoyés à l\'équipement d\'en face', () => {
    const { net } = lan();
    const got: string[] = [];
    const t = new IosTerminal({ net, deviceId: 'R1', onOtherLogs: (l) => got.push(...l.flatMap((x) => x.lines)) });
    t.submit('en');
    t.submit('conf t');
    t.submit('int g0/0');
    t.submit('shutdown');
    expect(got.join('\n')).toContain('Line protocol on Interface GigabitEthernet0/1, changed state to down');
  });
});

describe('switch', () => {
  it('table MAC, Vlan1, pas d\'ip address sur un port physique', () => {
    const { net, sw } = lan();
    const t = new IosTerminal({ net, deviceId: 'SW1' });
    const run = (...c: string[]) => c.map((x) => text(t.submit(x))).join('\n');
    expect(t.prompt()).toBe('Switch>');
    run('en', 'conf t', 'int fa0/1');
    expect(run('ip address 1.1.1.1 255.0.0.0')).toContain('% Invalid input');
    expect(run('switchport mode access')).not.toContain('%');
    run('int vlan 1', 'ip address 192.168.10.2 255.255.255.0');
    expect(run('no shutdown')).toContain('Interface Vlan1, changed state to up');
    run('end');
    expect(run('ping 192.168.10.11')).toContain('!!!!');
    const mac = run('show mac address-table');
    expect(mac).toContain('DYNAMIC     Fa0/1');
    expect((sw as SwitchDevice).macTable.length).toBeGreaterThan(0);
    expect(run('show running-config')).toContain('interface Vlan1\n ip address 192.168.10.2 255.255.255.0\n!');
    run('conf t', 'int vlan 10');
    expect(t.prompt()).toBe('Switch(config-if)#');
  });

  it('show mac address-table refusé sur un routeur', () => {
    const { net } = lan();
    const t = new IosTerminal({ net, deviceId: 'R1' });
    expect(text(t.submit('show mac address-table'))).toContain('% Invalid input');
  });
});

describe('laptop', () => {
  it('ipconfig, ping, arp -a, tracert', () => {
    const { net } = lan();
    const t = new LaptopTerminal(net, 'PC1');
    expect(text(t.submit('ipconfig'))).toContain('Adresse IPv4. . . . . . . . . . . . . .: 192.168.10.11');
    expect(text(t.submit('ipconfig /all'))).toContain('Adresse physique');
    const p = text(t.submit('ping 192.168.10.12'));
    expect(p).toContain('Réponse de 192.168.10.12 : octets=32 temps<1ms TTL=128');
    expect(p).toContain('envoyés = 4, reçus = 4, perdus = 0 (perte 0%)');
    expect(text(t.submit('arp -a'))).toMatch(/192\.168\.10\.12 +\S+-\S+ +dynamique/);
    t.submit('ping -n 1 192.168.20.10');
    const tr = text(t.submit('tracert 192.168.20.10'));
    expect(tr).toMatch(/1 +<1 ms +<1 ms +<1 ms {2}192\.168\.10\.1/);
    expect(tr).toMatch(/2 +1 ms +1 ms +1 ms {2}192\.168\.20\.10/);
  });

  it('commandes inconnues et non gérées', () => {
    const { net } = lan();
    const t = new LaptopTerminal(net, 'PC1');
    expect(text(t.submit('toto'))).toContain('n\'est pas reconnu en tant que commande interne');
    expect(text(t.submit('netsh interface'))).toContain('n\'est pas gérée par le simulateur');
    expect(text(t.submit('ipconfig /renew'))).toContain('DHCP n\'est pas activé');
    expect(t.complete('ipc')).toBe('ipconfig ');
  });

  it('ping vers un réseau sans route : message et diagnostic', () => {
    const { net } = lan();
    const t = new LaptopTerminal(net, 'PC1');
    const p = text(t.submit('ping 10.9.9.9'));
    expect(p).toContain('Réponse de 192.168.10.1 : Impossible de joindre le réseau de destination.');
    expect(p).toContain('Raison : R1 n\'a aucune route vers 10.9.9.9');
  });

  it('câble débranché', () => {
    const net = net0();
    createDevice(net, 'laptop', 0, 0, { id: 'P', label: 'P' });
    const t = new LaptopTerminal(net, 'P');
    expect(text(t.submit('ipconfig'))).toContain('Média déconnecté');
  });
});

describe('ping au rythme réel (affichage progressif)', () => {
  it('laptop vers un autre réseau : 1er perdu après 4 s (ARP du routeur), puis une réponse par seconde', () => {
    const { net } = lan();
    const lines = new LaptopTerminal(net, 'PC1').submit('ping 192.168.20.10');
    const probes = lines.filter((l) => /^(Réponse de|Délai d'attente)/.test(l.text));
    expect(probes).toHaveLength(4);
    expect(probes[0]!.text).toBe('Délai d\'attente de la demande dépassé.');
    expect(probes[0]!.wait).toBe(4000);
    for (const p of probes.slice(1)) {
      expect(p.text).toMatch(/^Réponse de 192\.168\.20\.10 : octets=32/);
      expect(p.wait).toBeGreaterThanOrEqual(1000);
      expect(p.wait).toBeLessThan(1100);
    }
    // Le reste (en-tête, statistiques) n'attend pas.
    expect(lines.filter((l) => l.wait).length).toBe(4);
    expect(lines.find((l) => l.text.startsWith('Statistiques'))!.wait).toBeUndefined();
  });

  it('IOS : « .!!!! » apparaît caractère par caractère (« . » = 2 s, « ! » rapide)', () => {
    const { net } = lan();
    const t = new IosTerminal({ net, deviceId: 'R1' });
    const marks = t.submit('ping 192.168.10.11').find((l) => l.text === '.!!!!');
    expect(marks?.steps).toEqual([[1, 2000], [1, 150], [1, 150], [1, 150], [1, 150]]);
  });

  it('tracert : chaque sonde s\'affiche à son retour, « * » après 4 s', () => {
    const { net } = lan();
    const lines = new LaptopTerminal(net, 'PC1').submit('tracert 192.168.20.10');
    const hops = lines.filter((l) => l.steps);
    expect(hops.length).toBeGreaterThan(0);
    for (const h of hops) {
      const hidden = h.steps!.reduce((s, [n]) => s + n, 0);
      expect(h.text.slice(0, h.text.length - hidden)).toMatch(/^ {2}[ \d]\d {2}$/);
    }
    expect(hops.some((h) => h.steps!.some(([, w]) => w === 4000))).toBe(true); // 1re sonde perdue (ARP)
  });
});
