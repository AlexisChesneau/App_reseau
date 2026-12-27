// Terminal du pare-feu à états : syntaxe de type pare-feu (nameif, security-level, route <interface>,
// access-list … extended, access-group, object network + nat, show conn / xlate).

import {
  FW_HOSTNAME, FW_PORTS, ICMP_TYPES, checkSecret, defaultLevel, fwFactory, fwRoutes, hashSecret, ifState, ipInterfacesRaw, isIpv4,
  isSaved, isValidMask, maskHex, maskToPrefix, networkOf, nextSeq, parsePort, ping, reloadDevice, renderFwConfig, saveConfig,
  sameSubnet, settle, showConn, showFwAcl, showXlate, analyze, ipToInt, isHostAddress, configBytes,
  type AclAddr, type AclEntry, type AclPort, type FirewallDevice, type Network,
} from '../../engine';
import { diagLines } from '../diag';
import { add, complete, help, parse, root, tokenize, type Args, type Node, type Step } from '../parser';
import { err, marksLine, note, out, type OutLine, type Terminal } from '../types';

type Mode = 'user' | 'priv' | 'config' | 'config-if' | 'config-network-object';

interface Pending {
  prompt: string;
  secret?: boolean;
  answer: (c: Ctx, text: string) => void;
}

interface Session {
  mode: Mode;
  iface?: string;
  object?: string;
  pending?: Pending;
}

interface Ctx {
  net: Network;
  dev: FirewallDevice;
  s: Session;
  lines: OutLine[];
}

type Run = (c: Ctx, a: Args) => void;
type Tree = Node<Ctx>;

const print = (c: Ctx, ...t: string[]) => c.lines.push(...t.map(out));
const fail = (c: Ctx, ...t: string[]) => c.lines.push(...t.map(err));
const tell = (c: Ctx, ...t: string[]) => c.lines.push(...t.map(note));

const kw = (w: string, h: string, splitNum = false): Step => ({ kw: w, help: h, splitNum });
const ipP = (name: string, h: string): Step => ({ param: name, label: 'A.B.C.D', help: h, match: isIpv4 });
const maskP = (name: string, h: string): Step => ({ param: name, label: 'A.B.C.D', help: h, match: isValidMask });
const wordP = (name: string, h: string): Step => ({ param: name, label: 'WORD', help: h, match: (t) => t.length > 0 });
const lineP = (name: string, h: string): Step => ({ param: name, label: 'LINE', help: h, match: () => true, rest: true });
const NOT_HANDLED = 'ERROR: % Commande reconnue, mais non gérée par ce simulateur.';
/** Commande réelle non gérée : le dire (quelle que soit la suite). Les branches déjà gérées restent utilisables. */
function todo(t: Tree, words: (string | Step)[], msg = NOT_HANDLED) {
  const steps = words.map((w) => (typeof w === 'string' ? kw(w, '') : w));
  const n = add(t, steps, undefined);
  if (!n.run && !n.children.length) n.unsupported = msg;
  else {
    // Mot qui a déjà des suites gérées (ex. « show interface ip brief ») : seul, ou avec une autre suite, il est non géré.
    // (« show » ou « clear » seuls restent incomplets, comme sur un vrai pare-feu.)
    if (!n.run && words.length > 1) n.run = (c) => fail(c, msg);
    add(t, [...steps, { param: 'rest', label: 'LINE', help: '', match: () => true, rest: true }], undefined, { unsupported: msg });
  }
}
const ANY: Step = { param: 'any', label: 'WORD', help: '', match: () => true };

const IF_STEPS: Step[] = [
  kw('GigabitEthernet', 'GigabitEthernet IEEE 802.3z', true),
  { param: 'num', label: '<0/0-0/2>', help: 'GigabitEthernet interface number', match: (t) => FW_PORTS.includes(`GigabitEthernet${t}`) },
];
const ifnameP = (name = 'ifname'): Step => ({ param: name, label: 'WORD', help: 'Name of interface (nameif)', match: (t) => t.length > 0 });

const FW_PORT_NAMES: Record<string, number> = { ssh: 22, https: 443 };
const fwPort = (proto: 'tcp' | 'udp', t: string): number | null => (proto === 'tcp' && FW_PORT_NAMES[t.toLowerCase()] !== undefined ? FW_PORT_NAMES[t.toLowerCase()]! : parsePort(proto, t));

// --- Arbres ----------------------------------------------------------------------
const cache = new Map<string, Tree>();
function cached(k: string, build: () => Tree): Tree {
  let t = cache.get(k);
  if (!t) {
    t = build();
    cache.set(k, t);
  }
  return t;
}

