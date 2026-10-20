// Run after `npm run dev` on a host where Playwright Chromium is supported.
// Captures app and original source in the exact same browser, viewport and clock.
// It deliberately makes no pixel-perfect claim: inspect both images before acceptance.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '../evidence');
const viewports = JSON.parse(await fs.readFile(path.join(here, 'fixtures/viewports.json')));
const seed = JSON.parse(await fs.readFile(path.join(here, 'fixtures/reference-seed-v1.json')));
const appURL = process.env.SHIXU_BASE_URL || 'http://127.0.0.1:1420';
const referenceURL = pathToFileURL(path.join(here, 'fixtures/reference.html')).href;
const manifest = { clock: '2026-10-13T10:00:00.000Z', timezone: 'UTC', status: 'running', viewports: [] };
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const landmarks = ['#sidebar', '.topbar', '#main', '.right-panel', '.statusbar', '.page-intro', '#progressCard', '.toolbar', '#taskList'];
try {
  for (const viewport of viewports) {
    const row = { ...viewport, status: 'captured', pixelComparison: 'manual review required' };
    for (const [name, url] of [['reference', referenceURL], ['app', appURL]]) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, timezoneId: 'UTC', locale: 'zh-CN', deviceScaleFactor: 1 });
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date(manifest.clock));
      await page.addInitScript(value => localStorage.setItem('shixu-todo-v1', JSON.stringify(value)), seed);
      await page.goto(url);
      await page.locator('#newTask').waitFor();
      await page.evaluate(() => document.fonts.ready);
      const filename = `${name}-${viewport.width}x${viewport.height}.png`;
      await page.screenshot({ path: path.join(out, filename), animations: 'disabled' });
      row[`${name}Screenshot`] = filename;
      row[`${name}Metrics`] = await page.evaluate(selectors => ({
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
        viewport: { width: innerWidth, height: innerHeight },
        regions: Object.fromEntries(selectors.map(selector => {
          const el = document.querySelector(selector);
          if (!el) return [selector, null];
          const r = el.getBoundingClientRect(), s = getComputedStyle(el);
          return [selector, { x: r.x, y: r.y, width: r.width, height: r.height, display: s.display, background: s.backgroundColor, padding: s.padding, font: s.font }];
        })),
      }), landmarks);
      await context.close();
    }
    manifest.viewports.push(row);
  }
  manifest.status = 'captured; visual review required';
} catch (error) {
  manifest.status = 'failed';
  manifest.reason = error.message;
  throw error;
} finally {
  await fs.writeFile(path.join(out, 'screenshot-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await browser.close();
}
