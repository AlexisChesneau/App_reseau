// Terminal IOS : modes, commandes des étapes 1 et 2, invites interactives.

import {
  SWITCH_PORTS, VLAN_NORMAL_MAX, allowedSet, defaultVlanName, factoryConfig, formatVlanList, isHostAddress, isIpv4,
  isSaved, isSubif, isSvi, isValidMask, maskHex, networkOf, parseVlanList, ping, reloadDevice, saveConfig, sameSubnet,
  settle, snapshotStatus, statusLogs, traceroute, ipToInt, maskToPrefix,
  analyze, ospfRouterId, checkSecret,
  type ConsoleLog, type IfConfig, type IosDevice, type Network, type StaticRoute, type SwitchDevice,
  isIos,
} from '../../engine';
import { diagLines } from '../diag';
import { trimTrace } from '../trace';
import { add, complete, help, parse, root, tokenize, type Step } from '../parser';
import { err, marksLine, out, TIMING, type OutLine, type Terminal } from '../types';
import {
  ROUTER_IF, SUB_MODES, cached, choiceP, fail, ipP, kw, lineP, print, tell, todo, todoRest, vlanIdP, vlanListP, wordP,
  type Ctx, type IosMode, type Kind, type Run, type Session, type Tree, type VtyInfo,
} from './common';
import {
  showArp, showInterfacesTrunk, showIpIntBrief, showIpOspfNeighbor, showIpRoute, showMacTable, showRun, showStartup, showVlanBrief,
} from './show';
import { aclTree, addServiceConfig, addServiceExec, addServiceIf, dhcpTree, lineTree } from './services';

const PIPE_NOT_HANDLED = '% Les filtres après « | » (include, begin, section…) ne sont pas gérés par le simulateur : tapez la commande sans « | … ».';

// --- Construction des arbres de commandes -------------------------------------
function ifaceSteps(kind: Kind): [string, string, Step][] {
  const nums = (list: string[], prefix: string) => list.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
  if (kind === 'router') {
    // "0/0" ou sous-interface "0/0.10"
    const routerNum: Step = {
      param: 'num', label: '<0/0-0/2>', help: 'GigabitEthernet interface number',
      match: (t) => { const m = /^0\/([0-2])(?:\.(\d+))?$/.exec(t); return !!m && (m[2] === undefined || (+m[2] >= 1 && +m[2] <= 4294967295)); },
    };
    return [['GigabitEthernet', 'GigabitEthernet IEEE 802.3z', routerNum]];
  }
  return [
    ['FastEthernet', 'FastEthernet IEEE 802.3', choiceP('num', '<0/1-0/24>', 'FastEthernet interface number', nums(SWITCH_PORTS, 'FastEthernet'))],
    ['GigabitEthernet', 'GigabitEthernet IEEE 802.3z', choiceP('num', '<0/1-0/2>', 'GigabitEthernet interface number', nums(SWITCH_PORTS, 'GigabitEthernet'))],
    ['Vlan', 'Catalyst Vlans', { param: 'num', label: '<1-4094>', help: 'Vlan interface number', match: (t) => /^\d+$/.test(t) && +t >= 1 && +t <= 4094 }],
  ];
}