function execTree(priv: boolean): Tree {
  return cached(`exec-${priv}`, () => {
    const t = root<Ctx>();
    add(t, [kw('enable', 'Turn on privileged commands')], cmdEnable);
    add(t, [kw('exit', 'Exit from the EXEC')], cmdExit);
    add(t, [kw('ping', 'Send echo messages'), wordP('target', 'Destination address')], cmdPing);
    if (priv) {
      add(t, [kw('disable', 'Turn off privileged commands')], (c) => { c.s.mode = 'user'; });
      add(t, [kw('configure', 'Configure from the terminal'), kw('terminal', 'Configure using terminal/console')], (c) => { c.s.mode = 'config'; });
      const sh = (steps: Step[], run: Run) => add(t, [kw('show', 'Show running system information'), ...steps], run);
      sh([kw('running-config', 'Current operating configuration')], (c) => print(c, ...runText(c)));
      sh([kw('startup-config', 'Startup configuration')], (c) => {
        if (c.dev.startup) print(c, ...renderFwConfig(c.dev, c.dev.startup));
        else tell(c, 'Aucune configuration enregistrée (write memory).');
      });
      sh([kw('interface', 'Show interface status and information'), kw('ip', 'Show interface IP information'), kw('brief', 'Show brief interface IP information')], (c) => print(c, ...showIfBrief(c)));
      sh([kw('nameif', 'Show interface name and security level')], (c) => print(c, ...showNameif(c.dev)));
      sh([kw('route', 'Show routing table')], (c) => print(c, ...showRoute(c)));
      sh([kw('conn', 'Show connection information')], (c) => print(c, ...showConn(c.dev)));
      sh([kw('xlate', 'Show current translation information')], (c) => print(c, ...showXlate(c.dev)));
      const acl: Run = (c, a) => {
        const lines = showFwAcl(c.dev, a.name);
        if (lines.length) print(c, ...lines);
        else tell(c, a.name ? `L'ACL ${a.name} n'existe pas.` : 'Aucune ACL configurée.');
      };
      sh([kw('access-list', 'Show hit counters for access policies')], acl);
      sh([kw('access-list', ''), wordP('name', 'Access-list name')], acl);
      todo(t, ['show', 'interface']);
      todo(t, ['show', 'version']);
      todo(t, ['show', 'arp']);
      todo(t, ['show', 'nat']);
      todo(t, ['show', 'logging']);
      todo(t, ['show']);
      add(t, [kw('write', 'Write config to net, flash, or terminal'), kw('memory', 'Save active configuration to the flash')], cmdWrite);
      add(t, [kw('copy', 'Copy from one file to another'), kw('running-config', 'Copy from current system configuration'), kw('startup-config', 'Copy to startup configuration')], cmdWrite);
      add(t, [kw('reload', 'Halt and reload system')], cmdReload);
      add(t, [kw('clear', 'Reset functions'), kw('conn', 'Clear connections')], (c) => { if (c.dev.state) delete c.dev.state.conns; });
      add(t, [kw('clear', ''), kw('xlate', 'Clear current translation information')], (c) => {
        if (c.dev.state?.conns) c.dev.state.conns = c.dev.state.conns.filter((x) => x.xlate !== 'dynamic');
      });
      add(t, [kw('clear', ''), kw('access-list', 'Clear access-list'), wordP('name', 'Access-list name'), kw('counters', 'Clear access-list counters')], (c) => { if (c.dev.state) delete c.dev.state.aclHits; });
      todo(t, ['clear']);
      todo(t, ['traceroute'], 'ERROR: % traceroute depuis le pare-feu non géré : utilisez tracert depuis un laptop.');
      todo(t, ['packet-tracer'], 'ERROR: % packet-tracer non géré : le diagnostic des pings du simulateur explique déjà chaque blocage.');
      todo(t, ['capture']);
      todo(t, ['debug']);
    } else {
      todo(t, ['show'], 'ERROR: % Passez d\'abord en mode privilégié (enable).');
    }
    return t;
  });
}

function addModeCommands(t: Tree) {
  add(t, [kw('exit', 'Exit from configuration mode')], (c) => {
    if (c.s.mode === 'config') c.s.mode = 'priv';
    else toConfig(c.s);
  });
  add(t, [kw('end', 'Exit from configure mode')], (c) => { toConfig(c.s); c.s.mode = 'priv'; });
  // Comme sur un pare-feu : les commandes show fonctionnent directement en mode configuration.
  add(t, [kw('show', 'Show running system information')], undefined, { delegate: () => execTree(true).children.find((n) => n.word === 'show')! });
}

