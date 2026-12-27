// Étape 4 : DHCP (serveur et relais), ACL standard et étendues, NAT statique et PAT, enable secret, SSH.

import { describe, expect, it } from 'vitest';
import {
  addLink, createDevice, echo, emptyNetwork, ping, reloadDevice, renderConfig, saveConfig, type IosDevice, type LaptopDevice, type Network,
} from '../src/engine';
import { solvedAgencesStatic } from '../src/labs/routing';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function cli(net: Network, id: string) {
  const t = new IosTerminal({ net, deviceId: id });
  const run = (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
  return { t, run };
}

function pc(net: Network, id: string) {
  const t = new LaptopTerminal(net, id);
  const run = (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
  return { t, run };
}

function pingOk(net: Network, from: string, to: string) {
  let r = echo(net, from, to);
  for (let i = 0; i < 3 && r.status !== 'ok'; i++) r = echo(net, from, to);
  return r;
}

const laptopOf = (net: Network, id: string) => net.devices[id] as LaptopDevice;
const toDhcp = (net: Network, id: string) => { laptopOf(net, id).ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' }; };

describe('DHCP', () => {
  it('pool sur le routeur passerelle : le laptop obtient adresse, masque, passerelle et DNS', () => {
    const net = solvedAgencesStatic();
    const { run } = cli(net, 'R1');
    run('en', 'conf t', 'ip dhcp excluded-address 192.168.10.1 192.168.10.10', 'ip dhcp pool LAN10');
    expect(run('network 192.168.10.0 255.255.255.0')).not.toContain('%');
    run('default-router 192.168.10.1', 'dns-server 8.8.8.8', 'end');
    toDhcp(net, 'PC1');
    const out = pc(net, 'PC1').run('ipconfig /renew', 'ipconfig /all');
    expect(out).toContain('Adresse IPv4. . . . . . . . . . . . . .: 192.168.10.11');
    expect(out).toContain('Passerelle par défaut. . . . . . . . . : 192.168.10.1');
    expect(out).toContain('Serveur DHCP . . . . . . . . . . . . . : 192.168.10.1');
    expect(out).toContain('8.8.8.8');
    expect(pingOk(net, 'PC1', '192.168.30.11').status).toBe('ok');
    const b = run('en', 'show ip dhcp binding');
    expect(b).toMatch(/192\.168\.10\.11 +01\S+ +\w{3} \d\d \d{4} \d\d:\d\d [AP]M +Automatic/);
    expect(run('show ip dhcp pool')).toContain('Leased addresses               : 1');
    const cfg = run('show run');
    expect(cfg).toContain('ip dhcp excluded-address 192.168.10.1 192.168.10.10');
    expect(cfg).toContain('ip dhcp pool LAN10\n network 192.168.10.0 255.255.255.0\n default-router 192.168.10.1\n dns-server 8.8.8.8');
  });

  it('les adresses déjà utilisées et les exclusions sont sautées ; le même client garde son adresse', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R1').run('en', 'conf t', 'ip dhcp excluded-address 192.168.20.1', 'ip dhcp pool LAN20', 'network 192.168.20.0 /24', 'default-router 192.168.20.1', 'end');
    // PC2 est en IP fixe 192.168.20.11 : un autre client ne doit pas recevoir cette adresse.
    const pc4 = createDevice(net, 'laptop', 0, 0, { id: 'PC4', label: 'PC4' }) as LaptopDevice;
    const r = addLink(net, { device: 'PC4', port: 'Ethernet' }, { device: 'SW1', port: 'FastEthernet0/3' });
    expect(typeof r).not.toBe('string');
    cli(net, 'SW1').run('en', 'conf t', 'int f0/3', 'switchport mode access', 'switchport access vlan 20', 'end');
    toDhcp(net, 'PC4');
    pc(net, 'PC4').run('ipconfig /renew');
    expect(pc4.ipConfig.ip).toBe('192.168.20.2');
    pc(net, 'PC4').run('ipconfig /renew');
    expect(pc4.ipConfig.ip).toBe('192.168.20.2');
    // /release rend le bail
    pc(net, 'PC4').run('ipconfig /release');
    expect(pc4.ipConfig.ip).toBe('');
    expect(cli(net, 'R1').run('en', 'show ip dhcp binding')).not.toContain('192.168.20.2');
  });

  it('aucun pool pour ce réseau : APIPA 169.254.x.x et explication', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R1').run('en', 'conf t', 'ip dhcp pool LAN20', 'network 192.168.30.0 255.255.255.0', 'end');
    toDhcp(net, 'PC1');
    const out = pc(net, 'PC1').run('ipconfig /renew');
    expect(out).toContain('impossible de contacter votre serveur DHCP');
    expect(out).toMatch(/Adresse IPv4 d'autoconfiguration . . . : 169\.254\.\d+\.\d+/);
    expect(out).toContain('ni pool DHCP pour ce réseau, ni ip helper-address');
    expect(out).toContain('LAN20 = 192.168.30.0/24');
  });

  it('pool sans default-router : bail obtenu mais pas de passerelle (et le simulateur le signale)', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R1').run('en', 'conf t', 'ip dhcp pool LAN10', 'network 192.168.10.0 255.255.255.0', 'end');
    toDhcp(net, 'PC1');
    const out = pc(net, 'PC1').run('ipconfig /renew');
    expect(out).toContain('ne donne pas de passerelle');
    expect(laptopOf(net, 'PC1').ipConfig.gateway).toBe('');
  });

  it('relais : ip helper-address vers un serveur distant ; la réponse doit pouvoir revenir', () => {
    const net = solvedAgencesStatic();
    // Le serveur DHCP est R2 ; il sert le VLAN 10 de l'agence A à travers le relais R1.
    cli(net, 'R2').run('en', 'conf t', 'no ip route 0.0.0.0 0.0.0.0 10.0.0.1', 'ip dhcp pool AGENCE-A-10', 'network 192.168.10.0 255.255.255.0', 'default-router 192.168.10.1', 'end');
    cli(net, 'R1').run('en', 'conf t', 'int g0/0.10', 'ip helper-address 10.0.0.2', 'end');
    toDhcp(net, 'PC1');
    let out = pc(net, 'PC1').run('ipconfig /renew');
    expect(out).toContain('sa réponse ne revient pas jusqu\'au relais R1');
    expect(out).toContain('R2 n\'a aucune route vers 192.168.10.1');
    cli(net, 'R2').run('en', 'conf t', 'ip route 192.168.0.0 255.255.0.0 10.0.0.1', 'end');
    out = pc(net, 'PC1').run('ipconfig /renew', 'ipconfig /all');
    expect(laptopOf(net, 'PC1').ipConfig.ip).toBe('192.168.10.2');
    expect(out).toContain('Serveur DHCP . . . . . . . . . . . . . : 10.0.0.2');
    expect(cli(net, 'R1').run('en', 'Class1', 'show run')).toContain(' ip helper-address 10.0.0.2');
  });

  it('relais vers un serveur qui n\'a pas de pool pour ce réseau', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R2').run('en', 'conf t', 'ip dhcp pool B', 'network 192.168.30.0 255.255.255.0', 'end');
    cli(net, 'R1').run('en', 'conf t', 'int g0/0.10', 'ip helper-address 10.0.0.2', 'end');
    toDhcp(net, 'PC1');
    expect(pc(net, 'PC1').run('ipconfig /renew')).toContain('aucun de ses pools ne couvre 192.168.10.1');
  });

  it('IP fixe : /renew refusé ; câble débranché', () => {
    const net = solvedAgencesStatic();
    expect(pc(net, 'PC1').run('ipconfig /renew')).toContain('DHCP n\'est pas activé sur cette carte');
  });

  it('une ACL en entrée qui ne laisse pas passer le DHCP bloque la demande', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R1').run('en', 'conf t', 'ip dhcp pool LAN10', 'network 192.168.10.0 255.255.255.0', 'default-router 192.168.10.1',
      'access-list 10 permit 192.168.10.0 0.0.0.255', 'int g0/0.10', 'ip access-group 10 in', 'end');
    toDhcp(net, 'PC1');
    expect(pc(net, 'PC1').run('ipconfig /renew')).toContain('bloquée par l\'ACL 10');
  });
});