function execTree(kind: Kind, priv: boolean, forDo: boolean): Tree {
  return cached(`exec-${kind}-${priv}-${forDo}`, () => {
    const t = root<Ctx>();
    if (!forDo) {
      add(t, [kw('enable', 'Turn on privileged commands')], cmdEnable);
      add(t, [kw('exit', 'Exit from the EXEC')], cmdLogout);
      if (priv) {
        add(t, [kw('disable', 'Turn off privileged commands')], (c) => { c.s.mode = 'user'; });
        add(t, [kw('configure', 'Enter configuration mode')], cmdConfigurePrompt);
        add(t, [kw('configure', ''), kw('terminal', 'Configure from the terminal')], cmdConfigure);
      }
    }
    add(t, [kw('ping', 'Send echo messages'), wordP('target', 'WORD', 'Ping destination address or hostname')], cmdPing);
    add(t, [kw('traceroute', 'Trace route to destination'), wordP('target', 'WORD', 'Trace route to destination address or hostname')], cmdTrace);
    const sh = (steps: Step[], run: Run) => add(t, [kw('show', 'Show running system information'), ...steps], run);
    sh([kw('arp', 'ARP table')], (c) => print(c, ...showArp(c.net, c.dev)));
    sh([kw('ip', 'IP information'), kw('arp', 'IP ARP table')], (c) => print(c, ...showArp(c.net, c.dev)));
    sh([kw('ip', ''), kw('interface', 'IP interface status and configuration'), kw('brief', 'Brief summary of IP status and configuration')],
      (c) => print(c, ...showIpIntBrief(c.net, c.dev)));
    if (kind === 'router') {
      const route = [kw('ip', ''), kw('route', 'IP routing table')];
      sh(route, (c) => print(c, ...showIpRoute(c.net, c.dev)));
      sh([...route, kw('connected', 'Connected')], (c) => print(c, ...showIpRoute(c.net, c.dev, 'connected')));
      sh([...route, kw('static', 'Static routes')], (c) => print(c, ...showIpRoute(c.net, c.dev, 'static')));
      sh([...route, kw('ospf', 'Open Shortest Path First (OSPF)')], (c) => print(c, ...showIpRoute(c.net, c.dev, 'ospf')));
      todoRest(t, ['show', 'ip', 'route'], '% Le simulateur gère show ip route [connected | static | ospf] ; cette variante ne l\'est pas.');
      sh([kw('ip', ''), kw('ospf', 'OSPF information'), kw('neighbor', 'Neighbor list')], (c) => {
        const lines = showIpOspfNeighbor(c.net, c.dev);
        if (lines.length) print(c, ...lines);
        else tell(c, c.dev.running.ospf ? 'Aucun voisin OSPF (IOS n\'affiche alors rien). Le diagnostic d\'un ping vers l\'autre routeur peut en donner la raison.' : 'OSPF n\'est pas configuré sur ce routeur (IOS n\'affiche alors rien).');
      });
      sh([kw('ip', ''), kw('ospf', '')], (c) => fail(c, '% Le simulateur gère « show ip ospf neighbor » ; « show ip ospf » seul ne l\'est pas.'));
      todoRest(t, ['show', 'ip', 'ospf'], '% Le simulateur gère « show ip ospf neighbor » ; cette variante ne l\'est pas.');
    } else {
      todo(t, ['show', 'ip', 'route'], '% Switch de niveau 2 : il ne route pas (pas de table de routage dans le simulateur).');
    }
    if (kind === 'switch') {
      sh([kw('mac', 'MAC configuration'), kw('address-table', 'MAC forwarding table')], (c) => {
        if (c.dev.kind === 'switch') print(c, ...showMacTable(c.dev));
      });
      sh([kw('vlan', 'VTP VLAN status'), kw('brief', 'VTP all VLAN status in brief')], (c) => {
        if (c.dev.kind === 'switch') print(c, ...showVlanBrief(c.net, c.dev));
      });
      sh([kw('vlan', '')], (c) => fail(c, '% Le simulateur gère « show vlan brief » ; la forme longue « show vlan » ne l\'est pas.'));
      todoRest(t, ['show', 'vlan'], '% Le simulateur gère « show vlan brief » ; cette variante de show vlan ne l\'est pas.');
      sh([kw('interfaces', 'Interface status and configuration'), kw('trunk', 'Show interface trunk information')], (c) => {
        if (c.dev.kind !== 'switch') return;
        const lines = showInterfacesTrunk(c.net, c.dev);
        if (lines.length) print(c, ...lines);
        else tell(c, 'Aucun port ne fonctionne en trunk actuellement (IOS n\'affiche alors rien).');
      });
      sh([kw('interfaces', '')], (c) => fail(c, '% Le simulateur gère « show interfaces trunk » ; « show interfaces » seul ne l\'est pas. Essayez show ip interface brief.'));
      todoRest(t, ['show', 'interfaces'], '% Le simulateur gère « show interfaces trunk » ; cette variante ne l\'est pas. Essayez show ip interface brief ou show vlan brief.');
    } else {
      todo(t, ['show', 'interfaces'], '% Non géré par ce simulateur : utilisez show ip interface brief.');
      todo(t, ['show', 'vlans']);
    }
    if (priv) {
      sh([kw('running-config', 'Current operating configuration')], (c) => print(c, ...showRun(c.dev)));
      sh([kw('startup-config', 'Contents of startup configuration')], (c) => print(c, ...showStartup(c.dev)));
      todoRest(t, ['show', 'running-config'], '% « show running-config » suivi d\'un argument n\'est pas géré par le simulateur : tapez show running-config seul.');
      todoRest(t, ['show', 'startup-config'], '% « show startup-config » suivi d\'un argument n\'est pas géré par le simulateur : tapez show startup-config seul.');
      add(t, [kw('copy', 'Copy from one file to another'), kw('running-config', 'Copy from current system configuration'), kw('startup-config', 'Copy to startup configuration')], cmdCopyRunStart);
      add(t, [kw('write', 'Write running configuration to memory, network, or terminal')], cmdWrite);
      add(t, [kw('write', ''), kw('memory', 'Write to NV memory')], cmdWrite);
      add(t, [kw('reload', 'Halt and perform a cold restart')], cmdReload);
      todo(t, ['copy', 'startup-config']);
      todo(t, ['write', 'erase']);
      todo(t, ['erase']);
      todo(t, ['debug']);
      todo(t, ['show', 'ip', 'protocols']);
      todo(t, ['show', 'spanning-tree']);
      todo(t, ['show', 'version']);
      todo(t, ['show', 'cdp']);
      todo(t, ['show', 'clock']);
      todo(t, ['show', 'history']);
      todo(t, ['show', 'flash:']);
    }
    addServiceExec(t, kind, priv);
    todo(t, ['ssh'], '% Le client SSH d\'IOS n\'est pas géré : connectez-vous depuis un laptop (ssh -l <utilisateur> <adresse>).');
    todo(t, ['telnet'], '% Telnet n\'est pas géré par le simulateur : utilisez SSH depuis un laptop.');
    todo(t, ['terminal']);
    return t;
  });
}

function configTree(kind: Kind): Tree {
  return cached(`config-${kind}`, () => {
    const t = root<Ctx>();
    add(t, [kw('hostname', 'Set system\'s network name'), wordP('name', 'WORD', 'This system\'s network name')], cmdHostname);
    add(t, [kw('no', 'Negate a command or set its defaults'), kw('hostname', 'Set system\'s network name')], (c) => {
      c.dev.running.hostname = factoryConfig(c.dev.kind).hostname;
    });
    for (const [type, h, num] of ifaceSteps(kind)) {
      add(t, [kw('interface', 'Select an interface to configure'), kw(type, h, true), num], cmdInterface(type));
      add(t, [kw('no', ''), kw('interface', 'Select an interface to configure'), kw(type, h, true), num], cmdNoInterface(type));
    }
    if (kind === 'switch') {
      add(t, [kw('vlan', 'Vlan commands'), vlanListP('list', 'WORD', 'ISL VLAN IDs 1-4094')], cmdVlan);
      add(t, [kw('no', ''), kw('vlan', 'Vlan commands'), vlanListP('list', 'WORD', 'ISL VLAN IDs 1-4094')], cmdNoVlan);
      todo(t, ['vtp']);
    }
    addModeCommands(t, kind);
    if (kind === 'router') {
      addRouteCommands(t);
      add(t, [kw('router', 'Enable a routing process'), kw('ospf', 'Open Shortest Path First (OSPF)'), { param: 'pid', label: '<1-65535>', help: 'Process ID', match: (x) => /^\d+$/.test(x) && +x >= 1 && +x <= 65535 }], cmdRouterOspf);
      add(t, [kw('no', ''), kw('router', 'Enable a routing process'), kw('ospf', 'Open Shortest Path First (OSPF)'), { param: 'pid', label: '<1-65535>', help: 'Process ID', match: (x) => /^\d+$/.test(x) && +x >= 1 && +x <= 65535 }], (c, a) => {
        if (c.dev.running.ospf?.pid === Number(a.pid)) delete c.dev.running.ospf;
      });
      todoRest(t, ['router'], '% Seul OSPF est géré par le simulateur (router ospf <numéro>).');
    } else {
      todo(t, ['ip', 'route'], '% Switch de niveau 2 : pas de routage dans le simulateur.');
      todo(t, ['router'], '% Switch de niveau 2 : pas de protocole de routage.');
    }
    addServiceConfig(t, kind);
    todo(t, ['ip', 'domain-lookup']);
    todo(t, ['ip', 'routing']);
    todoRest(t, ['no', 'ip']);
    todo(t, ['banner']);
    todo(t, ['service', 'password-encryption'], '% Non géré : le simulateur conseille enable secret et username … secret, déjà chiffrés.');
    todoRest(t, ['service']);
    todo(t, ['spanning-tree']);
    todo(t, ['cdp']);
    todo(t, ['interface', 'range']);
    return t;
  });
}