function configTree(): Tree {
  return cached('config', () => {
    const t = root<Ctx>();
    const no = kw('no', 'Negate a command or set its defaults');
    add(t, [kw('hostname', 'Change host name'), wordP('name', 'New name for this host')], (c, a) => {
      if (!/^[A-Za-z]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(a.name!) || a.name!.length > 63) fail(c, 'ERROR: % Invalid hostname');
      else c.dev.running.hostname = a.name!;
    });
    add(t, [no, kw('hostname', 'Change host name')], (c) => { c.dev.running.hostname = FW_HOSTNAME; });
    add(t, [kw('interface', 'Select an interface to configure'), ...IF_STEPS], (c, a) => {
      c.s.mode = 'config-if';
      c.s.iface = `GigabitEthernet${a.num}`;
    });
    // route <interface> <réseau> <masque> <passerelle> [métrique]
    const route = [kw('route', 'Configure a static route for an interface'), ifnameP(), ipP('net', 'IP destination address'), maskP('mask', 'IP destination mask'), ipP('gw', 'IP address of the gateway')];
    const metric: Step = { param: 'metric', label: '<1-255>', help: 'Distance metric for this route, default is 1', match: (x) => /^\d+$/.test(x) && +x >= 1 && +x <= 255 };
    add(t, route, cmdRoute);
    add(t, [...route, metric], cmdRoute);
    add(t, [no, ...route], cmdNoRoute);
    add(t, [no, ...route, metric], cmdNoRoute);
    // access-list NOM extended …
    const al = [kw('access-list', 'Configure an access control element'), wordP('acl', 'Access list identifier')];
    for (const [steps, desc] of aclPaths()) {
      add(t, [...al, kw('extended', 'Configure access policy for IP traffic through the system'), ...steps], (c, a) => aclAdd(c, a, desc, false));
      add(t, [no, ...al, kw('extended', ''), ...steps], (c, a) => aclAdd(c, a, desc, true));
    }
    add(t, [...al, kw('remark', 'Specify a comment (remark) for the access-list'), lineP('text', 'Comment text')], (c, a) => {
      const acl = getAcl(c, a.acl!);
      acl.entries.push({ seq: nextSeq(acl), action: 'permit', src: { any: true }, remark: a.text!.slice(0, 100) });
    });
    todo(t, ['access-list', ANY, 'standard'], 'ERROR: % Le simulateur gère les ACL extended du pare-feu : access-list <nom> extended permit|deny …');
    add(t, [kw('clear', 'Clear'), kw('configure', 'Clear configuration'), kw('access-list', 'Clear an access-list'), wordP('acl', 'Access list identifier')], (c, a) => {
      const acls = c.dev.running.acls;
      if (acls) delete acls[a.acl!];
      c.dev.running.accessGroups = (c.dev.running.accessGroups ?? []).filter((g) => g.acl !== a.acl);
    });
    add(t, [no, kw('access-list', ''), wordP('acl', 'Access list identifier')], (c) => {
      fail(c, 'ERROR: % Incomplete command');
      tell(c, 'Pour supprimer une ligne : no access-list <nom> extended … (la ligne entière). Pour supprimer toute l\'ACL : clear configure access-list <nom>.');
    });
    // access-group NOM in interface IFNAME
    const ag = [kw('access-group', 'Configure an access group'), wordP('acl', 'Access-list name'), kw('in', 'Filter on inbound traffic'), kw('interface', 'Specify interface'), ifnameP()];
    add(t, ag, cmdAccessGroup);
    add(t, [no, ...ag], (c, a) => {
      c.dev.running.accessGroups = (c.dev.running.accessGroups ?? []).filter((g) => !(g.acl === a.acl && g.ifname === a.ifname));
    });
    todo(t, ['access-group', ANY, 'out'], 'ERROR: % access-group … out non géré : appliquez l\'ACL en entrée (in) de l\'interface par laquelle le trafic arrive.');
    todo(t, ['access-group', ANY, 'global']);
    // object network
    const obj = [kw('object', 'Configure an object'), kw('network', 'Specifies a host, subnet or range IP addresses'), wordP('name', 'Specifies object ID')];
    add(t, obj, (c, a) => {
      const objs = (c.dev.running.objects ??= {});
      objs[a.name!] ??= {};
      c.s.mode = 'config-network-object';
      c.s.object = a.name!;
    });
    add(t, [no, ...obj], (c, a) => { if (c.dev.running.objects) delete c.dev.running.objects[a.name!]; });
    todo(t, ['object', 'service']);
    todo(t, ['object-group']);
    // enable password
    add(t, [kw('enable', 'Configure password for the enable command'), kw('password', 'Assign the privileged level password'), wordP('pw', 'The enable password')], (c, a) => { c.dev.running.enableSecret = hashSecret(a.pw!); });
    add(t, [no, kw('enable', ''), kw('password', '')], (c) => { delete c.dev.running.enableSecret; });
    todo(t, ['nat'], 'ERROR: % NAT manuelle (twice NAT) non gérée : utilisez la NAT d\'objet (object network …, puis nat (inside,outside) dynamic interface).');
    todo(t, ['same-security-traffic'], 'ERROR: % same-security-traffic non géré : donnez des niveaux de sécurité différents, ou autorisez le trafic par une ACL.');
    for (const w of ['policy-map', 'class-map', 'service-policy']) {
      todo(t, [w], 'ERROR: % Non géré : le simulateur suit déjà les pings comme des connexions (comme avec inspect icmp sur un vrai pare-feu).');
    }
    for (const w of ['ssh', 'telnet', 'http']) todo(t, [w], 'ERROR: % L\'administration à distance du pare-feu n\'est pas gérée : utilisez sa console.');
    for (const w of ['dhcpd', 'icmp', 'logging', 'names', 'username', 'aaa', 'crypto', 'failover', 'mtu', 'timeout', 'dns', 'domain-name', 'banner']) todo(t, [w]);
    addModeCommands(t);
    return t;
  });
}

