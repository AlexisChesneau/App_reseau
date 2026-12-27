// Étape 5 : pare-feu à états (nameif, security-level, route, ACL + access-group, object NAT, show conn / xlate).

import { describe, expect, it } from 'vitest';
import { echo, exportNetwork, importNetwork, traceroute, type FirewallDevice, type Network } from '../src/engine';
import { FIREWALL_SOLUTION, firewallBase, firewallLab } from '../src/labs/firewall';
import { runChecks } from '../src/labs';
import { FirewallTerminal, LaptopTerminal, type OutLine } from '../src/terminal';

const text = (lines: OutLine[]) => lines.map((l) => l.text).join('\n');

function fw(net: Network, id = 'FW1') {
  const t = new FirewallTerminal(net, id);
  const run = (...cmds: string[]) => cmds.map((c) => text(t.submit(c))).join('\n');
  return { t, run };
}

function pingOk(net: Network, from: string, to: string) {
  let r = echo(net, from, to);
  for (let i = 0; i < 3 && r.arpPending; i++) r = echo(net, from, to);
  return r;
}

/** Zones, adresses et route, sans NAT ni ACL. */
function zones(net = firewallBase()) {
  const { run } = fw(net);
  run(...FIREWALL_SOLUTION.slice(0, FIREWALL_SOLUTION.indexOf('object network LAN')));
  return net;
}
const solved = () => {
  const net = firewallBase();
  fw(net).run(...FIREWALL_SOLUTION);
  return net;
};
const fwDev = (net: Network) => net.devices.FW1 as FirewallDevice;

describe('pare-feu : terminal', () => {
  it('invite, enable sans mot de passe, nameif avec niveau par défaut', () => {
    const net = firewallBase();
    const { t, run } = fw(net);
    expect(t.prompt()).toBe('FW1> ');
    expect(run('enable')).toContain('appuyez simplement sur Entrée');
    expect(t.prompt()).toBe('Password: ');
    expect(t.secret()).toBe(true);
    run('');
    expect(t.prompt()).toBe('FW1# ');
    run('conf t', 'int g0/1');
    expect(t.prompt()).toBe('FW1(config-if)# ');
    expect(run('nameif inside')).toContain('INFO: Security level for "inside" set to 100 by default.');
    expect(run('nameif outside')).toContain('set to 0 by default');
  });

  it('erreurs au format du pare-feu et commande non gérée signalée', () => {
    const { run } = fw(firewallBase());
    run('en', '', 'conf t');
    expect(run('interfase g0/0')).toContain("ERROR: % Invalid input detected at '^' marker.");
    expect(run('route outside')).toContain('ERROR: % Incomplete command');
    expect(run('failover')).toMatch(/non gér/);
  });

  it('show run, show nameif, show route, write memory', () => {
    const net = zones();
    const { run } = fw(net);
    run('en', '');
    expect(run('write memory')).toContain('[OK]');
    const cfg = run('show running-config');
    expect(cfg).toContain('interface GigabitEthernet0/2\n nameif dmz\n security-level 50\n ip address 172.16.1.1 255.255.255.0');
    expect(cfg).toContain('route outside 0.0.0.0 0.0.0.0 203.0.113.1 1');
    expect(run('show nameif')).toMatch(/GigabitEthernet0\/1 +inside +100/);
    expect(run('show route')).toMatch(/S\* +0\.0\.0\.0 0\.0\.0\.0 \[1\/0\] via 203\.0\.113\.1, outside/);
    expect(run('show startup-config')).toContain('route outside 0.0.0.0 0.0.0.0 203.0.113.1 1');
    expect(fwDev(net).startup).toBeDefined();
  });

  it('la configuration non enregistrée est perdue au redémarrage', () => {
    const net = firewallBase();
    const { t, run } = fw(net);
    run('en', '', 'conf t', 'hostname EDGE', 'end', 'reload');
    expect(t.prompt()).toContain('Save? [Y]es/[N]o:');
    run('n');
    expect(t.prompt()).toContain('Proceed with reload? [confirm]');
    run('');
    expect(fwDev(net).running.hostname).toBe('FW1');
  });

  it('export / import JSON du schéma avec un pare-feu', () => {
    const net = solved();
    const back = importNetwork(exportNetwork(net));
    expect(typeof back).not.toBe('string');
    if (typeof back === 'string') return;
    expect(pingOk(back, 'PC1', '198.51.100.10').status).toBe('ok');
  });
});