/** exit / end / do, communs aux modes de configuration. */
function addModeCommands(t: Tree, kind: Kind) {
  add(t, [kw('exit', 'Exit from configure mode')], cmdExit);
  add(t, [kw('end', 'Exit from configure mode')], cmdEnd);
  add(t, [kw('do', 'To run exec commands in config mode')], undefined, { delegate: () => execTree(kind, true, true) });
}

type IfVariant = 'port' | 'svi' | 'subif';

function ifTree(kind: Kind, variant: IfVariant): Tree {
  return cached(`if-${kind}-${variant}`, () => {
    const t = root<Ctx>();
    const ipAllowed = kind === 'router' || variant === 'svi';
    if (ipAllowed) {
      add(t, [kw('ip', 'Interface Internet Protocol config commands'), kw('address', 'Set the IP address of an interface'), ipP('ip', 'IP address'), ipP('mask', 'IP subnet mask')], cmdIpAddress);
      add(t, [kw('no', 'Negate a command or set its defaults'), kw('ip', 'Interface Internet Protocol config commands'), kw('address', 'Set the IP address of an interface')], cmdNoIp);
      add(t, [kw('no', ''), kw('ip', ''), kw('address', ''), ipP('ip', 'IP address'), ipP('mask', 'IP subnet mask')], cmdNoIp);
    }
    add(t, [kw('shutdown', 'Shutdown the selected interface')], (c) => setShut(c, true));
    add(t, [kw('no', 'Negate a command or set its defaults'), kw('shutdown', 'Shutdown the selected interface')], (c) => setShut(c, false));
    add(t, [kw('description', 'Interface specific description'), lineP('text', 'Up to 240 characters describing this interface')], cmdDescription);
    add(t, [kw('no', ''), kw('description', 'Interface specific description')], (c) => { const i = curIf(c); if (i) delete i.description; });
    add(t, [kw('no', ''), kw('description', ''), lineP('text', 'Up to 240 characters describing this interface')], (c) => { const i = curIf(c); if (i) delete i.description; });
    addModeCommands(t, kind);
    if (kind === 'router') {
      if (variant === 'subif') {
        const enc = [kw('encapsulation', 'Set encapsulation type for an interface'), kw('dot1Q', 'IEEE 802.1Q Virtual LAN'), vlanIdP('vlan', 'IEEE 802.1Q VLAN ID')];
        add(t, enc, cmdEncap);
        add(t, [...enc, kw('native', 'Make this as native vlan')], cmdEncap);
        todo(t, ['no', 'encapsulation'], '% Non géré par le simulateur : pour changer de VLAN, retapez encapsulation dot1Q <vlan> ; pour supprimer, no interface <sous-interface> en mode (config).');
        todoRest(t, ['encapsulation']);
      } else {
        todo(t, ['encapsulation'], '% L\'encapsulation dot1Q se configure sur une sous-interface : interface g0/0.10 puis encapsulation dot1Q 10.');
      }
      todo(t, ['ip', 'ospf']);
      addServiceIf(t, kind, true);
    } else if (variant === 'port') {
      addSwitchport(t);
      todo(t, ['spanning-tree']);
      todo(t, ['channel-group']);
    } else {
      addServiceIf(t, kind, false);
    }
    todo(t, ['speed']);
    todo(t, ['duplex']);
    todo(t, ['bandwidth']);
    todo(t, ['mtu']);
    if (kind === 'router' || variant === 'svi') todo(t, ['no', 'switchport']);
    return t;
  });
}

/** Commandes switchport d'un port de switch L2. */
function addSwitchport(t: Tree) {
  const sp = kw('switchport', 'Set switching mode characteristics');
  const nsp = kw('switchport', 'Set switching mode characteristics');
  const no = kw('no', 'Negate a command or set its defaults');
  const mode = kw('mode', 'Set trunking mode of the interface');
  add(t, [sp, mode, kw('access', 'Set trunking mode to ACCESS unconditionally')], (c) => setPort(c, (i) => { i.mode = 'access'; }));
  add(t, [sp, mode, kw('trunk', 'Set trunking mode to TRUNK unconditionally')], (c) => setPort(c, (i) => { i.mode = 'trunk'; }));
  const dyn = kw('dynamic', 'Set trunking mode to dynamically negotiate access or trunk mode');
  add(t, [sp, mode, dyn, kw('auto', 'Set trunking mode dynamic negotiation parameter to AUTO')], (c) => setPort(c, (i) => { delete i.mode; }));
  add(t, [sp, mode, dyn, kw('desirable', 'Set trunking mode dynamic negotiation parameter to DESIRABLE')], (c) => setPort(c, (i) => { i.mode = 'dynamic-desirable'; }));
  add(t, [no, nsp, kw('mode', 'Set trunking mode of the interface')], (c) => setPort(c, (i) => { delete i.mode; }));

  const acc = kw('access', 'Set access mode characteristics of the interface');
  add(t, [sp, acc, kw('vlan', 'Set VLAN when interface is in access mode'), vlanIdP('vlan', 'VLAN ID of the VLAN when this port is in access mode')], cmdAccessVlan);
  add(t, [no, nsp, kw('access', 'Set access mode characteristics of the interface'), kw('vlan', 'Set VLAN when interface is in access mode')], (c) => setPort(c, (i) => { delete i.accessVlan; }));

  const tr = kw('trunk', 'Set trunking characteristics of the interface');
  const native = kw('native', 'Set trunking native characteristics when interface is in trunking mode');
  const nvlan = kw('vlan', 'Set native VLAN when interface is in trunking mode');
  add(t, [sp, tr, native, nvlan, vlanIdP('vlan', 'VLAN ID of the native VLAN when this port is in trunking mode')], (c, a) => {
    const v = Number(a.vlan);
    setPort(c, (i) => { if (v === 1) delete i.nativeVlan; else i.nativeVlan = v; });
  });
  add(t, [no, nsp, kw('trunk', 'Set trunking characteristics of the interface'), native, nvlan], (c) => setPort(c, (i) => { delete i.nativeVlan; }));

  const allowed = kw('allowed', 'Set allowed VLAN characteristics when interface is in trunking mode');
  const avlan = kw('vlan', 'Set allowed VLANs when interface is in trunking mode');
  const base = [sp, tr, allowed, avlan];
  add(t, [...base, vlanListP('list', 'WORD', 'VLAN IDs of the allowed VLANs when this port is in trunking mode')], (c, a) => setAllowed(c, 'set', a.list!));
  add(t, [...base, kw('add', 'add VLANs to the current list'), vlanListP('list', 'WORD', 'VLAN IDs of disallowed VLANS when this port is in trunking mode')], (c, a) => setAllowed(c, 'add', a.list!));
  add(t, [...base, kw('remove', 'remove VLANs from the current list'), vlanListP('list', 'WORD', 'VLAN IDs of disallowed VLANS when this port is in trunking mode')], (c, a) => setAllowed(c, 'remove', a.list!));
  add(t, [...base, kw('all', 'all VLANs')], (c) => setAllowed(c, 'all', ''));
  add(t, [...base, kw('none', 'no VLANs')], (c) => setAllowed(c, 'none', ''));
  todo(t, ['switchport', 'trunk', 'allowed', 'vlan', 'except']);
  add(t, [no, nsp, kw('trunk', ''), kw('allowed', 'Set allowed VLAN characteristics when interface is in trunking mode'), kw('vlan', 'Set allowed VLANs when interface is in trunking mode')], (c) => setAllowed(c, 'all', ''));

  todo(t, ['switchport', 'trunk', 'encapsulation'], '% Ce modèle de switch ne gère que l\'encapsulation 802.1Q : cette commande n\'y existe pas (elle sert sur d\'autres modèles). Tapez directement switchport mode trunk.');
  todoRest(t, ['switchport', 'trunk']);
  todoRest(t, ['switchport']);
  add(t, [no, nsp], (c) => fail(c, '% Non géré : ce switch est de niveau 2, ses ports restent des ports de switch.'));
  todoRest(t, ['no', 'switchport']);
}

