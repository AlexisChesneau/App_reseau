// Lance le Chromium headless installé localement (cache Playwright).
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

export function findChromium(): string {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = join(homedir(), '.cache', 'ms-playwright');
  const dirs = existsSync(base) ? readdirSync(base).sort().reverse() : [];
  for (const d of dirs) {
    const shell = join(base, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
    if (existsSync(shell)) return shell;
    const full = join(base, d, 'chrome-linux64', 'chrome');
    if (existsSync(full)) return full;
  }
  throw new Error('Chromium introuvable : définissez CHROMIUM_PATH.');
}

export function launch() {
  return chromium.launch({ executablePath: findChromium() });
}
