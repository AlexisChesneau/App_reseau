// Étape 4 : commandes des services (DHCP, ACL, NAT, enable secret, SSH, lignes con / vty).

import {
  ICMP_TYPES, aclKindOf, broadcastOf, hashSecret, intToIp, ipToInt, isIpv4, isSecretHash, isValidMask, maskToPrefix, networkOf,
  nextSeq, normAddr, parsePort, prefixToMask, sameSubnet, showAcls, showNatTranslations, vtyOf,
  type Acl, type AclAddr, type AclEntry, type AclPort, type IosDevice, type LineConfig, type RouterDevice,
} from '../../engine';
import { add, root, type Node, type Step } from '../parser';
import {
  ROUTER_IF, cached, fail, ipP, kw, lineP, print, tell, todo, todoRest, wordP,
  type Ctx, type Kind, type Run, type Tree,
} from './common';

type ModeCmds = (t: Tree) => void;
const NOT_HANDLED_OUT = '% access-class … out non géré : le simulateur filtre les connexions entrantes (in).';
const L2 = '% Switch de niveau 2 : dans le simulateur, ce service se configure sur le routeur.';

// --- Paramètres ------------------------------------------------------------------
const stdNum = (t: string) => aclKindOf(t) === 'standard';
const extNum = (t: string) => aclKindOf(t) === 'extended';
const aclRef: Step = { param: 'acl', label: '<1-2699>', help: 'IP access list (standard or extended), or WORD access-list name', match: (t) => t.length > 0 };
const maskOrPrefix: Step = {
  param: 'mask', label: 'A.B.C.D', help: 'Network mask or prefix length (/nn)',
  match: (t) => isValidMask(t) || /^\/([0-9]|[12]\d|3[0-2])$/.test(t),
};
const secretSteps = (h: string): Step[][] => [
  [lineP('pw', h)],
  [kw('0', 'Specifies an UNENCRYPTED password will follow'), lineP('pw', h)],
  [kw('5', 'Specifies a MD5 HASHED secret will follow'), wordP('hash', 'WORD', 'The MD5 HASHED secret')],
];

// --- Exec : show / clear -----------------------------------------------------------
export function addServiceExec(t: Tree, kind: Kind, priv: boolean) {
  const sh = (steps: Step[], run: Run) => add(t, [kw('show', 'Show running system information'), ...steps], run);
  const acls: Run = (c, a) => {
    const lines = showAcls(c.dev, a.name);
    if (lines.length) print(c, ...lines);
    else tell(c, a.name ? `L'ACL ${a.name} n'existe pas (IOS n'affiche alors rien).` : 'Aucune ACL configurée (IOS n\'affiche alors rien).');
  };
  sh([kw('access-lists', 'List access lists')], acls);
  sh([kw('access-lists', ''), wordP('name', '<1-2699>', 'ACL number or name')], acls);
  sh([kw('ip', ''), kw('access-lists', 'List IP access lists')], acls);
  sh([kw('ip', ''), kw('access-lists', ''), wordP('name', '<1-2699>', 'ACL number or name')], acls);
  sh([kw('ip', ''), kw('ssh', 'Information on SSH')], (c) => print(c, ...showIpSsh(c.dev)));
  if (kind === 'router') {
    sh([kw('ip', ''), kw('nat', 'IP NAT information'), kw('translations', 'Translation entries')], (c) => {
      const lines = showNatTranslations(c.dev as RouterDevice);
      if (lines.length) print(c, ...lines);
      else tell(c, 'Aucune traduction NAT (IOS n\'affiche alors rien).');
    });
    todoRest(t, ['show', 'ip', 'nat'], '% Le simulateur gère « show ip nat translations » ; cette variante ne l\'est pas.');
    const dhcp = [kw('ip', ''), kw('dhcp', 'Show items in the DHCP database')];
    sh([...dhcp, kw('binding', 'DHCP address bindings')], (c) => print(c, ...showDhcpBinding(c.dev as RouterDevice)));
    sh([...dhcp, kw('pool', 'DHCP pools information')], (c) => {
      const lines = showDhcpPool(c.dev as RouterDevice);
      if (lines.length) print(c, ...lines);
      else tell(c, 'Aucun pool DHCP configuré (IOS n\'affiche alors rien).');
    });
    todoRest(t, ['show', 'ip', 'dhcp'], '% Le simulateur gère « show ip dhcp binding » et « show ip dhcp pool » ; cette variante ne l\'est pas.');
  } else {
    todoRest(t, ['show', 'ip', 'nat'], L2);
    todoRest(t, ['show', 'ip', 'dhcp'], L2);
  }
  if (!priv) return;
  const clear = kw('clear', 'Reset functions');
  add(t, [clear, kw('access-list', 'Clear access list statistical information'), kw('counters', 'Clear access list counters')], (c) => {
    if (c.dev.state) delete c.dev.state.aclHits;
  });
  if (kind === 'router') {
    add(t, [clear, kw('ip', 'IP'), kw('nat', 'Clear NAT'), kw('translation', 'Clear dynamic translation'), kw('*', 'Delete all dynamic translations')], (c) => {
      if (c.dev.state) delete c.dev.state.nat;
    });
    const bind = [clear, kw('ip', 'IP'), kw('dhcp', 'Delete items from the DHCP database'), kw('binding', 'Automatic address bindings')];
    add(t, [...bind, kw('*', 'Clear all automatic bindings')], (c) => {
      if (c.dev.state) delete c.dev.state.dhcpBindings;
    });
    add(t, [...bind, ipP('ip', 'IP address')], (c, a) => {
      const st = c.dev.state;
      if (!st?.dhcpBindings?.some((b) => b.ip === a.ip)) {
        fail(c, `% Address ${a.ip} not in any binding table`);
        return;
      }
      st.dhcpBindings = st.dhcpBindings.filter((b) => b.ip !== a.ip);
    });
  }
  todoRest(t, ['clear']);
}