const distP: Step = { param: 'ad', label: '<1-255>', help: 'Distance metric for this route', match: (t) => /^\d+$/.test(t) && +t >= 1 && +t <= 255 };

/** ip route réseau masque (passerelle | interface [passerelle]) [distance] */
function addRouteCommands(t: Tree) {
  for (const neg of [false, true]) {
    const head = [...(neg ? [kw('no', '')] : []), kw('ip', ''), kw('route', 'Establish static routes'), ipP('net', 'Destination prefix'), ipP('mask', 'Destination prefix mask')];
    const run = neg ? cmdNoRoute : cmdRoute;
    if (neg) add(t, head, run);
    add(t, [...head, ipP('nh', 'Forwarding router\'s address')], run);
    add(t, [...head, ipP('nh', 'Forwarding router\'s address'), distP], run);
    add(t, [...head, ...ROUTER_IF], run);
    add(t, [...head, ...ROUTER_IF, ipP('nh', 'Forwarding router\'s address')], run);
    add(t, [...head, ...ROUTER_IF, ipP('nh', 'Forwarding router\'s address'), distP], run);
    add(t, [...head, ...ROUTER_IF, distP], run);
  }
}

function ospfTree(kind: Kind): Tree {
  return cached(`ospf-${kind}`, () => {
    const t = root<Ctx>();
    const area: Step = { param: 'area', label: '<0-4294967295>', help: 'OSPF area ID as a decimal value', match: (x) => /^\d+$/.test(x) || isIpv4(x) };
    const netSteps = [kw('network', 'Enable routing on an IP network'), ipP('ip', 'Network number'), ipP('wc', 'OSPF wild card bits'), kw('area', 'Set the OSPF area ID'), area];
    add(t, netSteps, cmdOspfNetwork);
    add(t, [kw('no', 'Negate a command or set its defaults'), ...netSteps], (c, a) => {
      const o = c.dev.running.ospf;
      if (o) o.networks = o.networks.filter((n) => !(n.ip === a.ip && n.wildcard === a.wc));
    });
    add(t, [kw('router-id', 'router-id for this OSPF process'), ipP('rid', 'OSPF router-id in IP address format')], cmdRouterId);
    add(t, [kw('no', ''), kw('router-id', 'router-id for this OSPF process')], (c) => { const o = c.dev.running.ospf; if (o) delete o.routerId; });
    add(t, [kw('passive-interface', 'Suppress routing updates on an interface'), ...ROUTER_IF], (c, a) => {
      const o = c.dev.running.ospf;
      const name = `GigabitEthernet${a.if}`;
      if (o && !o.passive.includes(name)) o.passive.push(name);
    });
    add(t, [kw('no', ''), kw('passive-interface', 'Suppress routing updates on an interface'), ...ROUTER_IF], (c, a) => {
      const o = c.dev.running.ospf;
      if (o) o.passive = o.passive.filter((p) => p !== `GigabitEthernet${a.if}`);
    });
    // Déjà le comportement par défaut : accepté sans rien changer.
    add(t, [kw('log-adjacency-changes', 'Log changes in adjacency state')], () => {});
    todo(t, ['passive-interface', 'default']);
    todo(t, ['default-information']);
    todo(t, ['redistribute']);
    todo(t, ['area']);
    todo(t, ['auto-cost']);
    todo(t, ['distance']);
    todo(t, ['maximum-paths']);
    addModeCommands(t, kind);
    return t;
  });
}

function vlanTree(kind: Kind): Tree {
  return cached(`vlan-${kind}`, () => {
    const t = root<Ctx>();
    add(t, [kw('name', 'Ascii name of the VLAN'), wordP('name', 'WORD', 'The ascii name for the VLAN')], cmdVlanName);
    add(t, [kw('no', 'Negate a command or set its defaults'), kw('name', 'Ascii name of the VLAN')], (c) => {
      const sw = c.dev as SwitchDevice;
      for (const v of c.s.vlans ?? []) if (sw.vlans[String(v)]) sw.vlans[String(v)] = { name: defaultVlanName(v) };
    });
    addModeCommands(t, kind);
    todo(t, ['state']);
    todo(t, ['shutdown']);
    todo(t, ['mtu']);
    return t;
  });
}

function treeFor(c: { dev: IosDevice; s: Session }): Tree {
  const kind = c.dev.kind;
  switch (c.s.mode) {
    case 'user': return execTree(kind, false, false);
    case 'priv': return execTree(kind, true, false);
    case 'config': return configTree(kind);
    case 'config-if': return ifTree(kind, c.s.iface && isSvi(c.s.iface) ? 'svi' : 'port');
    case 'config-subif': return ifTree(kind, 'subif');
    case 'config-vlan': return vlanTree(kind);
    case 'config-router': return ospfTree(kind);
    case 'config-line': return lineTree(kind, (t) => addModeCommands(t, kind));
    case 'dhcp-config': return dhcpTree((t) => addModeCommands(t, 'router'));
    case 'config-std-nacl': return aclTree(kind, 'standard', (t) => addModeCommands(t, kind));
    case 'config-ext-nacl': return aclTree(kind, 'extended', (t) => addModeCommands(t, kind));
  }
}