function ifTree(): Tree {
  return cached('if', () => {
    const t = root<Ctx>();
    const no = kw('no', 'Negate a command or set its defaults');
    add(t, [kw('nameif', 'Assign name to interface'), { param: 'name', label: 'WORD', help: 'Name of interface (up to 48 characters)', match: (x) => /^[A-Za-z][\w-]{0,47}$/.test(x) }], (c, a) => {
      const i = cur(c);
      if (!i) return;
      const name = a.name!;
      const other = Object.entries(c.dev.running.interfaces).find(([n, x]) => n !== c.s.iface && x.nameif === name);
      if (other) {
        fail(c, `ERROR: Name "${name}" is already used by interface ${other[0]}`);
        return;
      }
      i.nameif = name;
      i.securityLevel = defaultLevel(name);
      print(c, `INFO: Security level for "${name}" set to ${i.securityLevel} by default.`);
    });
    add(t, [no, kw('nameif', 'Assign name to interface')], (c) => {
      const i = cur(c);
      if (!i) return;
      delete i.nameif;
      delete i.securityLevel;
    });
    add(t, [kw('security-level', 'Specify security level for this interface'), { param: 'lvl', label: '<0-100>', help: 'Security level', match: (x) => /^\d+$/.test(x) && +x <= 100 }], (c, a) => {
      const i = cur(c);
      if (i) i.securityLevel = Number(a.lvl);
    });
    add(t, [no, kw('security-level', 'Specify security level for this interface')], (c) => { const i = cur(c); if (i) i.securityLevel = 0; });
    add(t, [kw('ip', 'Configure IP address'), kw('address', 'Configure IP address'), ipP('ip', 'IP address'), maskP('mask', 'Netmask')], cmdIp);
    add(t, [no, kw('ip', ''), kw('address', '')], (c) => { const i = cur(c); if (i) delete i.ip; });
    add(t, [kw('shutdown', 'Shutdown the selected interface')], (c) => { const i = cur(c); if (i) i.shutdown = true; });
    add(t, [no, kw('shutdown', 'Shutdown the selected interface')], (c) => { const i = cur(c); if (i) i.shutdown = false; });
    add(t, [kw('description', 'Interface specific description'), lineP('text', 'Up to 200 characters')], (c, a) => { const i = cur(c); if (i) i.description = a.text!.slice(0, 200); });
    add(t, [no, kw('description', '')], (c) => { const i = cur(c); if (i) delete i.description; });
    todo(t, ['ip', 'address', ipP('ip', 'IP address'), maskP('mask', 'Netmask'), 'standby']);
    todo(t, ['ip', 'address', 'dhcp'], 'ERROR: % Adresse DHCP non gérée sur le pare-feu : utilisez une adresse fixe.');
    for (const w of ['speed', 'duplex', 'mtu', 'management-only', 'vlan', 'channel-group']) todo(t, [w]);
    addModeCommands(t);
    return t;
  });
}

function objectTree(): Tree {
  return cached('object', () => {
    const t = root<Ctx>();
    const no = kw('no', 'Negate a command or set its defaults');
    add(t, [kw('host', 'Enter an IP address'), ipP('ip', 'Host address')], (c, a) => { const o = obj(c); o.host = a.ip!; delete o.subnet; });
    add(t, [kw('subnet', 'Enter an IP address and mask'), ipP('ip', 'Network address'), maskP('mask', 'Netmask')], (c, a) => {
      const o = obj(c);
      if (o.nat?.type === 'static') {
        tell(c, 'Le simulateur gère le NAT statique d\'un hôte (host) seulement.');
        return;
      }
      o.subnet = { ip: networkOf(a.ip!, a.mask!), mask: a.mask! };
      delete o.host;
    });
    todo(t, ['range'], 'ERROR: % Plage d\'adresses non gérée : utilisez host ou subnet.');
    todo(t, ['fqdn']);
    const pair: Step = { param: 'pair', label: '(real_ifc,mapped_ifc)', help: 'Specify the real and mapped interfaces', match: (x) => /^\([\w-]+,[\w-]+\)$/.test(x) };
    add(t, [kw('nat', 'Enable NAT on a singleton object'), pair, kw('dynamic', 'Specify NAT type as dynamic'), kw('interface', 'Use interface address as mapped IP')], (c, a) => setNat(c, a.pair!, 'dynamic-interface'));
    add(t, [kw('nat', ''), pair, kw('static', 'Specify NAT type as static'), ipP('ip', 'Mapped IP address')], (c, a) => setNat(c, a.pair!, 'static', a.ip));
    add(t, [no, kw('nat', 'Enable NAT on a singleton object')], (c) => { delete obj(c).nat; });
    add(t, [no, kw('nat', ''), lineP('rest', '')], (c) => { delete obj(c).nat; });
    todo(t, ['nat', pair, 'dynamic', 'pat-pool']);
    add(t, [kw('description', 'Object description'), lineP('text', 'Up to 200 characters')], () => {});
    addModeCommands(t);
    return t;
  });
}

