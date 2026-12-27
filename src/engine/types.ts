// Modèle de données du réseau simulé.
// Tout est en JSON pur : sauvegarde, export et import sans conversion.

export type DeviceKind = 'router' | 'switch' | 'laptop' | 'pc' | 'server' | 'firewall' | 'ap';
/** Postes avec une seule carte réseau configurée comme sous Windows : laptop, poste fixe, serveur. */
export type HostKind = 'laptop' | 'pc' | 'server';

export interface IpAddr {
  ip: string;
  mask: string;
}

/** Configuration d'une interface (partie "running-config"). */
export type SwitchportMode = 'access' | 'trunk' | 'dynamic-desirable';

export interface IfConfig {
  shutdown: boolean;
  description?: string;
  ip?: IpAddr;
  /** Port de switch : mode configuré. Absent = « dynamic auto » (valeur d'usine). */
  mode?: SwitchportMode;
  /** Port de switch : VLAN en mode accès (absent = 1). */
  accessVlan?: number;
  /** Port de switch : VLAN natif du trunk (absent = 1). */
  nativeVlan?: number;
  /** Port de switch : VLAN autorisés sur le trunk, au format IOS ("10,20-30" ou "none"). Absent = tous. */
  allowedVlans?: string;
  /** Sous-interface de routeur : encapsulation 802.1Q. */
  encap?: { vlan: number; native?: boolean };
  /** Relais DHCP : ip helper-address (une ou plusieurs adresses). */
  helpers?: string[];
  /** ACL appliquées : ip access-group <acl> in | out. */
  aclIn?: string;
  aclOut?: string;
  /** Rôle NAT de l'interface : ip nat inside | outside. */
  nat?: 'inside' | 'outside';
  /** Pare-feu : nom de l'interface (inside, dmz, outside...) et niveau de sécurité (0 à 100). */
  nameif?: string;
  securityLevel?: number;
}

/** Pare-feu : route <interface> <réseau> <masque> <passerelle> [métrique]. */
export interface FwRoute {
  ifname: string;
  network: string;
  mask: string;
  gateway: string;
  metric: number;
}

/** Pare-feu : objet réseau (object network) avec sa règle NAT éventuelle. */
export interface FwObject {
  host?: string;
  subnet?: { ip: string; mask: string };
  nat?: { real: string; mapped: string; type: 'dynamic-interface' | 'static'; ip?: string };
}

/** Adresse dans une ACL : any, host A.B.C.D, ou A.B.C.D wildcard. */
export type AclAddr = { any: true } | { ip: string; wildcard: string };

export interface AclPort {
  op: 'eq' | 'neq' | 'gt' | 'lt' | 'range';
  ports: number[];
}

export interface AclEntry {
  seq: number;
  action: 'permit' | 'deny';
  /** Remarque (ligne remark) : n'agit pas sur le trafic. */
  remark?: string;
  /** ACL étendue : protocole. ACL standard : absent. */
  proto?: 'ip' | 'icmp' | 'tcp' | 'udp';
  src: AclAddr;
  srcPort?: AclPort;
  dst?: AclAddr;
  dstPort?: AclPort;
  /** ICMP : type nommé (echo, echo-reply, unreachable, time-exceeded). */
  icmpType?: string;
  /** TCP : seulement les segments d'une connexion déjà établie (ACK). */
  established?: boolean;
}

export interface Acl {
  type: 'standard' | 'extended';
  /** ACL nommée (ip access-list) ou numérotée (access-list N). */
  named: boolean;
  entries: AclEntry[];
}

export interface DhcpPool {
  network?: string;
  mask?: string;
  defaultRouter?: string;
  dns?: string;
}

export interface NatConfig {
  /** ip nat inside source static <local> <global> */
  statics: { local: string; global: string }[];
  /** ip nat inside source list <acl> interface <if> overload (PAT) */
  overload: { acl: string; iface: string }[];
}

/** Ligne console ou vty (line con 0 / line vty 0 4). */
export interface LineConfig {
  password?: string;
  login?: 'line' | 'local';
  /** vty : protocoles acceptés (absent = tous). */
  transport?: 'ssh' | 'telnet' | 'all' | 'none';
  /** vty : ACL qui filtre les connexions entrantes (access-class N in). */
  accessClass?: string;
  /** vty : configuré avec line vty 0 15 (affiché aussi en line vty 5 15). */
  upTo15?: boolean;
}

/** Route statique : ip route réseau masque (passerelle | interface [passerelle]) [distance]. */
export interface StaticRoute {
  network: string;
  mask: string;
  nextHop?: string;
  iface?: string;
  /** Distance administrative (1 par défaut). */
  distance?: number;
}