describe('pare-feu : filtrage à états', () => {
  it('une interface sans nameif ne fait passer aucun trafic', () => {
    const net = firewallBase();
    fw(net).run('en', '', 'conf t', 'int g0/1', 'ip address 192.168.1.1 255.255.255.0', 'no shut');
    const r = pingOk(net, 'PC1', '192.168.1.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('nameif');
  });

  it('inside (100) → dmz (50) passe, la réponse revient sans règle ; dmz → inside est refusé', () => {
    const net = zones();
    expect(pingOk(net, 'PC1', '172.16.1.10').status).toBe('ok');
    const conn = fw(net).run('en', '', 'show conn');
    expect(conn).toContain('1 in use');
    expect(conn).toMatch(/ICMP dmz {2}172\.16\.1\.10:\d+ inside {2}192\.168\.1\.11:\d+/);
    const r = pingOk(net, 'SRV', '192.168.1.11');
    expect(r.status).toBe('timeout');
    expect(r.diag?.device).toBe('FW1');
    expect(r.diag?.reason).toContain('security-level 50');
  });

  it('niveaux égaux : refusé', () => {
    const net = zones();
    fw(net).run('en', '', 'conf t', 'int g0/2', 'security-level 100');
    const r = pingOk(net, 'PC1', '172.16.1.10');
    expect(r.diag?.reason).toContain('niveaux égaux');
  });

  it('sans NAT, l\'aller vers Internet passe mais le FAI ne sait pas répondre aux adresses privées', () => {
    const net = zones();
    const r = pingOk(net, 'PC1', '198.51.100.10');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.device).toBe('FAI');
  });

  it('le pare-feu ne répond qu\'à l\'adresse de l\'interface d\'arrivée', () => {
    const net = zones();
    expect(pingOk(net, 'PC1', '192.168.1.1').status).toBe('ok');
    const r = pingOk(net, 'PC1', '172.16.1.1');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('interface dmz');
  });

  it('le pare-feu ne décrémente pas le TTL : il est invisible dans tracert', () => {
    const net = zones();
    const hops = traceroute(net, 'PC1', '172.16.1.10');
    expect(hops.length).toBe(1);
    expect(hops[0]?.probes.some((p) => p.from === '172.16.1.10')).toBe(true);
    const out = text(new LaptopTerminal(net, 'PC1').submit('ping 172.16.1.10'));
    expect(out).toContain('TTL=128');
  });

  it('route manquante : diagnostic avec la commande route', () => {
    const net = firewallBase();
    const cmds = FIREWALL_SOLUTION.slice(0, FIREWALL_SOLUTION.indexOf('route outside 0.0.0.0 0.0.0.0 203.0.113.1'));
    fw(net).run(...cmds);
    const r = pingOk(net, 'PC1', '198.51.100.10');
    expect(r.diag?.reason).toContain("n'a pas de route vers 198.51.100.10");
    expect(r.diag?.hint).toContain('route outside 0.0.0.0 0.0.0.0');
  });
});