// --- Commandes ---------------------------------------------------------------
const cmdEnable: Run = (c) => {
  if (c.s.mode === 'priv') return;
  const secret = c.dev.running.enableSecret;
  if (!secret) {
    // Sur une ligne vty, IOS refuse enable sans mot de passe configuré.
    if (c.vty) {
      fail(c, '% No password set');
      return;
    }
    c.s.mode = 'priv';
    return;
  }
  const ask = (cc: Ctx, tries: number) => {
    cc.s.pending = {
      prompt: 'Password: ', secret: true,
      answer: (c2, txt) => {
        if (checkSecret(txt, secret)) c2.s.mode = 'priv';
        else if (tries < 2) ask(c2, tries + 1);
        else fail(c2, '% Bad secrets');
      },
    };
  };
  ask(c, 0);
};

const cmdLogout: Run = (c) => {
  if (c.vty) {
    c.s.closed = true;
    return;
  }
  c.s.mode = 'user';
  c.s.locked = true;
  print(c, '', `${c.dev.running.hostname} con0 is now available`, '', 'Press RETURN to get started.', '');
};

const cmdConfigure: Run = (c) => {
  c.s.mode = 'config';
  print(c, 'Enter configuration commands, one per line.  End with CNTL/Z.');
};

const cmdConfigurePrompt: Run = (c) => {
  c.s.pending = {
    prompt: 'Configuring from terminal, memory, or network [terminal]? ',
    answer: (cc, a) => {
      if (a === '' || 'terminal'.startsWith(a.toLowerCase())) cmdConfigure(cc, {});
      else tell(cc, 'Seule la configuration depuis le terminal est gérée.');
    },
  };
};

function toConfig(s: Session) {
  s.mode = 'config';
  s.iface = undefined;
  s.vlans = undefined;
  s.line = undefined;
  s.pool = undefined;
  s.acl = undefined;
}

const cmdExit: Run = (c) => {
  if (SUB_MODES.includes(c.s.mode)) toConfig(c.s);
  else if (c.s.mode === 'config') c.s.mode = 'priv';
};

function endConfig(c: Ctx) {
  toConfig(c.s);
  c.s.mode = 'priv';
  c.lines.push({ text: c.vty ? `%SYS-5-CONFIG_I: Configured from console by ${c.vty.user} on vty0 (${c.vty.from})` : '%SYS-5-CONFIG_I: Configured from console by console', kind: 'log' });
}
const cmdEnd: Run = (c) => endConfig(c);

const cmdHostname: Run = (c, a) => {
  const name = a.name!;
  if (!/^[A-Za-z]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(name) || name.length > 63) {
    fail(c, '% Hostname contains one or more illegal characters.');
    return;
  }
  c.dev.running.hostname = name;
};

const cmdInterface = (type: string): Run => (c, a) => {
  const name = `${type}${a.num!}`;
  // Interface VLAN (SVI) ou sous-interface : créée à la première utilisation, active par défaut.
  if (!c.dev.running.interfaces[name]) c.dev.running.interfaces[name] = { shutdown: false };
  c.s.mode = isSubif(name) ? 'config-subif' : 'config-if';
  c.s.iface = name;
  c.s.vlans = undefined;
};

const cmdNoInterface = (type: string): Run => (c, a) => {
  const name = `${type}${a.num!}`;
  if (name === 'Vlan1') {
    tell(c, 'L\'interface Vlan1 ne peut pas être supprimée (utilisez shutdown).');
    return;
  }
  if (!isSvi(name) && !isSubif(name)) {
    tell(c, 'Une interface physique ne peut pas être supprimée.');
    return;
  }
  delete c.dev.running.interfaces[name];
  c.dev.arp = c.dev.arp.filter((e) => e.iface !== name);
};

function vlanRangeOk(c: Ctx, list: number[]): boolean {
  if (list.some((v) => v >= 1002 && v <= 1005)) {
    tell(c, 'Les VLAN 1002 à 1005 sont réservés : ils ne peuvent être ni créés ni modifiés.');
    return false;
  }
  if (list.some((v) => v > VLAN_NORMAL_MAX)) {
    tell(c, 'Les VLAN étendus (1006 à 4094) ne sont pas gérés par le simulateur : utilisez 2 à 1001.');
    return false;
  }
  return true;
}

const cmdVlan: Run = (c, a) => {
  const list = parseVlanList(a.list!)!;
  if (!vlanRangeOk(c, list)) return;
  const sw = c.dev as SwitchDevice;
  for (const v of list) if (v !== 1 && !sw.vlans[String(v)]) sw.vlans[String(v)] = { name: defaultVlanName(v) };
  c.s.mode = 'config-vlan';
  c.s.iface = undefined;
  c.s.vlans = list;
};

const cmdNoVlan: Run = (c, a) => {
  const list = parseVlanList(a.list!)!;
  const sw = c.dev as SwitchDevice;
  for (const v of list) {
    if (v === 1 || (v >= 1002 && v <= 1005)) {
      fail(c, `Default VLAN ${v} may not be deleted.`);
      continue;
    }
    delete sw.vlans[String(v)];
  }
};

const cmdVlanName: Run = (c, a) => {
  const list = c.s.vlans ?? [];
  const name = a.name!;
  if (list.includes(1)) {
    fail(c, 'Default VLAN 1 may not have its name changed.');
    return;
  }
  if (list.length !== 1) {
    tell(c, 'Le simulateur ne donne un nom qu\'à un VLAN à la fois : tapez vlan <numéro>, puis name.');
    return;
  }
  if (name.length > 32) {
    fail(c, '% Le nom d\'un VLAN fait au plus 32 caractères.');
    return;
  }
  (c.dev as SwitchDevice).vlans[String(list[0])] = { name };
};

/** Modifie la configuration du port courant (port de switch). */
function setPort(c: Ctx, fn: (i: IfConfig) => void) {
  const i = curIf(c);
  if (i) fn(i);
}

const cmdAccessVlan: Run = (c, a) => {
  const v = Number(a.vlan);
  if (!vlanRangeOk(c, [v])) return;
  const sw = c.dev as SwitchDevice;
  if (v !== 1 && !sw.vlans[String(v)]) {
    print(c, `% Access VLAN does not exist. Creating vlan ${v}`);
    sw.vlans[String(v)] = { name: defaultVlanName(v) };
  }
  setPort(c, (i) => { if (v === 1) delete i.accessVlan; else i.accessVlan = v; });
};