// --- Configuration globale --------------------------------------------------------
export function addServiceConfig(t: Tree, kind: Kind) {
  const no = kw('no', 'Negate a command or set its defaults');
  // enable secret
  const en = [kw('enable', 'Modify enable password parameters'), kw('secret', 'Assign the privileged level secret (MAX of 25 characters)')];
  for (const s of secretSteps('The UNENCRYPTED (cleartext) \'enable\' secret')) add(t, [...en, ...s], cmdEnableSecret);
  add(t, [no, ...en], (c) => { delete c.dev.running.enableSecret; });
  todo(t, ['enable', 'password'], '% Le simulateur gère enable secret (mot de passe chiffré, recommandé) : enable secret <mot de passe>.');
  todoRest(t, ['enable']);

  // username
  const user = [kw('username', 'Establish User Name Authentication'), wordP('name', 'WORD', 'User name')];
  const priv: Step[] = [kw('privilege', 'Set user privilege level'), { param: 'priv', label: '<0-15>', help: 'User privilege level', match: (x) => /^\d+$/.test(x) && +x <= 15 }];
  for (const s of secretSteps('The UNENCRYPTED (cleartext) user secret')) {
    add(t, [...user, kw('secret', 'Specify the secret for the user'), ...s], cmdUsername);
    add(t, [...user, ...priv, kw('secret', 'Specify the secret for the user'), ...s], cmdUsername);
  }
  add(t, [no, kw('username', 'Establish User Name Authentication'), wordP('name', 'WORD', 'User name')], (c, a) => {
    const list = (c.dev.running.users ?? []).filter((u) => u.name !== a.name);
    if (list.length) c.dev.running.users = list;
    else delete c.dev.running.users;
  });
  add(t, [...user, kw('password', '')], undefined, { unsupported: '% Le simulateur gère username <nom> secret <mot de passe> (mot de passe chiffré, recommandé).' });
  add(t, [...user, ...priv, kw('password', '')], undefined, { unsupported: '% Le simulateur gère username <nom> privilege 15 secret <mot de passe>.' });

  // Nom de domaine, clés RSA, SSH
  const dom: Run = (c, a) => { c.dev.running.domainName = a.name!; };
  add(t, [kw('ip', ''), kw('domain-name', 'Define the default domain name'), wordP('name', 'WORD', 'Default domain name')], dom);
  add(t, [kw('ip', ''), kw('domain', 'IP DNS Resolver'), kw('name', 'Define the default domain name'), wordP('name', 'WORD', 'Default domain name')], dom);
  add(t, [no, kw('ip', ''), kw('domain-name', 'Define the default domain name')], (c) => { delete c.dev.running.domainName; });
  add(t, [no, kw('ip', ''), kw('domain', 'IP DNS Resolver'), kw('name', 'Define the default domain name')], (c) => { delete c.dev.running.domainName; });
  todoRest(t, ['ip', 'domain']);
  const gen = [kw('crypto', 'Encryption module'), kw('key', 'Long term key operations'), kw('generate', 'Generate new keys'), kw('rsa', 'Generate RSA keys')];
  const modulus: Step[] = [kw('modulus', 'Provide number of modulus bits on the command line'), { param: 'bits', label: '<360-4096>', help: 'size of the key modulus [360-4096]', match: (x) => /^\d+$/.test(x) && +x >= 360 && +x <= 4096 }];
  add(t, gen, cmdCryptoGenerate);
  add(t, [...gen, ...modulus], cmdCryptoGenerate);
  add(t, [...gen, kw('general-keys', 'Generate a general purpose RSA key pair for signing and encryption')], cmdCryptoGenerate);
  add(t, [...gen, kw('general-keys', ''), ...modulus], cmdCryptoGenerate);
  add(t, [kw('crypto', ''), kw('key', ''), kw('zeroize', 'Remove keys'), kw('rsa', 'Remove RSA keys')], cmdCryptoZeroize);
  todoRest(t, ['crypto']);
  add(t, [kw('ip', ''), kw('ssh', 'Configure ssh options'), kw('version', 'Specify protocol version to be supported'), { param: 'v', label: '<1-2>', help: 'Protocol version', match: (x) => x === '1' || x === '2' }], (c, a) => {
    const bits = c.dev.running.rsaBits;
    if (a.v === '1') {
      tell(c, 'SSH version 1 est obsolète : le simulateur ne gère que la version 2.');
      return;
    }
    if (!bits || bits < 768) {
      print(c, 'Please create RSA keys to enable SSH (and of atleast 768 bits for SSH v2).');
      return;
    }
    c.dev.running.sshVersion = 2;
  });
  add(t, [no, kw('ip', ''), kw('ssh', ''), kw('version', '')], (c) => { delete c.dev.running.sshVersion; });
  todoRest(t, ['ip', 'ssh']);

  // Lignes
  const line = kw('line', 'Configure a terminal line');
  for (const w of ['console', 'con']) {
    add(t, [line, kw(w, 'Primary terminal line'), { param: 'first', label: '<0-0>', help: 'First Line number', match: (x) => x === '0' }], (c) => enterLine(c, 'con'));
  }
  const vtyFirst: Step = { param: 'first', label: '<0-15>', help: 'First Line number', match: (x) => /^\d+$/.test(x) && +x <= 15 };
  const vtyLast: Step = { param: 'last', label: '<1-15>', help: 'Last Line number', match: (x) => /^\d+$/.test(x) && +x >= 1 && +x <= 15 };
  add(t, [line, kw('vty', 'Virtual terminal'), vtyFirst], cmdLineVty);
  add(t, [line, kw('vty', 'Virtual terminal'), vtyFirst, vtyLast], cmdLineVty);
  todoRest(t, ['line']);

  if (kind === 'switch') {
    add(t, [kw('ip', ''), kw('default-gateway', 'Specify default gateway (if not routing IP)'), ipP('gw', 'IP address of default gateway')], (c, a) => { c.dev.running.defaultGateway = a.gw!; });
    add(t, [no, kw('ip', ''), kw('default-gateway', 'Specify default gateway (if not routing IP)')], (c) => { delete c.dev.running.defaultGateway; });
    add(t, [no, kw('ip', ''), kw('default-gateway', ''), ipP('gw', 'IP address of default gateway')], (c) => { delete c.dev.running.defaultGateway; });
    todoRest(t, ['ip', 'dhcp'], L2);
    todoRest(t, ['ip', 'nat'], L2);
  } else {
    todo(t, ['ip', 'default-gateway'], '% Sur un routeur, utilisez une route par défaut : ip route 0.0.0.0 0.0.0.0 <passerelle>.');
    addDhcpConfig(t);
    addNatConfig(t);
  }
  addAclConfig(t);
}