function treeFor(s: Session): Tree {
  switch (s.mode) {
    case 'user': return execTree(false);
    case 'priv': return execTree(true);
    case 'config': return configTree();
    case 'config-if': return ifTree();
    case 'config-network-object': return objectTree();
  }
}

// --- ACL ---------------------------------------------------------------------------
type Form = 'any' | 'host' | 'net';
type Op = AclPort['op'];
interface Desc { action: 'permit' | 'deny'; proto: 'ip' | 'icmp' | 'tcp' | 'udp'; src: Form; sop?: Op; dst: Form; dop?: Op; icmp?: string }

function addrSteps(side: 's' | 'd', f: Form): Step[] {
  const S = side === 's' ? 'source' : 'destination';
  if (f === 'any') return [kw('any', `Abbreviation for 0.0.0.0 and 0.0.0.0, ${S}`)];
  if (f === 'host') return [kw('host', `Use this keyword to configure a host IP address, ${S}`), ipP(`${side}ip`, `Host IP address, ${S}`)];
  return [ipP(`${side}ip`, `IP address, ${S}`), maskP(`${side}mask`, `Netmask, ${S}`)];
}

function portSteps(side: 's' | 'd', op: Op | undefined, proto: 'tcp' | 'udp'): Step[] {
  if (!op) return [];
  const p = (n: string): Step => ({ param: n, label: '<0-65535>', help: 'Port number or name', match: (x) => fwPort(proto, x) !== null });
  return [kw(op, `Port ${op}`), p(`${side}p1`), ...(op === 'range' ? [p(`${side}p2`)] : [])];
}

function aclPaths(): [Step[], Desc][] {
  const res: [Step[], Desc][] = [];
  const ops: (Op | undefined)[] = [undefined, 'eq', 'neq', 'gt', 'lt', 'range'];
  for (const action of ['permit', 'deny'] as const) {
    for (const proto of ['ip', 'icmp', 'tcp', 'udp'] as const) {
      const l4 = proto === 'tcp' || proto === 'udp';
      for (const src of ['any', 'host', 'net'] as Form[]) {
        for (const dst of ['any', 'host', 'net'] as Form[]) {
          for (const dop of l4 ? ops : [undefined]) {
            const base = [kw(action, action === 'permit' ? 'Specify a permit action' : 'Specify a deny action'), kw(proto, proto), ...addrSteps('s', src), ...addrSteps('d', dst), ...(l4 ? portSteps('d', dop, proto) : [])];
            res.push([base, { action, proto, src, dst, dop }]);
            if (proto === 'icmp') for (const ty of ICMP_TYPES) res.push([[...base, kw(ty, ty)], { action, proto, src, dst, icmp: ty }]);
          }
        }
      }
    }
  }
  return res;
}

function getAcl(c: Ctx, name: string) {
  const acls = (c.dev.running.acls ??= {});
  return (acls[name] ??= { type: 'extended', named: true, entries: [] });
}

function aclAdd(c: Ctx, a: Args, d: Desc, remove: boolean) {
  const addr = (side: 's' | 'd', f: Form): AclAddr => {
    if (f === 'any') return { any: true };
    const ip = a[`${side}ip`]!;
    if (f === 'host') return { ip, wildcard: '0.0.0.0' };
    const mask = a[`${side}mask`]!;
    const wc = ((~ipToInt(mask)) >>> 0);
    return { ip: networkOf(ip, mask), wildcard: [24, 16, 8, 0].map((s) => (wc >>> s) & 255).join('.') };
  };
  const port = (side: 's' | 'd', op: Op | undefined): AclPort | undefined => {
    if (!op || (d.proto !== 'tcp' && d.proto !== 'udp')) return undefined;
    const p1 = fwPort(d.proto, a[`${side}p1`]!)!;
    if (op !== 'range') return { op, ports: [p1] };
    const p2 = fwPort(d.proto, a[`${side}p2`]!)!;
    return { op, ports: [Math.min(p1, p2), Math.max(p1, p2)] };
  };
  if (d.src === 'net' && !isValidMask(a.smask!)) return;
  const e: AclEntry = { seq: 0, action: d.action, proto: d.proto, src: addr('s', d.src), dst: addr('d', d.dst) };
  const dp = port('d', d.dop);
  if (dp) e.dstPort = dp;
  if (d.icmp) e.icmpType = d.icmp;
  const same = (x: AclEntry) => JSON.stringify({ ...x, seq: 0 }) === JSON.stringify(e);
  const name = a.acl!;
  if (remove) {
    const acl = c.dev.running.acls?.[name];
    if (!acl || !acl.entries.some(same)) {
      fail(c, 'ERROR: % Specified access-list entry does not exist');
      return;
    }
    acl.entries = acl.entries.filter((x) => !same(x));
    return;
  }
  const acl = getAcl(c, name);
  if (acl.entries.some(same)) {
    print(c, `WARNING: <${name}> found duplicate element`);
    return;
  }
  acl.entries.push({ ...e, seq: nextSeq(acl) });
}

