// Petit plugin maison : après la construction, écrit un service worker
// qui met en cache tous les fichiers de l'application (fonctionnement hors ligne).
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Plugin } from 'vite';

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

export function offlineServiceWorker(): Plugin {
  let publicDir = '';
  return {
    name: 'offline-service-worker',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    generateBundle(_options, bundle) {
      const built = Object.keys(bundle).filter((f) => f !== 'sw.js');
      const pub = publicDir ? listFiles(publicDir).map((f) => relative(publicDir, f).split('\\').join('/')) : [];
      const files = [...new Set(['./', './index.html', ...built.map((f) => `./${f}`), ...pub.map((f) => `./${f}`)])];
      const version = Date.now().toString(36);
      const source = `// Généré automatiquement à la construction : liste des fichiers mis en cache.
const CACHE = 'atelier-reseau-${version}';
const FILES = ${JSON.stringify(files)};
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true, ignoreVary: true }).then((hit) => hit || fetch(e.request).catch(() => caches.match('./index.html', { ignoreVary: true }))),
  );
});
`;
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}