function setAllowed(c: Ctx, op: 'set' | 'add' | 'remove' | 'all' | 'none', text: string) {
  setPort(c, (i) => {
    const cur = i.allowedVlans === undefined ? null : [...allowedSet(i.allowedVlans)];
    const list = parseVlanList(text) ?? [];
    if (op === 'all') delete i.allowedVlans;
    else if (op === 'none') i.allowedVlans = 'none';
    else if (op === 'set') i.allowedVlans = formatVlanList(list);
    else if (op === 'add') {
      if (cur !== null) i.allowedVlans = formatVlanList([...cur, ...list]);
    } else {
      const base = cur ?? Array.from({ length: 4094 }, (_, k) => k + 1);
      const rest = base.filter((v) => !list.includes(v));
      i.allowedVlans = rest.length ? formatVlanList(rest) : 'none';
    }
  });
}

const cmdRoute: Run = (c, a) => {
  const net = a.net!;
  const mask = a.mask!;
  if (!isValidMask(mask)) {
    fail(c, '%Inconsistent address and mask');
    return;
  }
  if (networkOf(net, mask) !== net) {
    fail(c, '%Inconsistent address and mask');
    return;
  }
  const nh = a.nh;
  const iface = a.if !== undefined ? `GigabitEthernet${a.if}` : undefined;
  if (iface && !c.dev.running.interfaces[iface]) {
    fail(c, `% Interface ${iface} inexistante.`);
    return;
  }
  if (nh && Object.values(c.dev.running.interfaces).some((i) => i.ip?.ip === nh)) {
    fail(c, '%Invalid next hop address (it\'s this router)');
    return;
  }
  const r: StaticRoute = { network: net, mask };
  if (iface) r.iface = iface;
  if (nh) r.nextHop = nh;
  if (a.ad) r.distance = Number(a.ad);
  const list = (c.dev.running.routes ??= []);
  const same = list.findIndex((x) => x.network === net && x.mask === mask && x.nextHop === r.nextHop && x.iface === r.iface);
  if (same >= 0) list[same] = r;
  else list.push(r);
};

const cmdNoRoute: Run = (c, a) => {
  const list = c.dev.running.routes ?? [];
  const iface = a.if !== undefined ? `GigabitEthernet${a.if}` : undefined;
  const rest = list.filter((x) => !(x.network === a.net && x.mask === a.mask && (a.nh === undefined || x.nextHop === a.nh) && (iface === undefined || x.iface === iface)));
  if (rest.length === list.length) {
    fail(c, '%No matching route to delete');
    return;
  }
  c.dev.running.routes = rest;
  if (!rest.length) delete c.dev.running.routes;
};

const cmdRouterOspf: Run = (c, a) => {
  const pid = Number(a.pid);
  const cur = c.dev.running.ospf;
  if (cur && cur.pid !== pid) {
    tell(c, `Le simulateur gère un seul processus OSPF par routeur : le processus ${cur.pid} existe déjà (no router ospf ${cur.pid} pour le supprimer).`);
    return;
  }
  if (!cur) {
    c.dev.running.ospf = { pid, networks: [], passive: [] };
    if (!ospfRouterId(analyze(c.net), c.dev)) {
      c.lines.push({ text: `%OSPF-4-NORTRID: OSPF process ${pid} failed to allocate unique router-id and cannot start`, kind: 'log' });
      tell(c, 'Aucune interface active avec une adresse IP : OSPF démarrera dès qu\'il y en aura une (ou avec router-id).');
    }
  }
  c.s.mode = 'config-router';
  c.s.iface = undefined;
  c.s.vlans = undefined;
};

const cmdOspfNetwork: Run = (c, a) => {
  const o = c.dev.running.ospf;
  if (!o) return;
  const area = isIpv4(a.area!) ? ipToInt(a.area!) : Number(a.area);
  if (area !== 0) {
    tell(c, 'Seule l\'aire 0 est gérée par le simulateur (OSPF mono-aire) : utilisez area 0.');
    return;
  }
  if (!o.networks.some((n) => n.ip === a.ip && n.wildcard === a.wc)) o.networks.push({ ip: a.ip!, wildcard: a.wc!, area: 0 });
};

const cmdRouterId: Run = (c, a) => {
  const o = c.dev.running.ospf;
  if (!o) return;
  const hadId = !!ospfRouterId(analyze(c.net), c.dev);
  o.routerId = a.rid!;
  if (hadId) {
    print(c, '% OSPF: Reload or use "clear ip ospf process" command, for this to take effect');
    tell(c, 'Le simulateur applique le nouveau router-id immédiatement.');
  }
};

const cmdEncap: Run = (c, a) => {
  const v = Number(a.vlan);
  const name = c.s.iface;
  const i = curIf(c);
  if (!i || !name) return;
  const parent = name.replace(/\.\d+$/, '');
  const native = c.words.includes('native');
  for (const [other, cfg] of Object.entries(c.dev.running.interfaces)) {
    if (other === name || !other.startsWith(parent + '.') || !cfg.encap) continue;
    if (cfg.encap.vlan === v) {
      fail(c, `% Configuration of multiple subinterfaces of the same main interface with the same VID (${v}) is not permitted. This VID is already configured on ${other}.`);
      return;
    }
    if (native && cfg.encap.native) {
      tell(c, `Le VLAN natif est déjà porté par ${other} : une seule sous-interface peut être native.`);
      return;
    }
  }
  i.encap = native ? { vlan: v, native: true } : { vlan: v };
};

function curIf(c: Ctx) {
  return c.s.iface ? c.dev.running.interfaces[c.s.iface] : undefined;
}

const cmdIpAddress: Run = (c, a) => {
  const ip = a.ip!;
  const mask = a.mask!;
  const i = curIf(c);
  if (!i || !c.s.iface) return;
  if (isSubif(c.s.iface) && !i.encap) {
    fail(c, '% Configuring IP routing on a LAN subinterface is only allowed if that subinterface is already configured as part of an IEEE 802.10, IEEE 802.1Q, or ISL vLAN.');
    return;
  }
  const first = Number(ip.split('.')[0]);
  if (first === 0 || first === 127 || first >= 224) {
    fail(c, `Not a valid host address - ${ip}`);
    return;
  }
  if (!isValidMask(mask) || maskToPrefix(mask) === 0 || !isHostAddress(ip, mask)) {
    fail(c, `Bad mask ${maskHex(mask)} for address ${ip}`);
    return;
  }
  for (const [name, other] of Object.entries(c.dev.running.interfaces)) {
    if (name === c.s.iface || !other.ip) continue;
    const shorter = ipToInt(other.ip.mask) < ipToInt(mask) ? other.ip.mask : mask;
    if (sameSubnet(ip, other.ip.ip, shorter)) {
      fail(c, `% ${networkOf(ip, mask)} overlaps with ${name}`);
      return;
    }
  }
  i.ip = { ip, mask };
};

const cmdNoIp: Run = (c) => {
  const i = curIf(c);
  if (i) delete i.ip;
};