describe('ACL', () => {
  it('standard : refuse le VLAN 20 vers l\'agence B, laisse passer le VLAN 10 ; compteurs', () => {
    const net = solvedAgencesStatic();
    const { run } = cli(net, 'R2');
    run('en', 'conf t', 'access-list 1 deny 192.168.20.0 0.0.0.255', 'access-list 1 permit any', 'int g0/0', 'ip access-group 1 out', 'end');
    expect(pingOk(net, 'PC1', '192.168.30.11').status).toBe('ok');
    const r = pingOk(net, 'PC2', '192.168.30.11');
    expect(r.status).toBe('unreachable');
    expect(r.prohibited).toBe(true);
    expect(r.diag?.reason).toContain('ACL 1 appliquée en out sur Gi0/0, la ligne « 10 deny 192.168.20.0 0.0.0.255 »');
    const acl = run('show access-lists');
    expect(acl).toContain('Standard IP access list 1');
    expect(acl).toMatch(/10 deny {3}192\.168\.20\.0, wildcard bits 0\.0\.0\.255 \(\d+ match(es)?\)/);
    expect(acl).toMatch(/20 permit any \(\d+ match/);
    expect(run('show run')).toContain('access-list 1 deny 192.168.20.0 0.0.0.255\naccess-list 1 permit any');
    expect(run('show run')).toContain(' ip access-group 1 out');
    run('clear access-list counters');
    expect(run('show access-lists')).not.toContain('match');
  });

  it('ping IOS refusé par une ACL : U.U.U (limitation de débit des messages ICMP)', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R2').run('en', 'conf t', 'access-list 5 deny any', 'int g0/1', 'ip access-group 5 in', 'end');
    // Ping de R1 vers R2, filtré en entrée de R2. Le premier essai sert à la résolution ARP (« .U.U. »).
    expect(ping(net, 'R1', '192.168.30.1', 5, true).results.map((x) => (x.status === 'unreachable' ? 'U' : '.')).join('')).toBe('.U.U.');
    const r = ping(net, 'R1', '192.168.30.1', 5, true);
    expect(r.results.map((x) => (x.status === 'unreachable' ? 'U' : '.')).join('')).toBe('U.U.U');
  });

  it('deny implicite : une ACL qui ne contient que des deny bloque tout', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R2').run('en', 'conf t', 'access-list 2 deny host 192.168.20.11', 'int g0/0', 'ip access-group 2 out', 'end');
    const r = pingOk(net, 'PC1', '192.168.30.11');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('deny any » implicite');
  });

  it('étendue nommée : refuse le ping du VLAN 20 vers PC1, autorise le reste (réponses comprises)', () => {
    const net = solvedAgencesStatic();
    const { run, t } = cli(net, 'R1');
    run('en', 'conf t', 'ip access-list extended FILTRE');
    expect(t.prompt()).toBe('R1(config-ext-nacl)#');
    run('deny icmp 192.168.20.0 0.0.0.255 host 192.168.10.11 echo', 'permit ip any any', 'exit', 'int g0/0.20', 'ip access-group FILTRE in', 'end');
    const r = pingOk(net, 'PC2', '192.168.10.11');
    expect(r.status).toBe('unreachable');
    expect(r.diag?.reason).toContain('ACL FILTRE appliquée en in sur Gi0/0.20, la ligne « 10 deny icmp 192.168.20.0 0.0.0.255 host 192.168.10.11 echo »');
    expect(pingOk(net, 'PC1', '192.168.20.11').status).toBe('ok');
    expect(pingOk(net, 'PC2', '192.168.30.11').status).toBe('ok');
    const sh = run('show access-lists FILTRE');
    expect(sh).toContain('Extended IP access list FILTRE');
    expect(sh).toContain('10 deny icmp 192.168.20.0 0.0.0.255 host 192.168.10.11 echo');
    expect(run('show run')).toContain('ip access-list extended FILTRE\n deny icmp 192.168.20.0 0.0.0.255 host 192.168.10.11 echo\n permit ip any any');
    // numéro de séquence, suppression d'une ligne
    run('conf t', 'ip access-list extended FILTRE', '5 permit icmp any any echo-reply', 'no 10', 'end');
    expect(run('show access-lists FILTRE')).toMatch(/5 permit icmp any any echo-reply\n +20 permit ip any any/);
  });

  it('étendue numérotée avec ports TCP ; abréviations, ? et noms de ports', () => {
    const net = solvedAgencesStatic();
    const { run, t } = cli(net, 'R1');
    run('en', 'conf t');
    expect(run('access-list 110 permit tcp 192.168.10.0 0.0.0.255 any eq www')).not.toContain('%');
    run('acc 110 deny tcp any host 10.0.0.2 range 20 23', 'access-list 110 permit udp any any eq bootps');
    expect(run('do show access-lists 110')).toContain('20 deny tcp any host 10.0.0.2 range ftp-data telnet');
    expect(text(t.help('access-list 110 permit tcp any any ').lines)).toContain('eq');
    expect(text(t.help('access-list ').lines)).toContain('<100-199>');
    expect(run('access-list 110 permit tcp any any eq 22 log')).toContain('Option log non gérée');
  });

  it('masque à la place du masque générique : accepté comme sur IOS, mais signalé', () => {
    const net = solvedAgencesStatic();
    const out = cli(net, 'R1').run('en', 'conf t', 'access-list 3 permit 192.168.10.0 255.255.255.0', 'do show access-lists 3');
    expect(out).toContain('ressemble à un masque');
    expect(out).toContain('permit 0.0.0.0, wildcard bits 255.255.255.0');
  });

  it('no access-list N … supprime toute l\'ACL (piège IOS)', () => {
    const net = solvedAgencesStatic();
    const { run } = cli(net, 'R1');
    run('en', 'conf t', 'access-list 4 permit host 1.1.1.1', 'access-list 4 permit host 2.2.2.2');
    expect(run('no access-list 4 permit host 1.1.1.1')).toContain('supprime TOUTE l\'ACL 4');
    expect(run('do show access-lists')).not.toContain('2.2.2.2');
  });

  it('ACL appliquée mais inexistante : tout passe', () => {
    const net = solvedAgencesStatic();
    expect(cli(net, 'R2').run('en', 'conf t', 'int g0/0', 'ip access-group 50 out')).toContain('n\'existe pas encore');
    expect(pingOk(net, 'PC2', '192.168.30.11').status).toBe('ok');
  });
});

