// Poste fixe et serveur (DHCP, DNS, Web) : moteur et terminal.
import { describe, expect, it } from 'vitest';
import {
  createDevice, dnsQuery, exportNetwork, httpGet, importNetwork, ping, renewLaptop, sshConnect,
  type HostDevice, type IosDevice,
} from '../src/engine';
import { IosTerminal, LaptopTerminal, type OutLine } from '../src/terminal';
import { lan, link, setPc } from './helpers';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

/** LAN de base + un poste fixe (Fa0/3) et un serveur (Fa0/4) dans 192.168.10.0/24. */
function office() {
  const base = lan();
  const { net, sw } = base;
  const pc = createDevice(net, 'pc', 0, 0, { id: 'PC4', label: 'PC4' }) as HostDevice;
  const srv = createDevice(net, 'server', 0, 0, { id: 'SRV1', label: 'SRV1' }) as HostDevice;
  link(net, pc, 'Ethernet', sw, 'FastEthernet0/3');
  link(net, srv, 'Ethernet', sw, 'FastEthernet0/4');
  setPc(srv, '192.168.10.10', '255.255.255.0', '192.168.10.1');
  return { ...base, pc, srv };
}

const pool = (o: Partial<{ name: string; gateway: string; dns: string; start: string; mask: string; max: number }> = {}) => ({
  name: 'LAN', gateway: '192.168.10.1', dns: '192.168.10.10', start: '192.168.10.100', mask: '255.255.255.0', max: 50, ...o,
});

function ios(net: ReturnType<typeof lan>['net'], id: string, ...cmds: string[]) {
  const t = new IosTerminal({ net, deviceId: id });
  return ['enable', 'configure terminal', ...cmds, 'end'].map((c) => text(t.submit(c))).join('\n');
}

describe('nouveaux équipements', () => {
  it('poste fixe : une carte réseau Ethernet, comme le laptop', () => {
    const { net } = lan();
    const pc = createDevice(net, 'pc', 0, 0) as HostDevice;
    expect(pc.kind).toBe('pc');
    expect(pc.ports.map((p) => p.name)).toEqual(['Ethernet']);
    expect(pc.ipConfig).toEqual({ mode: 'static', ip: '', mask: '', gateway: '' });
    expect(pc.services).toBeUndefined();
  });

  it('serveur : site web actif par défaut, DHCP et DNS éteints et vides (aucune adresse d\'exemple)', () => {
    const { net } = lan();
    const srv = createDevice(net, 'server', 0, 0) as HostDevice;
    expect(srv.label).toBe('SRV1');
    expect(srv.services?.http.on).toBe(true);
    expect(srv.services?.dhcp).toEqual({ on: false, pools: [] });
    expect(srv.services?.dns).toEqual({ on: false, records: [] });
  });

  it('le poste fixe pingue le serveur et la passerelle', () => {
    const { net, pc } = office();
    setPc(pc, '192.168.10.20', '255.255.255.0', '192.168.10.1');
    expect(ping(net, 'PC4', '192.168.10.10', 4).success).toBe(4);
    expect(ping(net, 'PC4', '192.168.20.10', 4).success).toBeGreaterThanOrEqual(3);
  });

  it('SSH vers un serveur : refus expliqué (non géré)', () => {
    const { net, pc } = office();
    setPc(pc, '192.168.10.20', '255.255.255.0', '192.168.10.1');
    const r = sshConnect(net, 'PC4', '192.168.10.10');
    expect(r.status).toBe('refused');
    expect(r.diag?.reason).toContain('ne gère pas SSH vers un serveur');
  });

  it('export puis import : poste fixe et serveur (services compris) ; ancien fichier sans services', () => {
    const { net, srv } = office();
    srv.services!.dns = { on: true, records: [{ name: 'www.lab', ip: '192.168.10.10' }] };
    const back = importNetwork(exportNetwork(net));
    expect(typeof back).not.toBe('string');
    const s2 = (back as typeof net).devices.SRV1 as HostDevice;
    expect(s2.services?.dns.records).toEqual([{ name: 'www.lab', ip: '192.168.10.10' }]);
    const raw = JSON.parse(exportNetwork(net));
    delete raw.devices.SRV1.services;
    const old = importNetwork(JSON.stringify(raw)) as typeof net;
    expect((old.devices.SRV1 as HostDevice).services?.http.on).toBe(true);
    raw.devices.SRV1.services = { dhcp: { on: true, pools: [{ name: 'x' }] }, dns: { on: false, records: [] }, http: { on: true, title: '', body: '' } };
    expect(importNetwork(JSON.stringify(raw))).toContain('Pool DHCP invalide');
  });
});

