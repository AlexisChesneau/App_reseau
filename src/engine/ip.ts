// Outils IPv4 : conversion, masques, réseaux.

export function isIpv4(s: string): boolean {
  const parts = s.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

export function ipToInt(s: string): number {
  const p = s.split('.').map(Number);
  return (((p[0] ?? 0) << 24) | ((p[1] ?? 0) << 16) | ((p[2] ?? 0) << 8) | (p[3] ?? 0)) >>> 0;
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** Vrai si le masque est contigu (ex. 255.255.255.0) */
export function isValidMask(s: string): boolean {
  if (!isIpv4(s)) return false;
  const n = ipToInt(s);
  const inv = ~n >>> 0;
  return (inv & (inv + 1)) === 0;
}

export function maskToPrefix(mask: string): number {
  let n = ipToInt(mask);
  let c = 0;
  while (n & 0x80000000) {
    c++;
    n = (n << 1) >>> 0;
  }
  return c;
}

export function prefixToMask(prefix: number): string {
  return intToIp(prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);
}

export function networkOf(ip: string, mask: string): string {
  return intToIp((ipToInt(ip) & ipToInt(mask)) >>> 0);
}

export function broadcastOf(ip: string, mask: string): string {
  return intToIp(((ipToInt(ip) & ipToInt(mask)) | (~ipToInt(mask) >>> 0)) >>> 0);
}

export function sameSubnet(a: string, b: string, mask: string): boolean {
  return networkOf(a, mask) === networkOf(b, mask);
}

/** Adresse utilisable par un hôte avec ce masque (ni réseau, ni broadcast) */
export function isHostAddress(ip: string, mask: string): boolean {
  const prefix = maskToPrefix(mask);
  if (prefix >= 31) return true;
  return ip !== networkOf(ip, mask) && ip !== broadcastOf(ip, mask);
}

export function maskHex(mask: string): string {
  return '0x' + ipToInt(mask).toString(16).toUpperCase().padStart(8, '0');
}

/** Format MAC IOS : 0001.4280.1a01 */
export function macFromCounter(n: number): string {
  const hex = (0x00d0_0000_0000 + n).toString(16).padStart(12, '0');
  return `${hex.slice(0, 4)}.${hex.slice(4, 8)}.${hex.slice(8, 12)}`;
}

/** Format MAC Windows : 00-D0-00-00-00-01 */
export function macWindows(mac: string): string {
  const h = mac.replace(/\./g, '');
  return (h.match(/../g) ?? []).join('-');
}