describe('pare-feu : NAT et ACL', () => {
  it('PAT (dynamic interface) : PC1 et PC2 sortent avec l\'adresse outside ; show xlate', () => {
    const net = solved();
    expect(pingOk(net, 'PC1', '198.51.100.10').status).toBe('ok');
    expect(pingOk(net, 'PC2', '198.51.100.10').status).toBe('ok');
    const conns = fwDev(net).state?.conns ?? [];
    expect(conns.filter((c) => c.xlate === 'dynamic').every((c) => c.aOut === '203.0.113.2')).toBe(true);
    const x = fw(net).run('en', '', 'show xlate');
    expect(x).toMatch(/ICMP PAT from inside:192\.168\.1\.11\/\d+ to outside:203\.0\.113\.2\/\d+/);
    expect(x).toContain('NAT from dmz:172.16.1.10 to outside:203.0.113.5');
  });

  it('NAT statique + ACL sur l\'adresse réelle : Internet joint SRV ; compteur hitcnt', () => {
    const net = solved();
    expect(pingOk(net, 'WEB', '203.0.113.5').status).toBe('ok');
    const acl = fw(net).run('en', '', 'show access-list');
    expect(acl).toMatch(/access-list OUTSIDE-IN line 1 extended permit icmp any host 172\.16\.1\.10 echo \(hitcnt=[1-9]\d*\)/);
  });

  it('une ACL qui vise l\'adresse publiée ne marche pas : le diagnostic le dit', () => {
    const net = solved();
    fw(net).run('en', '', 'conf t', 'clear configure access-list OUTSIDE-IN',
      'access-list OUTSIDE-IN extended permit icmp any host 203.0.113.5', 'access-group OUTSIDE-IN in interface outside');
    const r = pingOk(net, 'WEB', '203.0.113.5');
    expect(r.status).not.toBe('ok');
    expect(r.diag?.reason).toContain('deny implicite');
    expect(r.diag?.hint).toContain('adresses réelles');
  });

  it('l\'ACL sur outside remplace les niveaux : sans elle, Internet → dmz est refusé', () => {
    const net = solved();
    fw(net).run('en', '', 'conf t', 'no access-group OUTSIDE-IN in interface outside');
    const r = pingOk(net, 'WEB', '203.0.113.5');
    expect(r.diag?.reason).toContain('security-level 0');
  });

  it('clear conn vide la table ; les pings recréent les connexions', () => {
    const net = solved();
    pingOk(net, 'PC1', '198.51.100.10');
    const { run } = fw(net);
    run('en', '', 'clear conn');
    expect(run('show conn')).toContain('0 in use');
    expect(pingOk(net, 'PC1', '198.51.100.10').status).toBe('ok');
  });
});

describe('lab pare-feu', () => {
  it('au départ, les vérifications échouent', () => {
    const net = firewallLab.setup().net;
    const res = runChecks(firewallLab.checks({}), net);
    expect(res.filter((r) => r.result.ok).length).toBeLessThan(3);
  });

  it('la correction valide toutes les vérifications', () => {
    const net = firewallLab.setup().net;
    fw(net).run(...FIREWALL_SOLUTION);
    const res = runChecks(firewallLab.checks({}), net);
    for (const r of res) expect(r, r.label).toMatchObject({ result: { ok: true } });
  });

  it('une autre configuration qui marche est acceptée (noms d\'objets et d\'ACL différents)', () => {
    const net = firewallLab.setup().net;
    const cmds = FIREWALL_SOLUTION.map((l) => l.replace('LAN', 'RESEAU-INTERNE').replace(/SRV/g, 'SERVEUR').replace(/OUTSIDE-IN/g, 'ENTREE'));
    fw(net).run(...cmds);
    const res = runChecks(firewallLab.checks({}), net);
    for (const r of res) expect(r, r.label).toMatchObject({ result: { ok: true } });
  });

  it('ACL trop large (permit ip any any) : refusée par la vérification', () => {
    const net = firewallLab.setup().net;
    fw(net).run(...FIREWALL_SOLUTION.map((l) => l === 'access-list OUTSIDE-IN extended permit icmp any host 172.16.1.10 echo' ? 'access-list OUTSIDE-IN extended permit ip any any' : l));
    const res = runChecks(firewallLab.checks({}), net);
    const bad = res.filter((r) => !r.result.ok);
    expect(bad.map((r) => r.label).join()).toContain('seul le ping');
  });
});