describe('serveur DHCP', () => {
  it('même réseau : le poste fixe reçoit une adresse du pool, la passerelle et le DNS', () => {
    const { net, srv, pc } = office();
    srv.services!.dhcp = { on: true, pools: [pool()] };
    const r = renewLaptop(net, 'PC4');
    expect(r.lease).toMatchObject({ ip: '192.168.10.100', gateway: '192.168.10.1', dns: '192.168.10.10', server: '192.168.10.10' });
    expect(pc.ipConfig).toMatchObject({ mode: 'dhcp', ip: '192.168.10.100', dns: '192.168.10.10', dhcpServer: '192.168.10.10' });
    // Deuxième client : adresse suivante.
    const pc2 = net.devices.PC2 as HostDevice;
    pc2.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    expect(renewLaptop(net, 'PC2').lease?.ip).toBe('192.168.10.101');
    expect(srv.state?.dhcpBindings?.map((b) => b.ip)).toEqual(['192.168.10.100', '192.168.10.101']);
  });

  it('service DHCP désactivé : APIPA et explication', () => {
    const { net, srv } = office();
    srv.services!.dhcp = { on: false, pools: [pool()] };
    const r = renewLaptop(net, 'PC4');
    expect(r.lease).toBeUndefined();
    expect(r.diag?.reason).toContain('service DHCP est désactivé');
    expect(r.diag?.hint).toContain('onglet Services');
    expect((net.devices.PC4 as HostDevice).ipConfig.ip).toMatch(/^169\.254\./);
  });

  it('nombre maximal de clients atteint : le 2e client n\'a pas d\'adresse', () => {
    const { net, srv } = office();
    srv.services!.dhcp = { on: true, pools: [pool({ max: 1 })] };
    expect(renewLaptop(net, 'PC4').lease?.ip).toBe('192.168.10.100');
    const pc2 = net.devices.PC2 as HostDevice;
    pc2.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    const r = renewLaptop(net, 'PC2');
    expect(r.lease).toBeUndefined();
    expect(r.diag?.reason).toContain('plus d\'adresse libre');
  });

  it('pool d\'un autre réseau : explication', () => {
    const { net, srv } = office();
    srv.services!.dhcp = { on: true, pools: [pool({ start: '10.0.0.10', gateway: '10.0.0.1' })] };
    const r = renewLaptop(net, 'PC4');
    expect(r.diag?.reason).toContain('aucun de ses pools DHCP ne couvre le réseau 192.168.10.0/24');
  });

  it('relais : ip helper-address vers le serveur, pool choisi d\'après le réseau du relais', () => {
    const { net, srv, pc3 } = office();
    srv.services!.dhcp = { on: true, pools: [pool(), pool({ name: 'AGENCE', start: '192.168.20.100', gateway: '192.168.20.1' })] };
    ios(net, 'R1', 'interface g0/1', 'ip helper-address 192.168.10.10');
    pc3.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    const r = renewLaptop(net, 'PC3');
    expect(r.lease).toMatchObject({ ip: '192.168.20.100', gateway: '192.168.20.1', server: '192.168.10.10' });
  });

  it('relais vers un serveur sans pool pour ce réseau, puis serveur sans passerelle', () => {
    const { net, srv, pc3 } = office();
    srv.services!.dhcp = { on: true, pools: [pool()] };
    ios(net, 'R1', 'interface g0/1', 'ip helper-address 192.168.10.10');
    pc3.ipConfig = { mode: 'dhcp', ip: '', mask: '', gateway: '' };
    expect(renewLaptop(net, 'PC3').diag?.reason).toContain('aucun de ses pools DHCP ne couvre le réseau 192.168.20.0/24');
    srv.services!.dhcp.pools.push(pool({ name: 'AGENCE', start: '192.168.20.100', gateway: '192.168.20.1' }));
    srv.ipConfig.gateway = '';
    const r = renewLaptop(net, 'PC3');
    expect(r.lease).toBeUndefined();
    expect(r.diag?.reason).toContain('sa réponse ne revient pas');
  });

  it('changer de serveur libère l\'ancien bail du serveur', () => {
    const { net, srv, r1, pc } = office();
    srv.services!.dhcp = { on: true, pools: [pool()] };
    renewLaptop(net, 'PC4');
    expect(srv.state?.dhcpBindings).toHaveLength(1);
    srv.services!.dhcp.on = false;
    ios(net, 'R1', 'ip dhcp pool LAN', 'network 192.168.10.0 255.255.255.0', 'default-router 192.168.10.1');
    const r = renewLaptop(net, 'PC4');
    expect(r.lease?.server).toBe('192.168.10.1');
    expect(srv.state?.dhcpBindings).toHaveLength(0);
    expect((r1 as IosDevice).state?.dhcpBindings?.[0]?.mac).toBe(pc.ports[0]!.mac);
  });
});