/** Processus OSPF (un seul par routeur dans le simulateur, aire 0). */
export interface OspfConfig {
  pid: number;
  routerId?: string;
  networks: { ip: string; wildcard: string; area: number }[];
  passive: string[];
}

/** Configuration IOS d'un routeur ou d'un switch (running ou startup). */
export interface IosConfig {
  hostname: string;
  interfaces: Record<string, IfConfig>;
  routes?: StaticRoute[];
  ospf?: OspfConfig;
  /** enable secret : empreinte au format $1$sel$empreinte. */
  enableSecret?: string;
  /** username <nom> [privilege 15] secret <mot de passe> */
  users?: { name: string; secret: string; privilege?: number }[];
  domainName?: string;
  /** Clés RSA générées (crypto key generate rsa) : taille en bits. */
  rsaBits?: number;
  sshVersion?: 2;
  /** ip default-gateway (switch : passerelle de l'interface de gestion). */
  defaultGateway?: string;
  dhcpExcluded?: { low: string; high?: string }[];
  dhcpPools?: Record<string, DhcpPool>;
  acls?: Record<string, Acl>;
  nat?: NatConfig;
  con?: LineConfig;
  vty?: LineConfig;
  /** Pare-feu : routes, ACL appliquées aux interfaces (access-group), objets réseau. */
  fwRoutes?: FwRoute[];
  accessGroups?: { acl: string; ifname: string }[];
  objects?: Record<string, FwObject>;
}

export interface ArpEntry {
  ip: string;
  mac: string;
  iface: string;
  /** Réponse donnée par un routeur à la place de la cible (proxy ARP). */
  proxy?: boolean;
}

export interface MacEntry {
  vlan: number;
  mac: string;
  port: string;
}

export interface Port {
  /** Nom complet, ex. "GigabitEthernet0/0". */
  name: string;
  mac: string;
}

interface BaseDevice {
  id: string;
  kind: DeviceKind;
  /** Nom affiché sur le schéma (indépendant du hostname IOS). */
  label: string;
  x: number;
  y: number;
  ports: Port[];
  arp: ArpEntry[];
}

/** Bail DHCP accordé par un routeur (état, hors configuration). */
export interface DhcpBinding {
  ip: string;
  mac: string;
  pool: string;
  /** Fin du bail (horodatage), pour l'affichage. */
  expires?: number;
}

/** Traduction NAT active (table « show ip nat translations »). */
export interface NatEntry {
  proto: 'icmp' | 'tcp' | 'udp';
  insideLocal: string;
  insideGlobal: string;
  localPort: number;
  globalPort: number;
  outside: string;
  outsidePort: number;
}

/** Connexion suivie par le pare-feu (show conn). Adresses vues de chaque côté. */
export interface FwConn {
  proto: 'icmp' | 'tcp' | 'udp';
  /** Interface d'arrivée du premier paquet, et interface de sortie. */
  inIf: string;
  outIf: string;
  /** Côté entrée : initiateur (a) et destination telle qu'il l'a visée (b). */
  a: string;
  aPort: number;
  b: string;
  bPort: number;
  /** Côté sortie, après NAT : initiateur traduit et destination réelle. */
  aOut: string;
  aOutPort: number;
  bOut: string;
  bOutPort: number;
  packets: number;
  /** Traduction appliquée (show xlate). */
  xlate?: 'dynamic' | 'static' | 'static-in';
  /** Empreinte de la configuration du pare-feu à la création (connexion oubliée si elle change). */
  cfg?: string;
}

/** État d'exécution d'un équipement IOS (perdu au redémarrage). */
export interface IosState {
  dhcpBindings?: DhcpBinding[];
  nat?: NatEntry[];
  /** Compteurs « (N matches) » des ACL : clé "acl|seq". */
  aclHits?: Record<string, number>;
  /** Pare-feu : connexions actives. */
  conns?: FwConn[];
}

export interface RouterDevice extends BaseDevice {
  kind: 'router';
  running: IosConfig;
  startup: IosConfig | null;
  state?: IosState;
}

export interface SwitchDevice extends BaseDevice {
  kind: 'switch';
  running: IosConfig;
  startup: IosConfig | null;
  /** Adresse MAC des interfaces VLAN (SVI) du switch. */
  baseMac: string;
  macTable: MacEntry[];
  /**
   * Base des VLAN (fichier vlan.dat sur un vrai switch) : hors running-config,
   * elle survit au redémarrage. Le VLAN 1 existe toujours et n'y figure pas.
   */
  vlans: Record<string, { name: string }>;
  state?: IosState;
}

export interface LaptopIpConfig {
  mode: 'static' | 'dhcp';
  ip: string;
  mask: string;
  gateway: string;
  /** DHCP : serveur DNS reçu et serveur qui a accordé le bail. */
  dns?: string;
  dhcpServer?: string;
}