function setShut(c: Ctx, shut: boolean) {
  const i = curIf(c);
  if (i) i.shutdown = shut;
}

const cmdDescription: Run = (c, a) => {
  const i = curIf(c);
  if (!i) return;
  i.description = a.text!.slice(0, 240);
};

const cmdPing: Run = (c, a) => {
  const ip = a.target!;
  if (!isIpv4(ip)) {
    fail(c, '% Unrecognized host or address, or protocol not running.');
    return;
  }
  const r = ping(c.net, c.dev.id, ip, 5);
  const marks = r.results.map((x) => (x.status === 'ok' ? '!' : x.status === 'unreachable' ? 'U' : x.status === 'ttl-exceeded' ? '&' : '.')).join('');
  print(c, 'Type escape sequence to abort.', `Sending 5, 100-byte ICMP Echos to ${ip}, timeout is 2 seconds:`);
  c.lines.push(marksLine(marks));
  const pct = Math.round((r.success / 5) * 100);
  if (r.success) {
    const t = r.results.filter((x) => x.status === 'ok').map((x) => x.hops);
    const avg = Math.round(t.reduce((s, v) => s + v, 0) / t.length);
    print(c, `Success rate is ${pct} percent (${r.success}/5), round-trip min/avg/max = ${Math.min(...t)}/${avg}/${Math.max(...t)} ms`);
  } else print(c, `Success rate is 0 percent (0/5)`);
  c.lines.push(...diagLines(r.results));
};

const cmdTrace: Run = (c, a) => {
  const ip = a.target!;
  if (!isIpv4(ip)) {
    fail(c, '% Unrecognized host or address, or protocol not running.');
    return;
  }
  const { hops, cut } = trimTrace(traceroute(c.net, c.dev.id, ip));
  print(c, 'Type escape sequence to abort.', `Tracing the route to ${ip}`, '');
  for (const h of hops) {
    const from = h.probes.find((p) => p.from)?.from;
    const cells = h.probes.map((p) => (p.status === 'ok' || p.status === 'ttl-exceeded' ? `${p.hops} msec` : p.status === 'unreachable' ? '!N' : '*'));
    print(c, `  ${String(h.ttl).padStart(2)} ${from ? from + ' ' : ''}${cells.join(' ')}`);
    // Comme sur IOS : la ligne d'un saut apparaît quand ses 3 sondes sont revenues (3 s par « * »).
    c.lines[c.lines.length - 1]!.wait = cells.reduce((s, x) => s + (x === '*' ? TIMING.iosTraceTimeout : 100), 0);
  }
  if (cut) tell(c, `Arrêt après ${hops.length} sauts : les sauts suivants (jusqu'à 30) ne répondraient pas non plus.`);
  const last = hops[hops.length - 1];
  if (last && !last.probes.some((p) => p.status === 'ok')) c.lines.push(...diagLines(last.probes));
};

function buildingOk(c: Ctx) {
  saveConfig(c.dev);
  print(c, 'Building configuration...', '[OK]');
}

const cmdCopyRunStart: Run = (c) => {
  c.s.pending = {
    prompt: 'Destination filename [startup-config]? ',
    answer: (cc, a) => {
      if (a === '' || a === 'startup-config') buildingOk(cc);
      else tell(cc, `Le simulateur n'enregistre que dans startup-config (pas dans « ${a} »).`);
    },
  };
};

const cmdWrite: Run = (c) => buildingOk(c);

function modified(d: IosDevice): boolean {
  if (d.startup) return !isSaved(d);
  return JSON.stringify(d.running) !== JSON.stringify(factoryConfig(d.kind));
}

const cmdReload: Run = (c) => {
  const confirm = (cc: Ctx) => {
    cc.s.pending = {
      prompt: 'Proceed with reload? [confirm]',
      answer: (c3, a) => {
        if (a !== '' && !/^y(es?)?$/i.test(a)) return;
        const hadStartup = !!c3.dev.startup;
        reloadDevice(c3.net, c3.dev.id);
        c3.s.mode = 'user';
        c3.s.iface = undefined;
        c3.lines.push({ text: '%SYS-5-RELOAD: Reload requested by console. Reload Reason: Reload Command.', kind: 'log' });
        tell(c3, hadStartup
          ? 'Redémarrage : la configuration a été rechargée depuis la startup-config.'
          : 'Redémarrage : aucune startup-config, l\'équipement repart en configuration d\'usine.');
        print(c3, '', 'Press RETURN to get started!', '');
      },
    };
  };
  if (!modified(c.dev)) {
    confirm(c);
    return;
  }
  const ask = (cc: Ctx) => {
    cc.s.pending = {
      prompt: 'System configuration has been modified. Save? [yes/no]: ',
      answer: (c2, a) => {
        if (/^y(es?)?$/i.test(a)) {
          buildingOk(c2);
          confirm(c2);
        } else if (/^no?$/i.test(a)) confirm(c2);
        else {
          print(c2, '% Please answer \'yes\' or \'no\'.');
          ask(c2);
        }
      },
    };
  };
  ask(c);
};

// --- Session -----------------------------------------------------------------
export interface IosEnv {
  net: Network;
  deviceId: string;
  /** Messages console destinés aux autres équipements (ex. le port d'en face tombe). */
  onOtherLogs?: (logs: ConsoleLog[]) => void;
  /** Session SSH (ligne vty) plutôt que console. */
  vty?: VtyInfo;
}

const SUFFIX: Record<IosMode, string> = {
  user: '>', priv: '#', config: '(config)#', 'config-if': '(config-if)#', 'config-subif': '(config-subif)#', 'config-vlan': '(config-vlan)#', 'config-router': '(config-router)#',
  'config-line': '(config-line)#', 'dhcp-config': '(dhcp-config)#', 'config-std-nacl': '(config-std-nacl)#', 'config-ext-nacl': '(config-ext-nacl)#',
};

export class IosTerminal implements Terminal {
  history: string[] = [];
  private s: Session;

  constructor(private env: IosEnv) {
    this.s = env.vty ? { mode: env.vty.privilege >= 15 ? 'priv' : 'user' } : { mode: 'user', locked: true };
  }

  /** Session SSH terminée (exit) : le laptop reprend la main. */
  get closed(): boolean {
    return !!this.s.closed;
  }

  /** Saisie masquée (mot de passe demandé). */
  secret(): boolean {
    return !!this.s.pending?.secret;
  }

  get mode(): IosMode {
    return this.s.mode;
  }

  private get dev(): IosDevice {
    const d = this.env.net.devices[this.env.deviceId];
    if (!d || !isIos(d)) throw new Error('Équipement IOS introuvable');
    return d;
  }

