// test/shell-browser.test.mjs — the built page's frame (ShellPanel): one view at a time, chosen
// in the sidebar or named in the address, the top bar's Start following the state, the
// status bar filled from the app, and the theme setting remembered. With a directory as its
// second argument, it saves a screenshot of each view there for review. The page is served
// over http, as on GitHub Pages: opened from disk, Chromium loses a localStorage write made
// just before a reload of this page (11 of 15 at 300 ms; see docs/TODO.md).
// Run: node test/shell-browser.test.mjs [path to the built page] [screenshot directory]   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { TestCase } from './test-case.mjs';

class ShellBrowserTest extends TestCase {
  static VIEWS = ['overview', 'storage', 'mining', 'peers', 'wallet', 'activity', 'settings', 'help'];

  async run() {
    const builtPage = path.relative(BrowserHarness.ROOT, path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url))));
    const server = await BrowserHarness.serve(builtPage);
    const pageUrl = `http://127.0.0.1:${server.address().port}/`;
    const shots = process.argv[3] ?? null;
    if (shots) mkdirSync(shots, { recursive: true });
    const browser = await BrowserHarness.launch();
    try {
      const page = await (await BrowserHarness.returningVisitor(browser, { viewport: { width: 1200, height: 900 } })).newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(pageUrl);
      const shown = () => page.evaluate(() => [...document.querySelectorAll('[data-view]')].filter((view) => !view.hidden).map((view) => view.dataset.view));
      this.report('one view shows at first: the overview', (await shown()).join() === 'overview', (await shown()).join());

      let everyView = true;
      for (const name of ShellBrowserTest.VIEWS) {
        await page.click(`[data-nav="${name}"]`);
        await page.waitForFunction((view) => !document.querySelector(`[data-view="${view}"]`).hidden, name, { timeout: 2000 }).catch(() => {});
        const now = await shown();
        const current = await page.getAttribute(`[data-nav="${name}"]`, 'aria-current');
        everyView &&= now.join() === name && current === 'page';
        if (shots) await page.screenshot({ path: `${shots}/view-${name}.png` });
      }
      this.report('each sidebar entry shows its view alone, marked current', everyView);

      await page.goto(`${pageUrl}#peers`);
      this.report('an address naming a view opens it', (await shown()).join() === 'peers');
      await page.evaluate(() => { location.hash = 'not-a-view'; });
      await page.waitForTimeout(50);
      this.report('an anchor that is not a view leaves the view as it is', (await shown()).join() === 'peers');

      await page.waitForFunction(() => document.getElementById('statusHeight').textContent !== '—', null, { timeout: 10_000 }).catch(() => {});
      this.report('the status bar and top bar show the block height', /\d/.test(await page.textContent('#statusHeight')) && (await page.textContent('#topHeight')) === (await page.textContent('#statusHeight')), await page.textContent('#statusHeight'));
      this.report('the top bar says stopped, and offers Start', (await page.textContent('#appState')) === 'Stopped' && (await page.textContent('#topStartButton')) === 'Start');

      await page.click('[data-nav="settings"]');
      await page.selectOption('#themeSelect', 'dark');
      await page.reload();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 15_000 }).catch(() => {});
      this.report('the theme setting is remembered', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark' && (await page.inputValue('#themeSelect')) === 'dark',
        `theme ${await page.evaluate(() => document.documentElement.dataset.theme)}, select ${await page.inputValue('#themeSelect')}`);
      await page.click('[data-nav="help"]');
      await page.click('#helpDocuments button[data-document="PROTOCOL.md"]');
      const protocol = await page.textContent('#helpDocument');
      this.report('Help shows the protocol document, with its threshold library section', /The mining cloud's protocol/.test(protocol) && /The threshold library/.test(protocol), protocol.slice(0, 60));
      this.report('its tables and code render as such', (await page.locator('#helpDocument table').count()) > 0 && (await page.locator('#helpDocument pre code').count()) > 0);
      await page.click('#helpDocument a:text("HOSTING.md")');
      this.report('a link to another document opens it in Help', /Hosting: helping a cloud get started/.test(await page.textContent('#helpDocument')));

      // The quick start shows this warning instead of mining when no VDF server answers
      // (reaching that point needs the live network, so here it is shown directly).
      await page.click('[data-nav="overview"]');
      await page.evaluate(() => { document.getElementById('localStepsWarning').hidden = false; });
      await page.click('#mineWithLocalStepsButton');
      await page.waitForFunction(() => document.getElementById('appState').textContent !== 'Stopped', null, { timeout: 5000 }).catch(() => {});
      this.report('"Mine with steps computed here anyway" closes the warning and mines on local steps',
        (await page.isHidden('#localStepsWarning')) && (await page.isChecked('#vdfModeLocal')) && (await page.textContent('#appState')) !== 'Stopped', await page.textContent('#appState'));

      // Left mining, a reload starts again; Stop ends that, and a reload then stays stopped.
      const remembered = () => page.evaluate(() => localStorage.getItem('weave-tab-miner.mining'));
      this.report('choosing local steps is remembered', (await remembered()) === 'local-steps', await remembered());
      await page.reload();
      await page.waitForFunction(() => /left mining/.test(document.getElementById('activityLog').textContent), null, { timeout: 15_000 }).catch(() => {});
      const resumedState = await page.textContent('#appState');
      this.report('a reload of a page left mining starts again', resumedState !== 'Stopped' && (await page.textContent('#topStartButton')) === 'Stop', resumedState);
      await page.click('#topStartButton');
      await page.waitForFunction(() => document.getElementById('appState').textContent === 'Stopped', null, { timeout: 15_000 }).catch(() => {});
      this.report('Stop ends it, even while starting, and forgets it', (await page.textContent('#appState')) === 'Stopped' && (await remembered()) === null,
        `${await page.textContent('#appState')}, ${await remembered()}`);
      await page.reload();
      await page.waitForFunction(() => /ready:/.test(document.getElementById('activityLog').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('and a reload after Stop stays stopped', (await page.textContent('#appState')) === 'Stopped' && !/left mining/.test(await page.textContent('#activityLog')));
      this.report('no page errors', errors.length === 0, errors.join('; '));
    } finally {
      await browser.close();
      server.close();
    }
    this.finish();
  }
}

await new ShellBrowserTest().run();