/** Serveur : pool DHCP (comme dans l'onglet Services d'un serveur de simulateur). */
export interface ServerPool {
  name: string;
  /** Passerelle et serveur DNS donnés aux clients (vides = non fournis). */
  gateway: string;
  dns: string;
  /** Première adresse distribuée, masque, et nombre maximal de clients. */
  start: string;
  mask: string;
  max: number;
}

export interface ServerServices {
  dhcp: { on: boolean; pools: ServerPool[] };
  dns: { on: boolean; records: { name: string; ip: string }[] };
  /** Site web : un titre et un texte simple. */
  http: { on: boolean; title: string; body: string };
}

/**
 * Laptop : carte Wi-Fi (sa propre adresse MAC). « on » : le laptop utilise le Wi-Fi au lieu du câble
 * (une seule configuration IP, sur la carte active). Réseau choisi et clé saisie.
 */
export interface HostWifi {
  mac: string;
  on: boolean;
  ssid: string;
  key: string;
}

/** Laptop, poste fixe ou serveur : une carte réseau (et une carte Wi-Fi pour le laptop). */
export interface HostDevice extends BaseDevice {
  kind: HostKind;
  ipConfig: LaptopIpConfig;
  /** Laptop uniquement : carte Wi-Fi. */
  wifi?: HostWifi;
  /** Serveur uniquement : services DHCP, DNS et Web. */
  services?: ServerServices;
  /** Serveur uniquement : baux DHCP accordés. */
  state?: IosState;
}
/** Nom historique : tous les postes partagent le même modèle. */
export type LaptopDevice = HostDevice;

/** Pare-feu à états : trois interfaces, nameif et security-level, ACL, NAT d'objet, table des connexions. */
export interface FirewallDevice extends BaseDevice {
  kind: 'firewall';
  running: IosConfig;
  startup: IosConfig | null;
  state?: IosState;
}

/** Réglages Wi-Fi d'un point d'accès : un SSID, sa sécurité et son VLAN. */
export interface ApWifi {
  /** Vide : aucun réseau diffusé. */
  ssid: string;
  security: 'open' | 'wpa2';
  /** WPA2-Personnel : clé partagée (8 à 63 caractères). */
  key: string;
  /** VLAN du SSID. 1 : trames sans étiquette sur le câble ; autre : étiquetées 802.1Q. */
  vlan: number;
}

/**
 * Point d'accès autonome : pont entre ses clients Wi-Fi et son port Ethernet (GigabitEthernet0).
 * Il n'a pas d'adresse IP et se configure par un formulaire (pas de terminal).
 */
export interface ApDevice extends BaseDevice {
  kind: 'ap';
  wifi: ApWifi;
}

export type Device = RouterDevice | SwitchDevice | HostDevice | FirewallDevice | ApDevice;
export type IosDevice = RouterDevice | SwitchDevice;
/** Équipement qui a une running-config (IOS ou pare-feu). */
export type ConfigDevice = IosDevice | FirewallDevice;

export interface LinkEnd {
  device: string;
  port: string;
}

export interface Link {
  id: string;
  a: LinkEnd;
  b: LinkEnd;
}

export interface Network {
  format: 'atelier-reseau';
  version: 1;
  devices: Record<string, Device>;
  links: Record<string, Link>;
  /** Compteurs pour générer des identifiants et des MAC uniques. */
  counters: { id: number; mac: number };
}

/** Explication d'un blocage, affichée à l'utilisateur. */
export interface Diagnostic {
  device: string;
  iface?: string;
  reason: string;
  hint: string;
}

export function isIos(d: Device): d is IosDevice {
  return d.kind === 'router' || d.kind === 'switch';
}

export function isHost(d: Device): d is HostDevice {
  return d.kind === 'laptop' || d.kind === 'pc' || d.kind === 'server';
}

/** Mot utilisé dans les explications : « un laptop », « un poste fixe », « un serveur ». */
export function hostWord(d: { kind: DeviceKind }): string {
  return d.kind === 'server' ? 'serveur' : d.kind === 'pc' ? 'poste fixe' : 'laptop';
}

/** Équipement qui a une running-config (routeur, switch, pare-feu). */
export function hasConfig(d: Device): d is ConfigDevice {
  return d.kind === 'router' || d.kind === 'switch' || d.kind === 'firewall';
}

/** Nom de l'interface Wi-Fi d'un laptop (comme sous Windows). */
export const WIFI_IF = 'Wi-Fi';
/** Port virtuel d'un point d'accès vers un client Wi-Fi (jamais affiché tel quel). */
export const RADIO_PREFIX = 'Radio:';
export const isRadio = (port: string) => port.startsWith(RADIO_PREFIX);