function secretFrom(c: Ctx, a: Record<string, string>): string | null {
  if (a.hash !== undefined) {
    if (!isSecretHash(a.hash)) {
      fail(c, 'ERROR: The secret you entered is not a valid encrypted secret.', 'To enter an UNENCRYPTED secret, do not specify type 5 encryption.', 'When you properly enter an UNENCRYPTED secret, it will be encrypted.');
      return null;
    }
    return a.hash;
  }
  const pw = a.pw!.trim();
  if (pw.length > 25) {
    fail(c, '% Le simulateur limite le mot de passe à 25 caractères.');
    return null;
  }
  return hashSecret(pw);
}

const cmdEnableSecret: Run = (c, a) => {
  const h = secretFrom(c, a);
  if (h) c.dev.running.enableSecret = h;
};

const cmdUsername: Run = (c, a) => {
  const h = secretFrom(c, a);
  if (!h) return;
  const list = (c.dev.running.users ??= []);
  const u = { name: a.name!, secret: h, ...(a.priv !== undefined ? { privilege: Number(a.priv) } : {}) };
  const i = list.findIndex((x) => x.name === u.name);
  if (i >= 0) list[i] = u;
  else list.push(u);
};

const defaultHost = (d: IosDevice) => (d.kind === 'router' ? 'Router' : 'Switch');

const cmdCryptoGenerate: Run = (c, a) => {
  const cfg = c.dev.running;
  if (cfg.hostname === defaultHost(c.dev)) {
    fail(c, `% Please define a hostname other than ${defaultHost(c.dev)}.`);
    return;
  }
  if (!cfg.domainName) {
    fail(c, '% Please define a domain-name first.');
    return;
  }
  const keyName = `${cfg.hostname}.${cfg.domainName}`;
  const generate = (cc: Ctx, bits: number) => {
    const was = !!cc.dev.running.rsaBits;
    cc.dev.running.rsaBits = bits;
    print(cc, `% Generating ${bits} bit RSA keys, keys will be non-exportable...`, `[OK] (elapsed time was ${bits > 1024 ? 3 : 1} seconds)`);
    if (!was) cc.lines.push({ text: '%SSH-5-ENABLED: SSH 1.99 has been enabled', kind: 'log' });
    if (bits < 768) tell(cc, 'Clé de moins de 768 bits : SSH version 2 sera impossible. Utilisez 1024 bits ou plus.');
  };
  const choose = (cc: Ctx) => {
    print(cc, `The name for the keys will be: ${keyName}`);
    if (a.bits) {
      print(cc, '', `% The key modulus size is ${a.bits} bits`);
      generate(cc, Number(a.bits));
      return;
    }
    print(cc, 'Choose the size of the key modulus in the range of 360 to 4096 for your', '  General Purpose Keys. Choosing a key modulus greater than 512 may take', '  a few minutes.', '');
    cc.s.pending = {
      prompt: 'How many bits in the modulus [512]: ',
      answer: (c2, txt) => {
        const bits = txt === '' ? 512 : Number(txt);
        if (!Number.isInteger(bits) || bits < 360 || bits > 4096) {
          fail(c2, '% You must specify a number between 360 and 4096.');
          return;
        }
        generate(c2, bits);
      },
    };
  };
  if (cfg.rsaBits) {
    print(c, `% You already have RSA keys defined named ${keyName}.`);
    c.s.pending = {
      prompt: '% Do you really want to replace them? [yes/no]: ',
      answer: (cc, txt) => { if (/^y(es?)?$/i.test(txt)) choose(cc); },
    };
    return;
  }
  choose(c);
};

const cmdCryptoZeroize: Run = (c) => {
  if (!c.dev.running.rsaBits) {
    fail(c, '% No Signature RSA Keys found in configuration.');
    return;
  }
  print(c, '% All keys will be removed.', '% All router certs issued using these keys will also be removed.');
  c.s.pending = {
    prompt: 'Do you really want to remove these keys? [yes/no]: ',
    answer: (cc, txt) => {
      if (!/^y(es?)?$/i.test(txt)) return;
      delete cc.dev.running.rsaBits;
      delete cc.dev.running.sshVersion;
      cc.lines.push({ text: '%SSH-5-DISABLED: SSH 1.99 has been disabled', kind: 'log' });
    },
  };
};

function enterLine(c: Ctx, line: 'con' | 'vty') {
  c.s.mode = 'config-line';
  c.s.line = line;
  c.s.iface = undefined;
}

const cmdLineVty: Run = (c, a) => {
  const first = Number(a.first);
  const last = a.last === undefined ? first : Number(a.last);
  if (last < first) {
    fail(c, '% Invalid line range');
    return;
  }
  if (!(first === 0 && (last === 4 || last === 15))) {
    tell(c, 'Le simulateur configure toutes les lignes vty ensemble (comme line vty 0 4).');
  }
  const vty = (c.dev.running.vty ??= { ...vtyOf(c.dev) });
  if (first === 0 && last === 15) vty.upTo15 = true;
  enterLine(c, 'vty');
};

// --- Mode (config-line) -----------------------------------------------------------
function lineCfg(c: Ctx): LineConfig {
  if (c.s.line === 'con') return (c.dev.running.con ??= {});
  return (c.dev.running.vty ??= { ...vtyOf(c.dev) });
}