// --- Commandes ----------------------------------------------------------------------
function cur(c: Ctx) {
  return c.s.iface ? c.dev.running.interfaces[c.s.iface] : undefined;
}

function obj(c: Ctx) {
  const objs = (c.dev.running.objects ??= {});
  return (objs[c.s.object ?? ''] ??= {});
}

function toConfig(s: Session) {
  s.mode = 'config';
  s.iface = undefined;
  s.object = undefined;
}

const cmdEnable: Run = (c) => {
  if (c.s.mode === 'priv') return;
  const secret = c.dev.running.enableSecret;
  const ask = (cc: Ctx, tries: number) => {
    cc.s.pending = {
      prompt: 'Password: ', secret: true,
      answer: (c2, txt) => {
        if (!secret ? txt === '' : checkSecret(txt, secret)) c2.s.mode = 'priv';
        else if (tries < 2) ask(c2, tries + 1);
        else fail(c2, 'Invalid password');
      },
    };
  };
  if (!secret) tell(c, 'Aucun mot de passe enable : appuyez simplement sur Entrée.');
  ask(c, 0);
};

const cmdExit: Run = (c) => {
  c.s.mode = 'user';
  print(c, '', 'Logoff', '', 'Type help or \'?\' for a list of available commands.');
};

function nameUsed(c: Ctx, ifname: string): boolean {
  if (Object.values(c.dev.running.interfaces).some((i) => i.nameif === ifname)) return true;
  fail(c, `ERROR: % Interface « ${ifname} » inconnue : utilisez un nom défini par nameif (show nameif).`);
  return false;
}

const cmdRoute: Run = (c, a) => {
  if (!nameUsed(c, a.ifname!)) return;
  const net = a.net!;
  const mask = a.mask!;
  if (networkOf(net, mask) !== net) {
    fail(c, 'ERROR: % Inconsistent address and mask');
    return;
  }
  const list = (c.dev.running.fwRoutes ??= []);
  const r = { ifname: a.ifname!, network: net, mask, gateway: a.gw!, metric: a.metric ? Number(a.metric) : 1 };
  const i = list.findIndex((x) => x.network === net && x.mask === mask && x.gateway === r.gateway);
  if (i >= 0) list[i] = r;
  else list.push(r);
};

const cmdNoRoute: Run = (c, a) => {
  const list = c.dev.running.fwRoutes ?? [];
  const rest = list.filter((x) => !(x.ifname === a.ifname && x.network === a.net && x.mask === a.mask && x.gateway === a.gw));
  if (rest.length === list.length) fail(c, 'ERROR: % Route not found');
  c.dev.running.fwRoutes = rest;
};

const cmdAccessGroup: Run = (c, a) => {
  if (!nameUsed(c, a.ifname!)) return;
  if (!c.dev.running.acls?.[a.acl!]) {
    fail(c, `ERROR: access-list <${a.acl}> does not exist`);
    return;
  }
  const list = (c.dev.running.accessGroups ??= []).filter((g) => g.ifname !== a.ifname);
  list.push({ acl: a.acl!, ifname: a.ifname! });
  c.dev.running.accessGroups = list;
};

function setNat(c: Ctx, pair: string, type: 'dynamic-interface' | 'static', ip?: string) {
  const m = /^\(([\w-]+),([\w-]+)\)$/.exec(pair)!;
  const [real, mapped] = [m[1]!, m[2]!];
  const o = obj(c);
  if (!o.host && !o.subnet) {
    fail(c, 'ERROR: % Définissez d\'abord l\'objet : host <adresse> ou subnet <réseau> <masque>.');
    return;
  }
  if (type === 'static' && !o.host) {
    tell(c, 'Le simulateur gère le NAT statique d\'un hôte (host) seulement.');
    return;
  }
  for (const n of [real, mapped]) if (!Object.values(c.dev.running.interfaces).some((i) => i.nameif === n)) tell(c, `Attention : aucune interface ne s'appelle « ${n} » (nameif) pour l'instant.`);
  o.nat = { real, mapped, type, ...(ip ? { ip } : {}) };
}

const cmdIp: Run = (c, a) => {
  const i = cur(c);
  if (!i || !c.s.iface) return;
  const ip = a.ip!;
  const mask = a.mask!;
  if (maskToPrefix(mask) === 0 || !isHostAddress(ip, mask)) {
    fail(c, `ERROR: Bad mask ${maskHex(mask)} for address ${ip}`);
    return;
  }
  for (const [n, o] of Object.entries(c.dev.running.interfaces)) {
    if (n === c.s.iface || !o.ip) continue;
    if (sameSubnet(ip, o.ip.ip, ipToInt(o.ip.mask) < ipToInt(mask) ? o.ip.mask : mask)) {
      fail(c, `ERROR: This address conflicts with another interface (${n}).`);
      return;
    }
  }
  i.ip = { ip, mask };
  if (!i.nameif) tell(c, 'Adresse enregistrée, mais l\'interface n\'a pas de nameif : elle ne fera passer aucun trafic.');
};