describe('serveur DNS', () => {
  function dnsOffice() {
    const o = office();
    o.srv.services!.dns = { on: true, records: [{ name: 'www.lab', ip: '192.168.10.10' }, { name: 'agence.lab', ip: '192.168.20.10' }] };
    setPc(o.pc, '192.168.10.20', '255.255.255.0', '192.168.10.1');
    o.pc.ipConfig.dns = '192.168.10.10';
    return o;
  }

  it('nslookup : nom trouvé, nom inconnu, majuscules et point final acceptés', () => {
    const { net } = dnsOffice();
    const t = new LaptopTerminal(net, 'PC4');
    const ok = text(t.submit('nslookup www.lab'));
    expect(ok).toContain('Address:  192.168.10.10\n\nNom :    www.lab\nAddress:  192.168.10.10');
    expect(dnsQuery(net, 'PC4', 'WWW.Lab.').ip).toBe('192.168.10.10');
    const ko = text(t.submit('nslookup inconnu.lab'));
    expect(ko).toContain('ne parvient pas à trouver inconnu.lab : Non-existent domain');
    expect(ko).toContain('ne connaît pas le nom « inconnu.lab »');
  });

  it('nslookup : formes non gérées dites franchement', () => {
    const { net } = dnsOffice();
    const t = new LaptopTerminal(net, 'PC4');
    expect(text(t.submit('nslookup'))).toContain('mode interactif de nslookup n\'est pas géré');
    expect(text(t.submit('nslookup 192.168.10.10'))).toContain('recherche inverse');
    expect(text(t.submit('nslookup -type=mx www.lab'))).toContain('non gérée');
  });

  it('ping et tracert par nom', () => {
    const { net } = dnsOffice();
    const t = new LaptopTerminal(net, 'PC4');
    const p = text(t.submit('ping www.lab'));
    expect(p).toContain('Envoi d\'une requête \'Ping\'  www.lab [192.168.10.10] avec 32 octets de données :');
    expect(p).toContain('Réponse de 192.168.10.10 : octets=32');
    const tr = text(t.submit('tracert agence.lab'));
    expect(tr).toContain('Détermination de l\'itinéraire vers agence.lab [192.168.20.10]');
    expect(tr).toContain('Itinéraire déterminé.');
  });

  it('nom inconnu, pas de serveur DNS, service DNS éteint : le ping explique pourquoi', () => {
    const { net, pc, srv } = dnsOffice();
    const t = new LaptopTerminal(net, 'PC4');
    const a = text(t.submit('ping nulle.part'));
    expect(a).toContain('La requête Ping n\'a pas pu trouver l\'hôte nulle.part.');
    expect(a).toContain('ne connaît pas le nom');
    srv.services!.dns.on = false;
    expect(text(t.submit('ping www.lab'))).toContain('service DNS est désactivé');
    delete pc.ipConfig.dns;
    const c = text(t.submit('ping www.lab'));
    expect(c).toContain('n\'a pas de serveur DNS');
    expect(c).toContain('Carte réseau');
  });

  it('serveur DNS qui n\'est pas un serveur (laptop) : refus expliqué', () => {
    const { net, pc } = dnsOffice();
    pc.ipConfig.dns = '192.168.10.11';
    const a = dnsQuery(net, 'PC4', 'www.lab');
    expect(a.status).toBe('refused');
    expect(a.diag?.reason).toContain('PC1 est un laptop : il n\'a pas de service DNS');
  });

  it('ACL qui bloque le DNS (UDP 53) : explication avec la ligne de l\'ACL', () => {
    const { net, pc3 } = dnsOffice();
    pc3.ipConfig.dns = '192.168.10.10';
    ios(net, 'R1', 'access-list 101 deny udp any any eq domain', 'access-list 101 permit ip any any', 'interface g0/1', 'ip access-group 101 in');
    const a = dnsQuery(net, 'PC3', 'www.lab');
    expect(a.status).toBe('timeout');
    expect(a.diag?.reason).toContain('ACL 101');
  });

  it('ssh par nom', () => {
    const { net } = dnsOffice();
    const t = new LaptopTerminal(net, 'PC4');
    expect(text(t.submit('ssh -l admin agence.lab'))).toContain('connect to host agence.lab port 22');
  });
});