export function lineTree(kind: Kind, modeCmds: ModeCmds): Tree {
  return cached(`line-${kind}`, () => {
    const t = root<Ctx>();
    const no = kw('no', 'Negate a command or set its defaults');
    add(t, [kw('password', 'Set a password'), lineP('pw', 'The UNENCRYPTED (cleartext) line password')], (c, a) => { lineCfg(c).password = a.pw!.trim(); });
    add(t, [no, kw('password', 'Set a password')], (c) => { delete lineCfg(c).password; });
    add(t, [kw('login', 'Enable password checking')], (c) => {
      const l = lineCfg(c);
      l.login = 'line';
      if (!l.password) print(c, '% Login disabled on line, until \'password\' is set');
    });
    add(t, [kw('login', ''), kw('local', 'Local password checking')], (c) => { lineCfg(c).login = 'local'; });
    add(t, [no, kw('login', 'Enable password checking')], (c) => { delete lineCfg(c).login; });
    todoRest(t, ['login']);
    const tr = [kw('transport', 'Define transport protocols for line'), kw('input', 'Define which protocols to use when connecting to the terminal server')];
    const setTr = (v: LineConfig['transport']): Run => (c) => {
      if (c.s.line !== 'vty') {
        tell(c, 'transport input se configure sur les lignes vty (line vty 0 4).');
        return;
      }
      lineCfg(c).transport = v;
    };
    add(t, [...tr, kw('ssh', 'TCP/IP SSH protocol')], setTr('ssh'));
    add(t, [...tr, kw('telnet', 'TCP/IP Telnet protocol')], setTr('telnet'));
    add(t, [...tr, kw('ssh', ''), kw('telnet', 'TCP/IP Telnet protocol')], setTr('all'));
    add(t, [...tr, kw('telnet', ''), kw('ssh', 'TCP/IP SSH protocol')], setTr('all'));
    add(t, [...tr, kw('all', 'All protocols')], setTr('all'));
    add(t, [...tr, kw('none', 'No protocols')], setTr('none'));
    add(t, [no, kw('transport', ''), kw('input', '')], (c) => { delete lineCfg(c).transport; });
    todoRest(t, ['transport']);
    const ac = [kw('access-class', 'Filter connections based on an IP access list'), aclRef];
    add(t, [...ac, kw('in', 'Filter incoming connections')], (c, a) => {
      if (c.s.line !== 'vty') {
        tell(c, 'access-class se configure sur les lignes vty (line vty 0 4).');
        return;
      }
      if (aclKindOf(a.acl!) === 'extended') tell(c, 'Le simulateur ne vérifie access-class qu\'avec l\'adresse source : utilisez de préférence une ACL standard.');
      lineCfg(c).accessClass = a.acl!;
    });
    add(t, [...ac, kw('out', '')], undefined, { unsupported: NOT_HANDLED_OUT });
    add(t, [no, kw('access-class', 'Filter connections based on an IP access list'), aclRef, kw('in', 'Filter incoming connections')], (c) => { delete lineCfg(c).accessClass; });
    todo(t, ['exec-timeout']);
    todo(t, ['logging']);
    todo(t, ['history']);
    todo(t, ['privilege']);
    todo(t, ['speed']);
    todo(t, ['session-timeout']);
    modeCmds(t);
    return t;
  });
}

// --- DHCP --------------------------------------------------------------------------
function addDhcpConfig(t: Tree) {
  const no = kw('no', 'Negate a command or set its defaults');
  const dhcp = [kw('ip', ''), kw('dhcp', 'Configure DHCP server and relay parameters')];
  const exc = [...dhcp, kw('excluded-address', 'Prevent DHCP from assigning certain addresses'), ipP('low', 'Low IP address')];
  const addExc: Run = (c, a) => {
    const high = a.high;
    if (high && ipToInt(high) < ipToInt(a.low!)) {
      fail(c, '% Invalid address range');
      return;
    }
    const list = (c.dev.running.dhcpExcluded ??= []);
    if (!list.some((e) => e.low === a.low && e.high === high)) list.push(high ? { low: a.low!, high } : { low: a.low! });
  };
  add(t, exc, addExc);
  add(t, [...exc, ipP('high', 'High IP address')], addExc);
  const noExc: Run = (c, a) => {
    const list = (c.dev.running.dhcpExcluded ?? []).filter((e) => !(e.low === a.low && e.high === a.high));
    if (list.length) c.dev.running.dhcpExcluded = list;
    else delete c.dev.running.dhcpExcluded;
  };
  add(t, [no, ...exc], noExc);
  add(t, [no, ...exc, ipP('high', 'High IP address')], noExc);
  const pool = [...dhcp, kw('pool', 'Configure DHCP address pools'), wordP('name', 'WORD', 'Pool name')];
  add(t, pool, (c, a) => {
    const pools = (c.dev.running.dhcpPools ??= {});
    pools[a.name!] ??= {};
    c.s.mode = 'dhcp-config';
    c.s.pool = a.name!;
    c.s.iface = undefined;
  });
  add(t, [no, ...pool], (c, a) => {
    const pools = c.dev.running.dhcpPools;
    if (!pools?.[a.name!]) {
      fail(c, `%DHCP pool ${a.name} does not exist.`);
      return;
    }
    delete pools[a.name!];
    if (!Object.keys(pools).length) delete c.dev.running.dhcpPools;
  });
  todoRest(t, ['ip', 'dhcp']);
}

export function dhcpTree(modeCmds: ModeCmds): Tree {
  return cached('dhcp', () => {
    const t = root<Ctx>();
    const no = kw('no', 'Negate a command or set its defaults');
    add(t, [kw('network', 'Network number and mask'), ipP('net', 'Network number in dotted-decimal notation'), maskOrPrefix], (c, a) => {
      const mask = a.mask!.startsWith('/') ? prefixToMask(Number(a.mask!.slice(1))) : a.mask!;
      if (!isValidMask(mask) || maskToPrefix(mask) === 0) {
        fail(c, '% Invalid mask');
        return;
      }
      const net = networkOf(a.net!, mask);
      for (const [name, p] of Object.entries(c.dev.running.dhcpPools ?? {})) {
        if (name === c.s.pool || !p.network || !p.mask) continue;
        const shorter = ipToInt(p.mask) < ipToInt(mask) ? p.mask : mask;
        if (sameSubnet(net, p.network, shorter)) {
          fail(c, `% ${net} / ${maskToPrefix(mask)} overlaps with pool ${name}`);
          return;
        }
      }
      if (net !== a.net) tell(c, `Le réseau ${a.net}/${maskToPrefix(mask)} est enregistré comme ${net} (adresse du réseau).`);
      Object.assign(pool(c), { network: net, mask });
    });
    add(t, [no, kw('network', 'Network number and mask')], (c) => { const p = pool(c); delete p.network; delete p.mask; });
    add(t, [no, kw('network', ''), ipP('net', 'Network number'), maskOrPrefix], (c) => { const p = pool(c); delete p.network; delete p.mask; });
    const list = (name: string, label: string): Run => (c, a) => {
      const extra = a.rest?.trim();
      if (extra) {
        if (!extra.split(/\s+/).every(isIpv4)) {
          fail(c, '% Invalid input detected.');
          return;
        }
        tell(c, `Le simulateur n'utilise que la première adresse (${a.ip}) : ${label}.`);
      }
      (pool(c) as Record<string, string>)[name] = a.ip!;
    };
    add(t, [kw('default-router', 'Default routers'), ipP('ip', 'Router\'s IP address')], list('defaultRouter', 'passerelle par défaut'));
    add(t, [kw('default-router', ''), ipP('ip', 'Router\'s IP address'), lineP('rest', 'Router\'s IP address')], list('defaultRouter', 'passerelle par défaut'));
    add(t, [no, kw('default-router', 'Default routers')], (c) => { delete pool(c).defaultRouter; });
    add(t, [kw('dns-server', 'DNS servers'), ipP('ip', 'Server\'s name or IP address')], list('dns', 'serveur DNS'));
    add(t, [kw('dns-server', ''), ipP('ip', 'Server\'s name or IP address'), lineP('rest', 'Server\'s name or IP address')], list('dns', 'serveur DNS'));
    add(t, [no, kw('dns-server', 'DNS servers')], (c) => { delete pool(c).dns; });
    todo(t, ['domain-name'], '% Non géré : pas de DNS dans le simulateur.');
    todo(t, ['lease']);
    todo(t, ['option']);
    todo(t, ['netbios-name-server']);
    todo(t, ['host']);
    todo(t, ['hardware-address']);
    todo(t, ['client-identifier']);
    modeCmds(t);
    return t;
  });
}