const cmdPing: Run = (c, a) => {
  if (!isIpv4(a.target!)) {
    fail(c, `ERROR: % Invalid Hostname`);
    return;
  }
  const r = ping(c.net, c.dev.id, a.target!, 5, true);
  const marks = r.results.map((x) => (x.status === 'ok' ? '!' : x.status === 'unreachable' ? 'U' : '?')).join('');
  print(c, 'Type escape sequence to abort.', `Sending 5, 100-byte ICMP Echos to ${a.target}, timeout is 2 seconds:`);
  c.lines.push(marksLine(marks.replace(/\?/g, '.')));
  if (r.success) print(c, `Success rate is ${Math.round((r.success / 5) * 100)} percent (${r.success}/5), round-trip min/avg/max = 1/1/1 ms`);
  else print(c, 'Success rate is 0 percent (0/5)');
  c.lines.push(...diagLines(r.results));
};

const cmdWrite: Run = (c) => {
  saveConfig(c.dev);
  print(c, 'Building configuration...', `${configBytes(renderFwConfig(c.dev, c.dev.running))} bytes copied in 0.140 secs`, '[OK]');
};

const cmdReload: Run = (c) => {
  const go = (cc: Ctx) => {
    cc.s.pending = {
      prompt: 'Proceed with reload? [confirm] ',
      answer: (c3, t) => {
        if (t !== '' && !/^y/i.test(t)) return;
        reloadDevice(c3.net, c3.dev.id);
        c3.s.mode = 'user';
        tell(c3, c3.dev.startup ? 'Redémarrage : configuration rechargée depuis la startup-config.' : 'Redémarrage : aucune startup-config, retour à la configuration d\'usine.');
      },
    };
  };
  const modified = c.dev.startup ? !isSaved(c.dev) : JSON.stringify(c.dev.running) !== JSON.stringify(fwFactory());
  if (!modified) return go(c);
  c.s.pending = {
    prompt: 'System config has been modified. Save? [Y]es/[N]o: ',
    answer: (c2, t) => {
      if (/^y/i.test(t)) {
        saveConfig(c2.dev);
        print(c2, 'Building configuration...', '[OK]');
      }
      go(c2);
    },
  };
};

// --- Affichages --------------------------------------------------------------------
function runText(c: Ctx): string[] {
  const lines = renderFwConfig(c.dev, c.dev.running);
  return [': Saved', '', ...lines.slice(2)];
}

function showIfBrief(c: Ctx): string[] {
  settle(c.net);
  const topo = analyze(c.net);
  const lines = ['Interface                  IP-Address      OK? Method Status                Protocol'];
  for (const p of c.dev.ports) {
    const i = c.dev.running.interfaces[p.name];
    const st = ifState(topo, c.dev, p.name);
    const status = st === 'admin' ? 'administratively down' : st;
    lines.push(`${p.name.padEnd(27)}${(i?.ip?.ip ?? 'unassigned').padEnd(16)}YES ${(i?.ip ? 'manual' : 'unset').padEnd(7)}${status.padEnd(22)}${st === 'up' ? 'up' : 'down'}`);
  }
  return lines;
}

function showNameif(fw: FirewallDevice): string[] {
  const lines = ['Interface                Name                     Security'];
  for (const p of fw.ports) {
    const i = fw.running.interfaces[p.name];
    if (i?.nameif) lines.push(`${p.name.padEnd(25)}${i.nameif.padEnd(25)}${String(i.securityLevel ?? 0).padStart(3)}`);
  }
  return lines;
}

function showRoute(c: Ctx): string[] {
  settle(c.net);
  const topo = analyze(c.net);
  const routes = fwRoutes(topo, c.dev);
  const nm = (iface: string) => c.dev.running.interfaces[iface]?.nameif ?? iface;
  const def = routes.find((r) => r.prefix === 0);
  const lines = [
    'Codes: L - local, C - connected, S - static, * - candidate default',
    '',
    def ? `Gateway of last resort is ${def.nextHop} to network 0.0.0.0` : 'Gateway of last resort is not set',
    '',
  ];
  for (const r of routes) {
    if (r.type === 'S') lines.push(`S${r.prefix === 0 ? '*' : ' '}       ${r.network} ${r.mask} [1/0] via ${r.nextHop}, ${nm(r.iface)}`);
    else {
      lines.push(`C        ${r.network} ${r.mask} is directly connected, ${nm(r.iface)}`);
      const own = ipInterfacesRaw(c.dev).find((i) => i.iface === r.iface);
      if (own) lines.push(`L        ${own.ip} 255.255.255.255 is directly connected, ${nm(r.iface)}`);
    }
  }
  return lines;
}