describe('serveur Web', () => {
  function web() {
    const o = office();
    o.srv.services!.dns = { on: true, records: [{ name: 'www.lab', ip: '192.168.10.10' }] };
    o.srv.services!.http = { on: true, title: 'Intranet', body: 'Bonjour' };
    o.pc3.ipConfig.dns = '192.168.10.10';
    return o;
  }

  it('page ouverte par nom et par adresse IP, depuis un autre réseau', () => {
    const { net } = web();
    const a = httpGet(net, 'PC3', 'http://www.lab/');
    expect(a.status).toBe('ok');
    expect(a.page).toEqual({ title: 'Intranet', body: 'Bonjour', server: 'SRV1' });
    expect(httpGet(net, 'PC3', '192.168.10.10').page?.title).toBe('Intranet');
    expect(httpGet(net, 'PC3', 'www.lab').ip).toBe('192.168.10.10');
  });

  it('service Web éteint, adresse d\'un poste, https, adresse invalide', () => {
    const { net, srv } = web();
    srv.services!.http.on = false;
    const a = httpGet(net, 'PC3', 'www.lab');
    expect(a.status).toBe('refused');
    expect(a.diag?.reason).toContain('service Web (HTTP) est désactivé');
    expect(httpGet(net, 'PC3', '192.168.10.11').diag?.reason).toContain('PC1 est un laptop');
    expect(httpGet(net, 'PC3', 'https://www.lab').status).toBe('https');
    expect(httpGet(net, 'PC3', 'pas une adresse !').status).toBe('bad-url');
  });

  it('ACL qui bloque le web : le DNS passe, la connexion TCP 80 est bloquée et expliquée ; puis autorisée', () => {
    const { net } = web();
    ios(net, 'R1', 'access-list 101 deny tcp any any eq www', 'access-list 101 permit ip any any', 'interface g0/1', 'ip access-group 101 in');
    const a = httpGet(net, 'PC3', 'www.lab');
    expect(a.dns?.status).toBe('ok');
    expect(a.status).toBe('timeout');
    expect(a.diag?.reason).toContain('TCP 80');
    expect(a.diag?.reason).toContain('ACL 101');
    ios(net, 'R1', 'no access-list 101', 'access-list 101 permit tcp any host 192.168.10.10 eq www', 'access-list 101 permit udp any any eq domain');
    expect(httpGet(net, 'PC3', 'www.lab').status).toBe('ok');
  });

  it('nom inconnu : la page n\'est pas demandée, la raison DNS est donnée', () => {
    const { net } = web();
    const a = httpGet(net, 'PC3', 'http://intranet.lab');
    expect(a.status).toBe('dns');
    expect(a.diag?.reason).toContain('ne connaît pas le nom « intranet.lab »');
  });
});
