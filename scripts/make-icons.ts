// Génère les icônes PNG de l'appli à partir de public/icons/icon.svg.
import { readFileSync } from 'node:fs';
import { launch } from './browser.ts';

const svg = readFileSync('public/icons/icon.svg', 'utf8');
const browser = await launch();
for (const size of [192, 512]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: `public/icons/icon-${size}.png`, omitBackground: true });
  await page.close();
}
await browser.close();
console.log('Icônes générées.');