  prompt(): string {
    if (this.s.pending) return this.s.pending.prompt;
    return `${this.dev.running.hostname}${SUFFIX[this.s.mode]}`;
  }

  /** Après un redémarrage depuis l'interface. */
  reset(): void {
    this.s = { mode: 'user', locked: true };
  }

  private ctx(): Ctx {
    return { net: this.env.net, dev: this.dev, s: this.s, lines: [], words: [], vty: this.env.vty };
  }

  /** Console verrouillée : Entrée, puis mot de passe si « login » est configuré sur line con 0. */
  private unlock(c: Ctx): boolean {
    this.s.locked = false;
    const con = this.dev.running.con;
    if (con?.login === 'line' && con.password) {
      const pw = con.password;
      print(c, '', 'User Access Verification', '');
      const ask = (cc: Ctx, tries: number) => {
        cc.s.pending = {
          prompt: 'Password: ', secret: true,
          answer: (c2, txt) => {
            if (txt === pw) return;
            if (tries < 2) ask(c2, tries + 1);
            else {
              fail(c2, '% Bad passwords');
              c2.s.locked = true;
            }
          },
        };
      };
      ask(c, 0);
      return true;
    }
    if (con?.login === 'local' && con) {
      const users = this.dev.running.users ?? [];
      print(c, '', 'User Access Verification', '');
      const askUser = (cc: Ctx, tries: number) => {
        cc.s.pending = {
          prompt: 'Username: ',
          answer: (c2, name) => {
            c2.s.pending = {
              prompt: 'Password: ', secret: true,
              answer: (c3, pw) => {
                const u = users.find((x) => x.name === name);
                if (u && checkSecret(pw, u.secret)) {
                  if ((u.privilege ?? 1) >= 15) c3.s.mode = 'priv';
                  return;
                }
                print(c3, '% Login invalid', '');
                if (tries < 2) askUser(c3, tries + 1);
                else c3.s.locked = true;
              },
            };
          },
        };
      };
      askUser(c, 0);
      return true;
    }
    return false;
  }

  private withLogs(c: Ctx, fn: () => void): OutLine[] {
    const before = snapshotStatus(this.env.net);
    fn();
    settle(this.env.net);
    const logs = statusLogs(this.env.net, before);
    for (const l of logs) {
      if (l.device === this.env.deviceId) c.lines.push(...l.lines.map((text) => ({ text, kind: 'log' as const })));
    }
    const others = logs.filter((l) => l.device !== this.env.deviceId);
    if (others.length) this.env.onOtherLogs?.(others);
    return c.lines;
  }

  submit(raw: string): OutLine[] {
    const c = this.ctx();
    const p = this.s.pending;
    const echoLine: OutLine = { text: this.prompt() + (p?.secret ? '' : raw), kind: 'echo' };
    if (p) {
      this.s.pending = undefined;
      return [echoLine, ...this.withLogs(c, () => p.answer(c, p.secret ? raw : raw.trim()))];
    }
    if (this.s.locked && this.unlock(c)) return [echoLine, ...c.lines];
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) return [echoLine];
    this.history.push(line);
    if (this.history.length > 100) this.history.shift();
    const promptLen = echoLine.text.length - raw.length;
    return [echoLine, ...this.withLogs(c, () => this.execute(c, line, promptLen))];
  }

  private execute(c: Ctx, line: string, promptLen: number) {
    const tree = treeFor(c);
    // Filtre « | include … » : commande réelle, non gérée. Le dire plutôt que de la refuser comme invalide.
    const bar = line.indexOf('|');
    if (bar > 0) {
      const left = parse(tree, line.slice(0, bar));
      if (left.ok && !left.node.unsupported) {
        fail(c, PIPE_NOT_HANDLED);
        return;
      }
    }
    let res = parse(tree, line);
    // En sous-mode, une commande invalide ici mais valide en mode global est acceptée (comme sur IOS) et ramène
    // en (config) : « ip dhcp pool », « ip route » ou « ip nat inside source » tapés en (config-if), par exemple.
    if (!res.ok && SUB_MODES.includes(c.s.mode) && res.error === 'invalid') {
      const g = parse(configTree(c.dev.kind), line);
      if (g.ok) {
        toConfig(c.s);
        res = g;
      }
    }
    if (!res.ok) {
      const exec = c.s.mode === 'user' || c.s.mode === 'priv';
      if (res.error === 'invalid' && exec && tokenize(line).length === 1) {
        fail(c, '% Unknown command or computer name, or unable to find computer address');
      } else if (res.error === 'invalid') {
        fail(c, ' '.repeat(promptLen + res.pos) + '^', '% Invalid input detected at \'^\' marker.');
      } else if (res.error === 'incomplete') fail(c, '% Incomplete command.');
      else fail(c, `% Ambiguous command:  "${line.trim()}"`);
      return;
    }
    if (res.node.unsupported) {
      fail(c, res.node.unsupported);
      return;
    }
    c.words = res.words;
    res.node.run?.(c, res.args);
  }

  help(line: string): { lines: OutLine[]; keep: string } {
    if (this.s.pending) return { lines: [], keep: line };
    const c = this.ctx();
    const echoLine: OutLine = { text: this.prompt() + line + '?', kind: 'echo' };
    const r = help(treeFor(c), line);
    if ('error' in r) {
      const lines: OutLine[] = r.error === 'invalid'
        ? [err(' '.repeat(this.prompt().length + r.pos) + '^'), err('% Invalid input detected at \'^\' marker.')]
        : [err(`% Ambiguous command:  "${line.trim()}"`)];
      return { lines: [echoLine, ...lines], keep: line };
    }
    return { lines: [echoLine, ...r.lines.map(out)], keep: line };
  }

  complete(line: string): string {
    if (this.s.pending) return line;
    return complete(treeFor(this.ctx()), line);
  }

  ctrlZ(line: string): OutLine[] {
    const c = this.ctx();
    const echoLine: OutLine = { text: this.prompt() + line + '^Z', kind: 'echo' };
    if (this.s.pending) {
      this.s.pending = undefined;
      return [echoLine];
    }
    if (this.s.mode === 'config' || SUB_MODES.includes(this.s.mode)) endConfig(c);
    return [echoLine, ...c.lines];
  }

  ctrlC(line: string): OutLine[] {
    const c = this.ctx();
    const echoLine: OutLine = { text: this.prompt() + line + '^C', kind: 'echo' };
    if (this.s.pending) {
      this.s.pending = undefined;
      return [echoLine];
    }
    if (this.s.mode === 'config' || SUB_MODES.includes(this.s.mode)) endConfig(c);
    return [echoLine, ...c.lines];
  }
}