/** LAN privé 192.168.1.0/24 — R1 (NAT) — 203.0.113.0/29 — FAI — 198.51.100.0/24 (PC « Internet »). */
function natNet() {
  const net = emptyNetwork();
  const mk = (id: string, kind: 'router' | 'laptop') => createDevice(net, kind, 0, 0, { id, label: id });
  const r1 = mk('R1', 'router') as IosDevice;
  const fai = mk('FAI', 'router') as IosDevice;
  const a = mk('PCA', 'laptop') as LaptopDevice;
  const web = mk('WEB', 'laptop') as LaptopDevice;
  const link = (x: string, px: string, y: string, py: string) => addLink(net, { device: x, port: px }, { device: y, port: py });
  link('PCA', 'Ethernet', 'R1', 'GigabitEthernet0/0');
  link('R1', 'GigabitEthernet0/1', 'FAI', 'GigabitEthernet0/1');
  link('WEB', 'Ethernet', 'FAI', 'GigabitEthernet0/0');
  a.ipConfig = { mode: 'static', ip: '192.168.1.10', mask: '255.255.255.0', gateway: '192.168.1.1' };
  web.ipConfig = { mode: 'static', ip: '198.51.100.10', mask: '255.255.255.0', gateway: '198.51.100.1' };
  cli(net, 'R1').run('en', 'conf t', 'hostname R1', 'int g0/0', 'ip address 192.168.1.1 255.255.255.0', 'no shut', 'int g0/1', 'ip address 203.0.113.2 255.255.255.248', 'no shut', 'exit', 'ip route 0.0.0.0 0.0.0.0 203.0.113.1', 'end');
  cli(net, 'FAI').run('en', 'conf t', 'hostname FAI', 'int g0/0', 'ip address 198.51.100.1 255.255.255.0', 'no shut', 'int g0/1', 'ip address 203.0.113.1 255.255.255.248', 'no shut', 'end');
  return { net, r1, fai };
}

