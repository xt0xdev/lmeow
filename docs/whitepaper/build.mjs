// Renders whitepaper.html to ../LMEOW-upgrade-whitepaper.pdf with headless Chromium.
// Usage: node docs/whitepaper/build.mjs [--shots <dir>]
// Needs Playwright. Set PLAYWRIGHT_DIR to a folder whose node_modules holds it, and CHROME to a Chromium binary if Playwright has none.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(resolve(process.env.PLAYWRIGHT_DIR || here), 'x.js'));
const { chromium } = require('playwright');

const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? resolve(process.argv[shotsAt + 1]) : null;
const out = join(here, '..', 'LMEOW-upgrade-whitepaper.pdf');

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME || undefined });
const page = await browser.newPage({ viewport: { width: 794, height: 1123 }, deviceScaleFactor: 2 });
await page.goto(pathToFileURL(join(here, 'whitepaper.html')).href, { waitUntil: 'load' });
await page.waitForFunction(() => document.documentElement.dataset.ready === '1');

// Report any sheet whose content runs past its fixed A4 box.
const report = await page.evaluate(() => [...document.querySelectorAll('.page')].map((sheet, i) => {
  const box = sheet.getBoundingClientRect();
  const foot = sheet.querySelector('.pf');
  const limit = foot ? foot.getBoundingClientRect().top : box.bottom;
  let lowest = 0;
  for (const node of sheet.querySelectorAll(':scope > *:not(.pf)')) {
    if (getComputedStyle(node).position === 'absolute') continue;
    lowest = Math.max(lowest, node.getBoundingClientRect().bottom);
  }
  return { page: i + 1, spare: Math.round(limit - lowest) };
}));
for (const row of report) console.log(`page ${String(row.page).padStart(2)}  spare ${row.spare}px${row.spare < 6 ? '  <-- overflow' : ''}`);

if (shots) {
  mkdirSync(shots, { recursive: true });
  const sheets = await page.$$('.page');
  for (let i = 0; i < sheets.length; i++) {
    await sheets[i].screenshot({ path: join(shots, `page-${String(i + 1).padStart(2, '0')}.png`) });
  }
}

await page.emulateMedia({ media: 'print' });
await page.pdf({ path: out, width: '210mm', height: '297mm', printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }, preferCSSPageSize: true });
await browser.close();
console.log('wrote', out);