function pool(c: Ctx) {
  const pools = (c.dev.running.dhcpPools ??= {});
  return (pools[c.s.pool ?? ''] ??= {});
}

// --- NAT ---------------------------------------------------------------------------
function addNatConfig(t: Tree) {
  const no = kw('no', 'Negate a command or set its defaults');
  const src = [kw('ip', ''), kw('nat', 'NAT configuration commands'), kw('inside', 'Inside address translation'), kw('source', 'Source address translation')];
  const st = [kw('static', 'Specify static local->global mapping'), ipP('local', 'Inside local IP address'), ipP('global', 'Inside global IP address')];
  add(t, [...src, ...st], (c, a) => {
    const nat = (c.dev.running.nat ??= { statics: [], overload: [] });
    const dupL = nat.statics.find((x) => x.local === a.local);
    const dupG = nat.statics.find((x) => x.global === a.global);
    if (dupL && dupL.global === a.global) return;
    if (dupL || dupG) {
      const d = (dupL ?? dupG)!;
      fail(c, `% similar static entry (${d.local} -> ${d.global}) already exists`);
      return;
    }
    nat.statics.push({ local: a.local!, global: a.global! });
  });
  add(t, [no, ...src, ...st], (c, a) => {
    const nat = c.dev.running.nat;
    if (!nat?.statics.some((x) => x.local === a.local && x.global === a.global)) {
      fail(c, '% Translation not found');
      return;
    }
    nat.statics = nat.statics.filter((x) => !(x.local === a.local && x.global === a.global));
    cleanNat(c.dev as RouterDevice);
  });
  const list = [kw('list', 'Specify access list describing local addresses'), aclRef, kw('interface', 'Specify interface for global address'), ...ROUTER_IF];
  add(t, [...src, ...list, kw('overload', 'Overload an address translation')], (c, a) => {
    const nat = (c.dev.running.nat ??= { statics: [], overload: [] });
    const iface = `GigabitEthernet${a.if}`;
    if (!c.dev.running.interfaces[iface]) {
      fail(c, `% Interface ${iface} inexistante.`);
      return;
    }
    if (!c.dev.running.acls?.[a.acl!]) tell(c, `L'ACL ${a.acl} n'existe pas encore : tant qu'elle n'existe pas, aucune adresse n'est traduite.`);
    const same = nat.overload.findIndex((o) => o.acl === a.acl);
    if (same >= 0) nat.overload[same] = { acl: a.acl!, iface };
    else nat.overload.push({ acl: a.acl!, iface });
  });
  // Sans overload : NAT dynamique (une seule adresse interne à la fois), non gérée.
  add(t, [...src, ...list], (c) => fail(c, '% Le simulateur gère la PAT : ajoutez overload à la fin (ip nat inside source list <acl> interface <interface> overload).'));
  add(t, [no, ...src, ...list, kw('overload', 'Overload an address translation')], (c, a) => {
    const nat = c.dev.running.nat;
    if (!nat?.overload.some((o) => o.acl === a.acl)) {
      fail(c, '% Translation not found');
      return;
    }
    nat.overload = nat.overload.filter((o) => o.acl !== a.acl);
    cleanNat(c.dev as RouterDevice);
  });
  todoRest(t, ['ip', 'nat', 'inside', 'source', 'list', '*', 'pool'], '% NAT dynamique avec pool non gérée : le simulateur gère le NAT statique et la PAT sur l\'interface (overload).');
  todoRest(t, ['ip', 'nat', 'inside', 'source', 'static', 'tcp'], '% Redirection de port non gérée : le simulateur gère le NAT statique d\'adresse (ip nat inside source static <local> <global>).');
  todoRest(t, ['ip', 'nat', 'inside', 'source', 'static', 'udp'], '% Redirection de port non gérée.');
  todoRest(t, ['ip', 'nat', 'pool'], '% NAT dynamique avec pool non gérée : le simulateur gère le NAT statique et la PAT sur l\'interface (overload).');
  todoRest(t, ['ip', 'nat', 'outside'], NOT_NAT);
  todoRest(t, ['ip', 'nat']);
}
const NOT_NAT = '% Le simulateur gère ip nat inside source (static ou list … overload).';

function cleanNat(r: RouterDevice) {
  const nat = r.running.nat;
  if (nat && !nat.statics.length && !nat.overload.length) delete r.running.nat;
}

// --- ACL ---------------------------------------------------------------------------
type AddrForm = 'any' | 'host' | 'net' | 'ip';
type Op = AclPort['op'];
interface AclDesc {
  action: 'permit' | 'deny';
  proto?: 'ip' | 'icmp' | 'tcp' | 'udp';
  src: AddrForm;
  sop?: Op;
  dst?: AddrForm;
  dop?: Op;
  icmp?: string;
  est?: boolean;
}