describe('NAT', () => {
  it('sans NAT : l\'aller passe, le retour non (adresse privée) — l\'appli parle de NAT', () => {
    const { net } = natNet();
    cli(net, 'R1').run('en', 'conf t', 'int g0/0', 'ip nat inside', 'int g0/1', 'ip nat outside', 'end');
    const r = pingOk(net, 'PCA', '198.51.100.10');
    expect(r.status).toBe('timeout');
    expect(r.direction).toBe('retour');
    expect(r.diag?.reason).toContain('adresse privée');
    expect(r.diag?.hint).toContain('ip nat inside');
  });

  it('PAT (overload) : le LAN sort avec l\'adresse de G0/1 ; table des traductions', () => {
    const { net } = natNet();
    const { run } = cli(net, 'R1');
    run('en', 'conf t', 'access-list 1 permit 192.168.1.0 0.0.0.255', 'ip nat inside source list 1 interface g0/1 overload', 'int g0/0', 'ip nat inside', 'int g0/1', 'ip nat outside', 'end');
    expect(pingOk(net, 'PCA', '198.51.100.10').status).toBe('ok');
    const tr = run('show ip nat translations');
    expect(tr).toMatch(/^Pro +Inside global +Inside local +Outside local +Outside global/m);
    expect(tr).toMatch(/icmp 203\.0\.113\.2:1 +192\.168\.1\.10:1 +198\.51\.100\.10:1 +198\.51\.100\.10:1/);
    expect(run('show run')).toContain('ip nat inside source list 1 interface GigabitEthernet0/1 overload');
    expect(run('show run')).toContain(' ip nat inside');
    // tracert à travers la NAT : les messages « TTL expiré » reviennent au bon poste
    const trc = pc(net, 'PCA').run('tracert 198.51.100.10');
    expect(trc).toMatch(/1 .*192\.168\.1\.1/);
    expect(trc).toMatch(/2 .*203\.0\.113\.1/);
    expect(trc).toMatch(/3 .*198\.51\.100\.10/);
    run('clear ip nat translation *');
    expect(run('show ip nat translations')).toContain('Aucune traduction');
    // L'extérieur ne peut pas ouvrir une connexion vers l'intérieur en PAT
    expect(pingOk(net, 'WEB', '203.0.113.2').status).toBe('ok'); // c'est le routeur lui-même
    expect(pingOk(net, 'WEB', '192.168.1.10').status).not.toBe('ok');
  });

  it('NAT statique : le poste interne est joignable depuis l\'extérieur par son adresse publique', () => {
    const { net } = natNet();
    const { run } = cli(net, 'R1');
    run('en', 'conf t', 'ip nat inside source static 192.168.1.10 203.0.113.5', 'int g0/0', 'ip nat inside', 'int g0/1', 'ip nat outside', 'end');
    expect(pingOk(net, 'WEB', '203.0.113.5').status).toBe('ok');
    expect(pingOk(net, 'PCA', '198.51.100.10').status).toBe('ok');
    const tr = run('show ip nat translations');
    expect(tr).toMatch(/--- +203\.0\.113\.5 +192\.168\.1\.10 +--- +---/);
    expect(run('conf t', 'ip nat inside source static 192.168.1.11 203.0.113.5')).toContain('similar static entry');
  });

  it('ACL de la NAT qui n\'autorise pas le poste : pas de traduction', () => {
    const { net } = natNet();
    cli(net, 'R1').run('en', 'conf t', 'access-list 1 permit 192.168.2.0 0.0.0.255', 'ip nat inside source list 1 interface g0/1 overload', 'int g0/0', 'ip nat inside', 'int g0/1', 'ip nat outside', 'end');
    const r = pingOk(net, 'PCA', '198.51.100.10');
    expect(r.status).toBe('timeout');
    expect(r.diag?.hint).toContain('l\'ACL de la NAT doit autoriser 192.168.1.10');
  });

  it('variantes non gérées annoncées clairement', () => {
    const { net } = natNet();
    const { run } = cli(net, 'R1');
    run('en', 'conf t');
    expect(run('ip nat inside source list 1 interface g0/1')).toContain('ajoutez overload');
    expect(run('ip nat inside source static tcp 192.168.1.10 80 203.0.113.5 80')).toContain('Redirection de port non gérée');
  });

  it('le redémarrage vide la table des traductions', () => {
    const { net, r1 } = natNet();
    cli(net, 'R1').run('en', 'conf t', 'access-list 1 permit any', 'ip nat inside source list 1 interface g0/1 overload', 'int g0/0', 'ip nat inside', 'int g0/1', 'ip nat outside', 'end', 'wr');
    pingOk(net, 'PCA', '198.51.100.10');
    expect(r1.state?.nat?.length).toBeGreaterThan(0);
    reloadDevice(net, 'R1');
    expect(r1.state).toBeUndefined();
    expect(pingOk(net, 'PCA', '198.51.100.10').status).toBe('ok');
  });
});

