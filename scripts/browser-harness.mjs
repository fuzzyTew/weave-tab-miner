// scripts/browser-harness.mjs — what the browser tests share: this repository served on a local
// port, and Chromium launched through whichever Playwright is at hand.
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class BrowserHarness {
  static ROOT = fileURLToPath(new URL('..', import.meta.url));
  static TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.html': 'text/html' };

  /** Serves this repository's files (and nothing outside it) on a free local port; "/" is `indexPage`. */
  static ENGINE_PATH = '/engine/';
  static ENGINE_FILES = '/vendor/threshold-cggmp24/';

  /**
   * Serves this repository, `indexPage` at /, and the threshold engine at engine/ as the
   * published site does (build.yml copies vendor/threshold-cggmp24 there): a page making its
   * pool primes in the background loads it from beside itself, and without it a test's page
   * failed now and then on "Failed to fetch dynamically imported module" (Dec 8–17), as soon
   * as its pool member got to its primes.
   */
  static serve(indexPage) {
    const server = createServer((request, response) => {
      let relative = decodeURIComponent(new URL(request.url, 'http://local').pathname);
      if (relative.startsWith(BrowserHarness.ENGINE_PATH)) relative = BrowserHarness.ENGINE_FILES + relative.slice(BrowserHarness.ENGINE_PATH.length);
      const file = path.join(BrowserHarness.ROOT, relative === '/' ? indexPage : relative);
      if (!file.startsWith(BrowserHarness.ROOT) || !existsSync(file)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': BrowserHarness.TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
  }

  /**
   * Chromium, through PLAYWRIGHT_MODULE (a path to another Playwright's index.mjs) or this
   * repository's, on PLAYWRIGHT_CHANNEL if set (chrome, in CI). Headless Chromium hides
   * local addresses behind mDNS names, which do not resolve here, so that is turned off.
   */
  static async launch() {
    const module = process.env.PLAYWRIGHT_MODULE ? await import(process.env.PLAYWRIGHT_MODULE) : await import('playwright-core').catch(() => import('playwright'));
    return module.chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined, args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  }

  /**
   * Opens the page's view holding `selector` (ShellPanel: views are named after # in the
   * address), so it can be clicked or filled; elements outside any view need nothing.
   */
  static async reveal(page, selector) {
    await page.evaluate((target) => {
      const name = document.querySelector(target)?.closest('[data-view]')?.dataset.view;
      if (name) location.hash = name;
    }, selector);
    await page.waitForSelector(selector, { state: 'visible' }).catch(() => {}); // hidden for its own reasons: the action that follows says so
  }

  /** A browser profile (with `options`, a viewport say) that has seen the page's welcome before (LaunchPanel.WELCOMED), so runs about other parts start past it. */
  static async returningVisitor(browser, options = {}) {
    const context = await browser.newContext(options);
    await context.addInitScript(() => localStorage.setItem('weave-tab-miner.welcomed', 'yes'));
    return context;
  }
}
