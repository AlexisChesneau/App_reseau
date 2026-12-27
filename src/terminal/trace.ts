// Coupe les sauts finaux d'un traceroute qui ne répondraient plus
// (le simulateur le sait : inutile d'afficher 30 lignes d'étoiles).
export function trimTrace<T extends { probes: { status: string }[] }>(hops: T[]): { hops: T[]; cut: boolean } {
  let lastUseful = -1;
  hops.forEach((h, i) => {
    if (h.probes.some((p) => p.status !== 'timeout')) lastUseful = i;
  });
  const keep = lastUseful + 1 + 3;
  if (hops.length >= 30 && hops.length > keep) return { hops: hops.slice(0, keep), cut: true };
  return { hops, cut: false };
}