const OPS: Op[] = ['eq', 'neq', 'gt', 'lt', 'range'];
const OP_HELP: Record<Op, string> = { eq: 'Match only packets on a given port number', neq: 'Match only packets not on a given port number', gt: 'Match only packets with a greater port number', lt: 'Match only packets with a lower port number', range: 'Match only packets in the range of port numbers' };
const PROTO_HELP = { ip: 'Any Internet Protocol', icmp: 'Internet Control Message Protocol', tcp: 'Transmission Control Protocol', udp: 'User Datagram Protocol' };

function addrSteps(side: 's' | 'd', form: AddrForm): Step[] {
  const S = side === 's' ? 'source' : 'destination';
  switch (form) {
    case 'any': return [kw('any', `Any ${S} host`)];
    case 'host': return [kw('host', `A single ${S} host`), ipP(`${side}ip`, `${S[0]!.toUpperCase()}${S.slice(1)} address`)];
    case 'ip': return [ipP(`${side}ip`, 'Address to match')];
    case 'net': return [ipP(`${side}ip`, `${S[0]!.toUpperCase()}${S.slice(1)} address`), ipP(`${side}wc`, `${S[0]!.toUpperCase()}${S.slice(1)} wildcard bits`)];
  }
}

function portSteps(side: 's' | 'd', op: Op | undefined, proto: 'tcp' | 'udp'): Step[] {
  if (!op) return [];
  const p = (n: string): Step => ({ param: n, label: '<0-65535>', help: 'Port number', match: (x) => parsePort(proto, x) !== null });
  return [kw(op, OP_HELP[op]), p(`${side}p1`), ...(op === 'range' ? [p(`${side}p2`)] : [])];
}

/** Toutes les formes de ligne d'ACL (permit / deny …), avec la description de chacune. */
function aclPaths(type: 'standard' | 'extended'): [Step[], AclDesc][] {
  const out: [Step[], AclDesc][] = [];
  for (const action of ['permit', 'deny'] as const) {
    const head = kw(action, action === 'permit' ? 'Specify packets to forward' : 'Specify packets to reject');
    if (type === 'standard') {
      for (const src of ['any', 'host', 'ip', 'net'] as AddrForm[]) out.push([[head, ...addrSteps('s', src)], { action, src }]);
      continue;
    }
    for (const proto of ['ip', 'icmp', 'tcp', 'udp'] as const) {
      const pk = kw(proto, PROTO_HELP[proto]);
      const l4 = proto === 'tcp' || proto === 'udp';
      const ops = l4 ? [undefined, ...OPS] : [undefined];
      for (const src of ['any', 'host', 'net'] as AddrForm[]) {
        for (const sop of ops) {
          for (const dst of ['any', 'host', 'net'] as AddrForm[]) {
            for (const dop of ops) {
              const base = [head, pk, ...addrSteps('s', src), ...(l4 ? portSteps('s', sop, proto) : []), ...addrSteps('d', dst), ...(l4 ? portSteps('d', dop, proto) : [])];
              const desc: AclDesc = { action, proto, src, sop, dst, dop };
              out.push([base, desc]);
              if (proto === 'icmp') for (const ty of ICMP_TYPES) out.push([[...base, kw(ty, `${ty}`)], { ...desc, icmp: ty }]);
              if (proto === 'tcp') out.push([[...base, kw('established', 'Match established connections')], { ...desc, est: true }]);
            }
          }
        }
      }
    }
  }
  return out;
}

function buildEntry(c: Ctx, d: AclDesc, a: Record<string, string>, seq: number): AclEntry | null {
  const addr = (side: 's' | 'd', form: AddrForm): AclAddr => {
    if (form === 'any') return { any: true };
    const ip = a[`${side}ip`]!;
    if (form !== 'net') return { ip, wildcard: '0.0.0.0' };
    const wc = a[`${side}wc`]!;
    if (/^255\./.test(wc) && wc !== '255.255.255.255') {
      tell(c, `Attention : ${wc} ressemble à un masque de sous-réseau. Une ACL attend un masque générique (wildcard), par exemple 0.0.0.255 pour un /24.`);
    }
    return normAddr(ip, wc);
  };
  const port = (side: 's' | 'd', op: Op | undefined): AclPort | undefined => {
    if (!op || (d.proto !== 'tcp' && d.proto !== 'udp')) return undefined;
    const p1 = parsePort(d.proto, a[`${side}p1`]!)!;
    if (op !== 'range') return { op, ports: [p1] };
    const p2 = parsePort(d.proto, a[`${side}p2`]!)!;
    return { op, ports: [Math.min(p1, p2), Math.max(p1, p2)] };
  };
  const e: AclEntry = { seq, action: d.action, src: addr('s', d.src) };
  if (d.proto) {
    e.proto = d.proto;
    const sp = port('s', d.sop);
    if (sp) e.srcPort = sp;
    e.dst = addr('d', d.dst ?? 'any');
    const dp = port('d', d.dop);
    if (dp) e.dstPort = dp;
    if (d.icmp) e.icmpType = d.icmp;
    if (d.est) e.established = true;
  }
  return e;
}

const sameRule = (x: AclEntry, y: AclEntry) => {
  const strip = (e: AclEntry) => JSON.stringify({ ...e, seq: 0 });
  return strip(x) === strip(y);
};

function getAcl(c: Ctx, name: string, type: 'standard' | 'extended', named: boolean): Acl {
  const acls = (c.dev.running.acls ??= {});
  return (acls[name] ??= { type, named, entries: [] });
}

function insert(acl: Acl, e: AclEntry) {
  acl.entries.push(e);
  acl.entries.sort((x, y) => x.seq - y.seq);
}