// --- Session -------------------------------------------------------------------------
const SUFFIX: Record<Mode, string> = { user: '> ', priv: '# ', config: '(config)# ', 'config-if': '(config-if)# ', 'config-network-object': '(config-network-object)# ' };

export class FirewallTerminal implements Terminal {
  history: string[] = [];
  private s: Session = { mode: 'user' };

  constructor(private net: Network, private deviceId: string) {}

  private get dev(): FirewallDevice {
    const d = this.net.devices[this.deviceId];
    if (!d || d.kind !== 'firewall') throw new Error('Pare-feu introuvable');
    return d;
  }

  get mode(): Mode {
    return this.s.mode;
  }

  reset(): void {
    this.s = { mode: 'user' };
  }

  secret(): boolean {
    return !!this.s.pending?.secret;
  }

  prompt(): string {
    if (this.s.pending) return this.s.pending.prompt;
    return `${this.dev.running.hostname}${SUFFIX[this.s.mode]}`;
  }

  private ctx(): Ctx {
    return { net: this.net, dev: this.dev, s: this.s, lines: [] };
  }

  submit(raw: string): OutLine[] {
    const c = this.ctx();
    const p = this.s.pending;
    const echo: OutLine = { text: this.prompt() + (p?.secret ? '' : raw), kind: 'echo' };
    if (p) {
      this.s.pending = undefined;
      p.answer(c, p.secret ? raw : raw.trim());
      settle(this.net);
      return [echo, ...c.lines];
    }
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) return [echo];
    this.history.push(line);
    if (this.history.length > 100) this.history.shift();
    this.execute(c, line, this.prompt().length);
    settle(this.net);
    return [echo, ...c.lines];
  }

  private execute(c: Ctx, line: string, promptLen: number) {
    // Filtre « | include … » : commande réelle, non gérée. Le dire plutôt que de la refuser comme invalide.
    const bar = line.indexOf('|');
    if (bar > 0) {
      const left = parse(treeFor(this.s), line.slice(0, bar));
      if (left.ok && !left.node.unsupported) {
        fail(c, 'ERROR: % Les filtres après « | » (include, begin, grep…) ne sont pas gérés par le simulateur : tapez la commande sans « | … ».');
        return;
      }
    }
    let res = parse(treeFor(this.s), line);
    const first = tokenize(line)[0]?.start;
    // Sous-mode : une commande du mode config est acceptée. Mode config : les commandes du mode privilégié aussi.
    if (!res.ok && res.error === 'invalid' && res.pos === first && (this.s.mode === 'config-if' || this.s.mode === 'config-network-object')) {
      const g = parse(configTree(), line);
      if (g.ok) {
        toConfig(this.s);
        res = g;
      }
    }
    if (!res.ok && res.error === 'invalid' && res.pos === first && this.s.mode !== 'user' && this.s.mode !== 'priv') {
      const g = parse(execTree(true), line);
      if (g.ok && !['exit', 'disable', 'configure', 'enable'].includes(g.words[0] ?? '')) res = g;
    }
    if (!res.ok) {
      if (res.error === 'invalid') fail(c, ' '.repeat(promptLen + res.pos) + '^', 'ERROR: % Invalid input detected at \'^\' marker.');
      else if (res.error === 'incomplete') fail(c, 'ERROR: % Incomplete command');
      else fail(c, `ERROR: % Ambiguous command:  "${line.trim()}"`);
      return;
    }
    if (res.node.unsupported) {
      fail(c, res.node.unsupported);
      return;
    }
    res.node.run?.(c, res.args);
  }

  help(line: string): { lines: OutLine[]; keep: string } {
    if (this.s.pending) return { lines: [], keep: line };
    const echo: OutLine = { text: this.prompt() + line + '?', kind: 'echo' };
    const r = help(treeFor(this.s), line);
    if ('error' in r) {
      return { lines: [echo, ...(r.error === 'invalid' ? [err(' '.repeat(this.prompt().length + r.pos) + '^'), err('ERROR: % Invalid input detected at \'^\' marker.')] : [err('ERROR: % Ambiguous command')])], keep: line };
    }
    return { lines: [echo, ...r.lines.map(out)], keep: line };
  }

  complete(line: string): string {
    if (this.s.pending) return line;
    return complete(treeFor(this.s), line);
  }

  ctrlZ(line: string): OutLine[] {
    const echo: OutLine = { text: this.prompt() + line + '^Z', kind: 'echo' };
    this.s.pending = undefined;
    if (this.s.mode !== 'user' && this.s.mode !== 'priv') {
      toConfig(this.s);
      this.s.mode = 'priv';
    }
    return [echo];
  }

  ctrlC(line: string): OutLine[] {
    const echo: OutLine = { text: this.prompt() + line + '^C', kind: 'echo' };
    this.s.pending = undefined;
    return [echo];
  }
}
