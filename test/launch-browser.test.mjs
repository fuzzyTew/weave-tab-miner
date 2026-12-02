// test/launch-browser.test.mjs — the built page's welcome, as a first-time visitor meets it:
// it opens by itself on the first visit with a small storage default, the slider shows its
// amount, "Not now" closes it for good, "What is this?" brings it back, and the earnings bar
// is there, honestly labelled, from the start.
// Run: node test/launch-browser.test.mjs [path to the built page]   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { TestCase } from './test-case.mjs';

class LaunchBrowserTest extends TestCase {
  async run() {
    const pageUrl = pathToFileURL(path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url)))).href;
    const browser = await BrowserHarness.launch();
    try {
      const device = await browser.newContext();
      const page = await device.newPage();
      page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
      await page.goto(pageUrl);
      const welcomeOpen = () => page.evaluate(() => document.getElementById('launchDialog').open);
      this.report('a first visit opens the welcome', await welcomeOpen());
      this.report('with a small storage default', /^256(\.0)? MiB$/.test(await page.textContent('#launchStorageValue')), await page.textContent('#launchStorageValue'));
      await page.fill('#launchStorageInput', '2');
      this.report('the slider shows the amount chosen', /^1(\.0)? GiB$/.test(await page.textContent('#launchStorageValue')), await page.textContent('#launchStorageValue'));
      await page.fill('#launchStorageInput', '15');
      this.report('the last choice is all the browser allows, past 4 TiB', /^all this browser allows/.test(await page.textContent('#launchStorageValue')), await page.textContent('#launchStorageValue'));
      await page.fill('#launchStorageInput', '14');
      this.report('the one before it is 4 TiB', /^4(\.0)? TiB$/.test(await page.textContent('#launchStorageValue')), await page.textContent('#launchStorageValue'));
      await page.click('#launchNotNowButton');
      this.report('"Not now" closes it', !(await welcomeOpen()));
      await page.reload();
      this.report('and it stays closed on the next visit', !(await welcomeOpen()));
      await page.click('#whatIsThisButton');
      this.report('"What is this?" brings it back', await welcomeOpen());
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.fill('#launchStorageInput', '2');
      await page.uncheck('#launchCloudInput');
      await page.click('#launchStartButton');
      this.report('Start closes it and sets this browser\'s storage amount to the amount chosen', !(await welcomeOpen()) && Number(await page.inputValue('#storageTargetInput')) === 2 ** 30, await page.inputValue('#storageTargetInput'));
      await page.waitForTimeout(300);
      this.report('and starts without a page error', errors.length === 0, errors.join('; '));
      this.report('unticking the cloud is remembered for later starts (Settings shows it)', !(await page.isChecked('#cloudOnStartInput')));
      this.report('the earnings bar says what it counts', /expected value/.test(await page.textContent('.earnings')) && /µAR/.test(await page.textContent('#earnExpected')), await page.textContent('#earnExpected'));
    } finally {
      await browser.close();
    }
    this.finish();
  }
}

await new LaunchBrowserTest().run();