function addAclConfig(t: Tree) {
  const no = kw('no', 'Negate a command or set its defaults');
  const al = kw('access-list', 'Add an access list entry');
  const std: Step = { param: 'num', label: '<1-99>', help: 'IP standard access list', match: stdNum };
  const ext: Step = { param: 'num', label: '<100-199>', help: 'IP extended access list', match: extNum };
  for (const [type, numP] of [['standard', std], ['extended', ext]] as const) {
    for (const [steps, desc] of aclPaths(type)) {
      add(t, [al, numP, ...steps], (c, a) => {
        const acl = getAcl(c, a.num!, type, false);
        const e = buildEntry(c, desc, a, nextSeq(acl));
        if (e && !acl.entries.some((x) => sameRule(x, e))) insert(acl, e);
      });
    }
    add(t, [al, numP, kw('remark', 'Access list entry comment'), lineP('text', 'Comment up to 100 characters')], (c, a) => {
      const acl = getAcl(c, a.num!, type, false);
      acl.entries.push({ seq: nextSeq(acl), action: 'permit', src: { any: true }, remark: a.text!.slice(0, 100) });
    });
  }
  const alNode = t.children.find((n) => n.word === 'access-list');
  if (alNode) attachLog(alNode);
  todoRest(t, ['access-list'], '% Le simulateur gère les ACL IP numérotées 1-99, 1300-1999 (standard) et 100-199, 2000-2699 (étendues).');
  const anyNum: Step = { param: 'num', label: '<1-2699>', help: 'Access list number', match: (x) => aclKindOf(x) !== null };
  const delAcl: Run = (c, a) => {
    const acls = c.dev.running.acls;
    if (!acls?.[a.num!]) return;
    if (a.rest) tell(c, `Attention : sur IOS, « no access-list ${a.num} … » supprime TOUTE l'ACL ${a.num}, pas seulement cette ligne.`);
    delete acls[a.num!];
    if (!Object.keys(acls).length) delete c.dev.running.acls;
  };
  add(t, [no, al, anyNum], delAcl);
  add(t, [no, al, anyNum, lineP('rest', '')], delAcl);

  // ACL nommées
  const ipacl = [kw('ip', ''), kw('access-list', 'Named access-list')];
  for (const type of ['standard', 'extended'] as const) {
    const nameP = wordP('name', type === 'standard' ? '<1-99>' : '<100-199>', `${type === 'standard' ? 'Standard' : 'Extended'} IP access-list number, or WORD Access-list name`);
    add(t, [...ipacl, kw(type, type === 'standard' ? 'Standard Access List' : 'Extended Access List'), nameP], (c, a) => {
      const name = a.name!;
      const numKind = aclKindOf(name);
      if (/^\d+$/.test(name) && numKind !== type) {
        fail(c, '% Invalid access list name.');
        return;
      }
      const cur = c.dev.running.acls?.[name];
      if (cur && cur.type !== type) {
        fail(c, `% A named ${cur.type} IP access list with this name already exists`);
        return;
      }
      getAcl(c, name, type, numKind === null);
      c.s.mode = type === 'standard' ? 'config-std-nacl' : 'config-ext-nacl';
      c.s.acl = name;
      c.s.iface = undefined;
    });
    add(t, [no, ...ipacl, kw(type, ''), nameP], (c, a) => {
      const acls = c.dev.running.acls;
      if (acls?.[a.name!]?.type === type) delete acls[a.name!];
      if (acls && !Object.keys(acls).length) delete c.dev.running.acls;
    });
  }
  todoRest(t, ['ip', 'access-list']);
}

export function aclTree(kind: Kind, type: 'standard' | 'extended', modeCmds: ModeCmds): Tree {
  return cached(`acl-${kind}-${type}`, () => {
    const t = root<Ctx>();
    const seqP: Step = { param: 'seq', label: '<1-2147483647>', help: 'Sequence Number', match: (x) => /^\d+$/.test(x) && +x >= 1 && +x <= 2147483647 };
    const no = kw('no', 'Negate a command or set its defaults');
    for (const [steps, desc] of aclPaths(type)) {
      const addRun: Run = (c, a) => {
        const acl = getAcl(c, c.s.acl!, type, aclKindOf(c.s.acl!) === null);
        const seq = a.seq !== undefined ? Number(a.seq) : nextSeq(acl);
        if (acl.entries.some((x) => x.remark === undefined && x.seq === seq)) {
          fail(c, '% Duplicate sequence number');
          return;
        }
        const e = buildEntry(c, desc, a, seq);
        if (!e) return;
        if (acl.entries.some((x) => sameRule(x, e))) {
          fail(c, '% Duplicate access list entry');
          return;
        }
        insert(acl, e);
      };
      add(t, steps, addRun);
      add(t, [seqP, ...steps], addRun);
      add(t, [no, ...steps], (c, a) => {
        const acl = c.dev.running.acls?.[c.s.acl!];
        if (!acl) return;
        const e = buildEntry(c, desc, a, 0);
        if (e) acl.entries = acl.entries.filter((x) => !sameRule(x, e));
      });
    }
    add(t, [kw('remark', 'Access list entry comment'), lineP('text', 'Comment up to 100 characters')], (c, a) => {
      const acl = getAcl(c, c.s.acl!, type, aclKindOf(c.s.acl!) === null);
      acl.entries.push({ seq: nextSeq(acl), action: 'permit', src: { any: true }, remark: a.text!.slice(0, 100) });
    });
    add(t, [no, seqP], (c, a) => {
      const acl = c.dev.running.acls?.[c.s.acl!];
      if (acl) acl.entries = acl.entries.filter((x) => x.remark !== undefined || x.seq !== Number(a.seq));
    });
    todo(t, ['evaluate']);
    todo(t, ['dynamic']);
    modeCmds(t);
    attachLog(t);
    return t;
  });
}

/** « log » en fin de ligne d'ACL : réel sur IOS, non géré ici. */
export function attachLog(t: Node<Ctx>) {
  const seen = new Set<Node<Ctx>>();
  const walk = (n: Node<Ctx>) => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const ch of n.children) walk(ch);
    const isAclEnd = n.run && n.children.every((ch) => ch.word !== 'log') && /^(any|A\.B\.C\.D|<0-65535>|established|echo|echo-reply|unreachable|time-exceeded)$/.test(n.word);
    if (isAclEnd) n.children.push({ kind: 'kw', word: 'log', help: '', unsupported: '% Option log non gérée : pas de journal dans le simulateur (retirez « log »).', children: [] });
  };
  walk(t);
}