/** R1 prêt pour SSH (agence A). */
function sshReady(net: Network) {
  return cli(net, 'R1').run('en', 'conf t', 'ip domain-name lab.local', 'crypto key generate rsa modulus 1024', 'username admin secret Cisco123',
    'enable secret Class1', 'line vty 0 4', 'login local', 'transport input ssh', 'end');
}

describe('enable secret et SSH', () => {
  it('crypto key generate rsa exige hostname et ip domain-name, puis demande la taille', () => {
    const net = solvedAgencesStatic();
    const { run, t } = cli(net, 'R1');
    run('en', 'conf t', 'hostname Router');
    expect(run('crypto key generate rsa')).toContain('% Please define a hostname other than Router.');
    run('hostname R1');
    expect(run('crypto key generate rsa')).toContain('% Please define a domain-name first.');
    run('ip domain-name lab.local');
    expect(run('crypto key generate rsa')).toContain('The name for the keys will be: R1.lab.local');
    expect(t.prompt()).toBe('How many bits in the modulus [512]: ');
    const out = run('1024');
    expect(out).toContain('% Generating 1024 bit RSA keys');
    expect(out).toContain('%SSH-5-ENABLED: SSH 1.99 has been enabled');
    run('ip ssh version 2');
    expect(run('do show ip ssh')).toContain('SSH Enabled - version 2.0');
  });

  it('enable secret : mot de passe demandé (masqué), 3 essais, empreinte dans la configuration', () => {
    const net = solvedAgencesStatic();
    const { run, t } = cli(net, 'R1');
    run('en', 'conf t', 'enable secret Class1', 'end', 'disable');
    run('enable');
    expect(t.prompt()).toBe('Password: ');
    expect(t.secret()).toBe(true);
    const echoLine = text(t.submit('mauvais'));
    expect(echoLine).not.toContain('mauvais');
    run('faux');
    expect(run('encore')).toContain('% Bad secrets');
    expect(t.prompt()).toBe('R1>');
    run('enable', 'Class1');
    expect(t.prompt()).toBe('R1#');
    const cfg = run('show run');
    expect(cfg).toMatch(/enable secret 5 \$1\$[^$]{4}\$[./0-9A-Za-z]{22}/);
    expect(cfg).not.toContain('Class1');
  });

  it('mot de passe console : line con 0, password, login', () => {
    const net = solvedAgencesStatic();
    const { run, t } = cli(net, 'R1');
    run('en', 'conf t', 'line con 0', 'password console1', 'login', 'end', 'exit');
    const out = run('');
    expect(out).toContain('User Access Verification');
    expect(t.prompt()).toBe('Password: ');
    run('console1');
    expect(t.prompt()).toBe('R1>');
  });

  it('SSH depuis le laptop : empreinte, mot de passe, session à distance, enable, exit', () => {
    const net = solvedAgencesStatic();
    sshReady(net);
    const { t, run } = pc(net, 'PC1');
    expect(run('ssh -l admin 192.168.10.1')).toContain('The authenticity of host \'192.168.10.1 (192.168.10.1)\' can\'t be established.');
    expect(run('yes')).toContain('Permanently added');
    expect(t.prompt()).toBe('admin@192.168.10.1\'s password: ');
    expect(t.secret()).toBe(true);
    expect(run('mauvais')).toContain('Permission denied, please try again.');
    run('Cisco123');
    expect(t.prompt()).toBe('R1>');
    run('enable');
    expect(t.prompt()).toBe('Password: ');
    run('Class1');
    expect(t.prompt()).toBe('R1#');
    expect(run('show ip interface brief')).toContain('GigabitEthernet0/0.10');
    // Configuration à distance
    run('conf t', 'hostname R1-A', 'end');
    expect((net.devices.R1 as IosDevice).running.hostname).toBe('R1-A');
    expect(run('exit')).toContain('Connection to 192.168.10.1 closed.');
    expect(t.prompt()).toBe('C:\\>');
    // Deuxième connexion : plus de question sur l'empreinte
    expect(run('ssh admin@192.168.10.1')).not.toContain('authenticity');
  });

  it('SSH depuis l\'agence B (routage) et utilisateur privilege 15', () => {
    const net = solvedAgencesStatic();
    sshReady(net);
    cli(net, 'R1').run('en', 'Class1', 'conf t', 'username boss privilege 15 secret Top', 'end');
    const { t, run } = pc(net, 'PC3');
    run('ssh -l boss 10.0.0.1', 'yes', 'Top');
    expect(t.prompt()).toBe('R1#');
  });

  it('pas de clés RSA : connexion refusée, avec la raison', () => {
    const net = solvedAgencesStatic();
    const out = pc(net, 'PC1').run('ssh -l admin 192.168.10.1');
    expect(out).toContain('ssh: connect to host 192.168.10.1 port 22: Connection refused');
    expect(out).toContain('pas de clés RSA');
  });

  it('vty en « login » (mot de passe de ligne) : le simulateur explique qu\'il faut login local', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R1').run('en', 'conf t', 'ip domain-name lab.local', 'crypto key generate rsa modulus 1024', 'line vty 0 4', 'password vty1', 'login', 'end');
    const { run } = pc(net, 'PC1');
    const out = run('ssh -l admin 192.168.10.1', 'yes', 'vty1');
    expect(out).toContain('Permission denied');
    expect(out).toContain('login local');
  });

  it('enable sans enable secret depuis SSH : % No password set', () => {
    const net = solvedAgencesStatic();
    cli(net, 'R1').run('en', 'conf t', 'ip domain-name lab.local', 'crypto key generate rsa modulus 1024', 'username admin secret Cisco123', 'line vty 0 4', 'login local', 'end');
    const { run } = pc(net, 'PC1');
    run('ssh -l admin 192.168.10.1', 'yes', 'Cisco123');
    expect(run('enable')).toContain('% No password set');
  });

  it('access-class sur les vty : seul le poste d\'administration peut se connecter', () => {
    const net = solvedAgencesStatic();
    sshReady(net);
    cli(net, 'R1').run('en', 'Class1', 'conf t', 'access-list 10 permit host 192.168.10.11', 'line vty 0 4', 'access-class 10 in', 'end');
    expect(pc(net, 'PC2').run('ssh -l admin 192.168.20.1')).toContain('Connection refused');
    expect(pc(net, 'PC2').run('ssh -l admin 192.168.20.1')).toContain('access-class 10');
    expect(pc(net, 'PC1').run('ssh -l admin 192.168.10.1')).toContain('authenticity');
  });

  it('transport input telnet : SSH refusé', () => {
    const net = solvedAgencesStatic();
    sshReady(net);
    cli(net, 'R1').run('en', 'Class1', 'conf t', 'line vty 0 4', 'transport input telnet', 'end');
    expect(pc(net, 'PC1').run('ssh -l admin 192.168.10.1')).toContain('transport input telnet');
  });

  it('clé de 512 bits : SSH version 2 impossible', () => {
    const net = solvedAgencesStatic();
    const out = cli(net, 'R1').run('en', 'conf t', 'ip domain-name lab.local', 'crypto key generate rsa', '', 'ip ssh version 2');
    expect(out).toContain('% Generating 512 bit RSA keys');
    expect(out).toContain('Please create RSA keys to enable SSH (and of atleast 768 bits for SSH v2).');
  });

  it('switch administré en SSH par son interface VLAN 1 et ip default-gateway', () => {
    const net = solvedAgencesStatic();
    // Gestion du switch dans le VLAN 10 (VLAN natif non utilisé ici : SVI VLAN 10)
    cli(net, 'SW1').run('en', 'conf t', 'int vlan 10', 'ip address 192.168.10.2 255.255.255.0', 'no shut', 'exit',
      'ip domain-name lab.local', 'crypto key generate rsa modulus 1024', 'username admin secret S', 'line vty 0 15', 'login local', 'transport input ssh', 'end');
    let out = pc(net, 'PC2').run('ssh -l admin 192.168.10.2');
    expect(out).toContain('Connection timed out');
    expect(out).toContain('ip default-gateway');
    cli(net, 'SW1').run('en', 'conf t', 'ip default-gateway 192.168.10.1', 'end');
    const p2 = pc(net, 'PC2');
    out = p2.run('ssh -l admin 192.168.10.2', 'yes', 'S');
    expect(p2.t.prompt()).toBe('SW1>');
    const cfg = renderConfig(net.devices.SW1 as IosDevice, (net.devices.SW1 as IosDevice).running).join('\n');
    expect(cfg).toContain('ip default-gateway 192.168.10.1');
    expect(cfg).toContain('line vty 0 4\n login local\n transport input ssh\nline vty 5 15\n login local\n transport input ssh');
  });

  it('les clés RSA non enregistrées sont perdues au redémarrage', () => {
    const net = solvedAgencesStatic();
    sshReady(net);
    const r1 = net.devices.R1 as IosDevice;
    reloadDevice(net, 'R1');
    expect(r1.running.rsaBits).toBeUndefined();
    sshReady(net);
    saveConfig(r1);
    reloadDevice(net, 'R1');
    expect(r1.running.rsaBits).toBe(1024);
  });

  it('show running-config : ordre et contenu des lignes de l\'étape 4', () => {
    const net = solvedAgencesStatic();
    sshReady(net);
    const cfg = cli(net, 'R1').run('en', 'Class1', 'show run');
    expect(cfg).toMatch(/hostname R1\n!\nenable secret 5 \S+\n!\nip domain-name lab.local\n!\nusername admin secret 5 \S+\n!\ninterface/);
    expect(cfg).toContain('line vty 0 4\n login local\n transport input ssh\n!\nend');
  });
});
