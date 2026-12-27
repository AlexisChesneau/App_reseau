// Pictogrammes originaux des équipements (dessinés à la main, centrés sur 0,0).
import type { DeviceKind } from '../engine';

export function DeviceGlyph({ kind }: { kind: DeviceKind }) {
  if (kind === 'router') {
    return (
      <g>
        <circle r="26" fill="#1f4f7a" stroke="#6cc3ff" strokeWidth="2" />
        {/* quatre flèches : le routeur aiguille les paquets */}
        <g stroke="#e8f6ff" strokeWidth="3" strokeLinecap="round" fill="none">
          <path d="M-15 -6 H-4 M-8 -10 L-4 -6 L-8 -2" />
          <path d="M15 6 H4 M8 2 L4 6 L8 10" />
          <path d="M6 -15 V-4 M2 -8 L6 -4 L10 -8" />
          <path d="M-6 15 V4 M-10 8 L-6 4 L-2 8" />
        </g>
      </g>
    );
  }
  if (kind === 'switch') {
    return (
      <g>
        <rect x="-30" y="-17" width="60" height="34" rx="7" fill="#155e57" stroke="#4fe0c8" strokeWidth="2" />
        <g stroke="#e6fffb" strokeWidth="3" strokeLinecap="round" fill="none">
          <path d="M-18 -5 H14 M9 -10 L14 -5 L9 0" />
          <path d="M18 6 H-14 M-9 1 L-14 6 L-9 11" />
        </g>
      </g>
    );
  }
  if (kind === 'firewall') {
    return (
      <g>
        {/* bouclier traversé par un mur de briques : le pare-feu filtre */}
        <path d="M0 -27 L23 -18 V0 C23 15 12 24 0 28 C-12 24 -23 15 -23 0 V-18 Z" fill="#6b2430" stroke="#ff8a8a" strokeWidth="2" strokeLinejoin="round" />
        <g stroke="#ffe9e9" strokeWidth="2.5" strokeLinecap="round" fill="none">
          <path d="M-14 -8 H14 M-14 2 H14 M-10 12 H10" />
          <path d="M-4 -8 V2 M6 2 V12 M4 -18 V-8 M-6 2 V12" />
        </g>
      </g>
    );
  }
  if (kind === 'pc') {
    return (
      <g>
        {/* écran sur pied : le poste fixe */}
        <rect x="-24" y="-24" width="48" height="32" rx="3" fill="#3a3352" stroke="#c4a7ff" strokeWidth="2" />
        <rect x="-19" y="-19" width="38" height="22" rx="1.5" fill="#1b2235" />
        <path d="M-5 8 L-7 17 H7 L5 8" fill="#4a4266" stroke="#c4a7ff" strokeWidth="2" strokeLinejoin="round" />
        <path d="M-15 19 H15" stroke="#c4a7ff" strokeWidth="3" strokeLinecap="round" />
      </g>
    );
  }
  if (kind === 'server') {
    return (
      <g>
        {/* tour avec trois tiroirs et leurs voyants : le serveur */}
        <rect x="-17" y="-27" width="34" height="54" rx="4" fill="#1f4a3a" stroke="#7fe3a0" strokeWidth="2" />
        <g stroke="#dfffee" strokeWidth="2.5" strokeLinecap="round">
          <path d="M-10 -15 H4 M-10 -2 H4 M-10 11 H4" />
        </g>
        <g fill="#7fe3a0">
          <circle cx="10" cy="-15" r="2.2" />
          <circle cx="10" cy="-2" r="2.2" />
          <circle cx="10" cy="11" r="2.2" />
        </g>
      </g>
    );
  }
  if (kind === 'ap') {
    return (
      <g>
        {/* boîtier plat surmonté d'ondes : le point d'accès diffuse le Wi-Fi */}
        <g stroke="#f7a1d0" strokeWidth="2.6" strokeLinecap="round" fill="none">
          <path d="M-7 -12 A9 9 0 0 1 7 -12" />
          <path d="M-13 -17 A16 16 0 0 1 13 -17" />
          <path d="M-19 -22 A23 23 0 0 1 19 -22" />
        </g>
        <rect x="-26" y="-4" width="52" height="20" rx="10" fill="#5a2a48" stroke="#f7a1d0" strokeWidth="2" />
        <g fill="#ffe3f2">
          <circle cx="-12" cy="6" r="2.2" />
          <circle cx="-4" cy="6" r="2.2" />
        </g>
      </g>
    );
  }
  return (
    <g>
      <rect x="-21" y="-20" width="42" height="28" rx="3" fill="#3b3f4a" stroke="#ffcf7a" strokeWidth="2" />
      <rect x="-16" y="-15" width="32" height="18" rx="1.5" fill="#1b2a3a" />
      <path d="M-27 12 H27 L22 18 H-22 Z" fill="#555b68" stroke="#ffcf7a" strokeWidth="2" strokeLinejoin="round" />
    </g>
  );
}


// Icônes d'interface (traits simples, 24×24) : rendu identique sur tous les téléphones.
const PATHS = {
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  link: 'M9 15l6-6M10.5 6.5l1.8-1.8a4 4 0 015.7 5.7l-1.8 1.8M13.5 17.5l-1.8 1.8a4 4 0 01-5.7-5.7l1.8-1.8',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3',
  menu: 'M4 6h16M4 12h16M4 18h16',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  back: 'M15 5l-7 7 7 7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  wrap: 'M4 7h13a3 3 0 010 6H9M12 10l-3 3 3 3M4 17h5',
  enter: 'M19 5v7a3 3 0 01-3 3H6M10 11l-4 4 4 4',
  edit: 'M4 20h4L19 9l-4-4L4 16v4z',
  power: 'M12 3v8M6.3 7a8 8 0 1011.4 0',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  target: 'M12 12m-8 0a8 8 0 1016 0a8 8 0 10-16 0M12 12m-3 0a3 3 0 106 0a3 3 0 10-6 0',
  flask: 'M9 3h6M10 3v6l-5 9a2 2 0 002 3h10a2 2 0 002-3l-5-9V3',
  upload: 'M12 16V4M7 9l5-5 5 5M5 20h14',
  download: 'M12 4v12M7 11l5 5 5-5M5 20h14',
  broom: 'M14 4l6 6M4 20l7-7M8 13l3 3-4 4H4v-3z',
  info: 'M12 12m-9 0a9 9 0 1018 0a9 9 0 10-18 0M12 11v6M12 7h.01',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 018 0v3',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  bulb: 'M9 18h6M10 21h4M12 3a6 6 0 00-4 10.5c.8.8 1 1.5 1 2.5h6c0-1 .2-1.7 1-2.5A6 6 0 0012 3z',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12l5 5L20 7',
  cross: 'M6 6l12 12M18 6L6 18',
  warn: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  restart: 'M4 12a8 8 0 108-8H7M10 1L7 4l3 3',
  wifi: 'M2 9a15 15 0 0120 0M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0M12 19.5h.01',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 22, color = 'currentColor' }: { name: IconName; size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none' }}>
      <path d={PATHS[name]} />
    </svg>
  );
}