// --- Interface ---------------------------------------------------------------------
export function addServiceIf(t: Tree, kind: Kind, l3: boolean) {
  const no = kw('no', 'Negate a command or set its defaults');
  const ip = kw('ip', 'Interface Internet Protocol config commands');
  if (kind === 'switch' || !l3) {
    todoRest(t, ['ip', 'helper-address'], L2);
    todoRest(t, ['ip', 'access-group'], '% Non géré sur un switch dans le simulateur : appliquez l\'ACL sur une interface du routeur (ou access-class sur les lignes vty).');
    todoRest(t, ['ip', 'nat'], L2);
    return;
  }
  add(t, [ip, kw('helper-address', 'Specify a destination address for UDP broadcasts'), ipP('ip', 'IP destination address')], (c, a) => {
    const i = c.dev.running.interfaces[c.s.iface!]!;
    const list = (i.helpers ??= []);
    if (!list.includes(a.ip!)) list.push(a.ip!);
  });
  const noHelper: Run = (c, a) => {
    const i = c.dev.running.interfaces[c.s.iface!]!;
    const list = (i.helpers ?? []).filter((h) => a.ip !== undefined && h !== a.ip);
    if (list.length) i.helpers = list;
    else delete i.helpers;
  };
  add(t, [no, ip, kw('helper-address', 'Specify a destination address for UDP broadcasts')], noHelper);
  add(t, [no, ip, kw('helper-address', ''), ipP('ip', 'IP destination address')], noHelper);
  const ag = [ip, kw('access-group', 'Specify access control for packets'), aclRef];
  const setGroup = (dir: 'in' | 'out'): Run => (c, a) => {
    const i = c.dev.running.interfaces[c.s.iface!]!;
    if (dir === 'in') i.aclIn = a.acl!;
    else i.aclOut = a.acl!;
    if (!c.dev.running.acls?.[a.acl!]) tell(c, `L'ACL ${a.acl} n'existe pas encore : tant qu'elle n'existe pas, tout le trafic passe.`);
  };
  add(t, [...ag, kw('in', 'inbound packets')], setGroup('in'));
  add(t, [...ag, kw('out', 'outbound packets')], setGroup('out'));
  const unGroup = (dir: 'in' | 'out'): Run => (c) => {
    const i = c.dev.running.interfaces[c.s.iface!]!;
    if (dir === 'in') delete i.aclIn;
    else delete i.aclOut;
  };
  for (const dir of ['in', 'out'] as const) {
    add(t, [no, ip, kw('access-group', 'Specify access control for packets'), aclRef, kw(dir, '')], unGroup(dir));
    add(t, [no, ip, kw('access-group', ''), kw(dir, '')], unGroup(dir));
  }
  const nat = [ip, kw('nat', 'NAT interface commands')];
  add(t, [...nat, kw('inside', 'Inside interface for address translation')], (c) => { c.dev.running.interfaces[c.s.iface!]!.nat = 'inside'; });
  add(t, [...nat, kw('outside', 'Outside interface for address translation')], (c) => { c.dev.running.interfaces[c.s.iface!]!.nat = 'outside'; });
  for (const side of ['inside', 'outside'] as const) {
    add(t, [no, ip, kw('nat', 'NAT interface commands'), kw(side, '')], (c) => {
      const i = c.dev.running.interfaces[c.s.iface!]!;
      if (i.nat === side) delete i.nat;
    });
  }
  todoRest(t, ['ip', 'nat']);
}

// --- Affichages --------------------------------------------------------------------
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function iosDate(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours() % 12 || 12;
  return `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, '0')} ${d.getFullYear()} ${String(h).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}

function clientId(mac: string): string {
  const h = '01' + mac.replace(/\./g, '');
  return (h.match(/.{1,4}/g) ?? []).join('.');
}

export function showDhcpBinding(r: RouterDevice): string[] {
  const lines = [
    'Bindings from all pools not associated with VRF:',
    'IP address          Client-ID/              Lease expiration        Type',
    '                    Hardware address/',
    '                    User name',
  ];
  const list = [...(r.state?.dhcpBindings ?? [])].sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
  for (const b of list) lines.push(`${b.ip.padEnd(20)}${clientId(b.mac).padEnd(24)}${iosDate(b.expires ?? Date.now()).padEnd(24)}Automatic`);
  return lines;
}

export function showDhcpPool(r: RouterDevice): string[] {
  const lines: string[] = [];
  const binds = r.state?.dhcpBindings ?? [];
  for (const [name, p] of Object.entries(r.running.dhcpPools ?? {})) {
    const leased = binds.filter((b) => b.pool === name);
    lines.push('', `Pool ${name} :`, ' Utilization mark (high/low)    : 100 / 0', ' Subnet size (first/next)       : 0 / 0');
    if (!p.network || !p.mask) {
      lines.push(' Total addresses                : 0', ` Leased addresses               : ${leased.length}`, ' Pending event                  : none', ' 0 subnet is currently in the pool :');
      continue;
    }
    const first = ipToInt(p.network) + 1;
    const last = ipToInt(broadcastOf(p.network, p.mask)) - 1;
    const next = leased.length ? Math.max(...leased.map((b) => ipToInt(b.ip))) + 1 : first;
    lines.push(
      ` Total addresses                : ${last - first + 1}`,
      ` Leased addresses               : ${leased.length}`,
      ' Pending event                  : none',
      ' 1 subnet is currently in the pool :',
      ' Current index        IP address range                    Leased addresses',
      ` ${intToIp(Math.min(next, last)).padEnd(21)}${intToIp(first).padEnd(17)}- ${intToIp(last).padEnd(18)}${leased.length}`,
    );
  }
  return lines;
}

export function showIpSsh(d: IosDevice): string[] {
  const bits = d.running.rsaBits;
  if (!bits) return ['SSH Disabled - version 1.99', '%Please create RSA keys to enable SSH (and of atleast 768 bits for SSH v2).'];
  const v = d.running.sshVersion === 2 ? '2.0' : '1.99';
  return [`SSH Enabled - version ${v}`, 'Authentication methods:publickey,keyboard-interactive,password', 'Authentication timeout: 120 secs; Authentication retries: 3', `Minimum expected Diffie Hellman key size : ${bits >= 1024 ? 1024 : bits} bits`, `IOS Keys in SECSH format(ssh-rsa, base64 encoded): ${d.running.hostname}.${d.running.domainName ?? ''}`];
}
