// Opens the built single file from disk in headless Chromium and checks the main paths:
// real RandomX, replaying the sample block to its own solution, the explorer, packing for
// another address, and restoring packed chunks after a reload.
// Run: npm ci && node test/check-page.mjs [path/to/weave-tab-miner.html]
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { TestCase } from './test-case.mjs';

class PageCheck extends TestCase {
  constructor(htmlPath) {
    super();
    this.url = `file://${path.resolve(htmlPath)}`;
  }

  /** The command line's arguments: [path to the built page]. The browser is BrowserHarness's (PLAYWRIGHT_* there). */
  static async main([htmlPath = fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url))]) {
    const check = new PageCheck(htmlPath);
    try {
      await check.run();
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      // Closed here too, so a failed check ends at once instead of holding the job until its timeout.
      await check.browser?.close();
    }
  }

  /** Opens the view holding `selector` (BrowserHarness.reveal), then does `action` (click, fill, check, uncheck) on it. */
  async act(page, action, selector, ...rest) {
    await BrowserHarness.reveal(page, selector);
    return page[action](selector, ...rest);
  }

  async text(page, selector) {
    return (await page.textContent(selector)).replace(/\s+/g, ' ').trim();
  }

  async waitForLog(page, pattern, timeout) {
    await page.waitForFunction((source) => new RegExp(source).test(document.getElementById('activityLog').textContent), pattern, { timeout });
  }

  async run() {
    const browser = this.browser = await BrowserHarness.launch();
    const context = await BrowserHarness.returningVisitor(browser, { viewport: { width: 1200, height: 1000 } }); // the welcome has its own test
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    let started = Date.now();
    await page.goto(this.url);
    await this.waitForLog(page, 'ready:', 120000);
    await this.waitForLog(page, 'RandomX ready|RandomX unavailable', 120000);
    this.report('RandomX runs in the page', /real/.test(await this.text(page, '#randomxStatus')), `${await this.text(page, '#randomxStatus')} after ${((Date.now() - started) / 1000).toFixed(0)} s`);
    console.log(`      wait: ${await this.text(page, '#expectedWait')} | ${await this.text(page, '#limitList')} | ${await this.text(page, '#rangeHitNote')}`);

    const sharedAddress = JSON.parse(readFileSync(new URL('../data/public-key.json', import.meta.url), 'utf8')).address;
    this.report('opens with the shared key', (await page.inputValue('#walletAddressInput')) === sharedAddress, sharedAddress);
    await this.act(page, 'click', '#verifySampleButton');
    await this.waitForLog(page, 'verification ready', 60000);
    await this.act(page, 'fill', '#addressInput', await page.inputValue('#walletAddressInput'));
    await this.act(page, 'click', '#holdButton');
    this.report('the sample miner is for checking only', /checking only/.test(await this.text(page, '#identityStatus')));

    started = Date.now();
    await this.act(page, 'click', '#startButton');
    await page.waitForSelector('#solutionBanner:not([hidden])', { timeout: 120000 });
    const banner = await this.text(page, '#solutionBanner');
    this.report('replaying the sample block finds its own solution', /own solution/.test(banner) && /nonce 51/.test(banner), `${((Date.now() - started) / 1000).toFixed(0)} s: ${banner.slice(0, 120)}`);
    const explorer = await this.text(page, '#explorerRows');
    this.report('explorer shows H0, H2 and source links', /H0 = RandomX/.test(explorer) && /H2/.test(explorer) && (await page.locator('#explorerRows a').count()) > 10);

    // Pack one sample chunk (32 entropies) for another address, then reload and expect it restored.
    const address = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    await this.act(page, 'fill', '#addressInput', address);
    await this.act(page, 'click', '#addressButton');
    started = Date.now();
    await this.act(page, 'click', '#holdButton');
    await page.waitForFunction(() => /^Packed/.test(document.getElementById('packStatus').textContent), null, { timeout: 600000 });
    this.report('packing one chunk for another address', true, `${await this.text(page, '#packStatus')} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
    // Saving follows the status update, so wait for its log line rather than reading it at once.
    const saved = await this.waitForLog(page, 'saved 1 packed chunk\\b', 30000).then(() => true, () => false);
    this.report('packed chunks saved to browser storage', saved, await this.text(page, '#storageNote'));

    // A typed seed is tested, listed with its result, and remembered across a reload.
    const seed = 'https://seed.invalid';
    await this.act(page, 'fill', '#seedInput', seed);
    started = Date.now();
    await this.act(page, 'click', '#testSourcesButton');
    await this.waitForLog(page, 'source test:', 120000);
    const sourceList = await this.text(page, '#sourceResults');
    this.report('testing sources lists the seed with its result', sourceList.includes(`✗ ${seed}`), `${((Date.now() - started) / 1000).toFixed(0)} s: ${await this.text(page, '#peerStatus')}`);

    await page.reload();
    await this.waitForLog(page, 'ready:', 120000);
    // "RandomX ready:" can be logged before the page restores its fields, so wait for the field itself (briefly).
    await page.waitForFunction((expected) => document.getElementById('seedInput')?.value === expected, seed, { timeout: 10_000 }).catch(() => {});
    this.report('the seed list is remembered', (await page.inputValue('#seedInput')) === seed);
    await this.act(page, 'fill', '#addressInput', address);
    await this.act(page, 'click', '#addressButton');
    await page.waitForTimeout(1000);
    this.report('reloading restores it', /restored 1 packed chunk\b/.test(await this.text(page, '#activityLog')), await this.text(page, '#heldBytes'));

    // Restored chunks stay on disk; a step aimed at one must read it back to try its nonces.
    await this.act(page, 'check', '#aimCheckbox');
    await this.act(page, 'check', '#vdfModeReplay');
    await this.act(page, 'click', '#startButton');
    await page.waitForFunction(() => /no pass|found/.test(document.getElementById('stepRows').textContent), null, { timeout: 120000 }).catch(() => {});
    await this.act(page, 'click', '#stopButton');
    await this.act(page, 'uncheck', '#aimCheckbox');
    this.report('a step reads a held chunk back from storage', /no pass|found/.test(await this.text(page, '#stepRows')), (await this.text(page, '#stepRows')).slice(0, 120));

    // Export this address's chunk, then import it into a fresh browser profile.
    const [download] = await Promise.all([page.waitForEvent('download'), this.act(page, 'click', '#exportChunksButton')]);
    const archivePath = path.join(tmpdir(), download.suggestedFilename());
    await download.saveAs(archivePath);
    const freshContext = await BrowserHarness.returningVisitor(browser);
    const freshPage = await freshContext.newPage();
    freshPage.on('pageerror', (error) => errors.push(error.message));
    await freshPage.goto(this.url);
    await this.waitForLog(freshPage, 'ready:', 120000);
    await freshPage.setInputFiles('#importChunksInput', archivePath);
    await this.waitForLog(freshPage, 'imported 1 packed chunks', 30000).catch(() => {});
    await this.act(freshPage, 'click', '#savedAddresses button');
    await freshPage.waitForTimeout(1000);
    this.report('export then import into a fresh browser', /restored 1 packed chunk\b/.test(await this.text(freshPage, '#activityLog')), `${download.suggestedFilename()} → ${await this.text(freshPage, '#heldBytes')}`);
    await freshContext.close();

    // The bridge: a copy served over http (standing in for the website) holds the chunk;
    // a copy opened from disk asks for it, and the website window sends it after consent.
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(readFileSync(this.url.replace('file://', '')));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const websiteUrl = `http://127.0.0.1:${server.address().port}/weave-tab-miner.html`;
    const bridgeContext = await BrowserHarness.returningVisitor(browser);
    const website = await bridgeContext.newPage();
    website.on('pageerror', (error) => errors.push(error.message));
    await website.goto(websiteUrl);
    await this.waitForLog(website, 'ready:', 120000);
    await website.setInputFiles('#importChunksInput', archivePath);
    await this.waitForLog(website, 'imported 1 packed chunks', 30000);
    await website.close();
    const diskCopy = await bridgeContext.newPage();
    diskCopy.on('pageerror', (error) => errors.push(error.message));
    await diskCopy.goto(this.url);
    await this.waitForLog(diskCopy, 'ready:', 120000);
    await diskCopy.evaluate((url) => localStorage.setItem('weave-tab-miner.share-source', url), websiteUrl);
    const [popup] = await Promise.all([bridgeContext.waitForEvent('page'), this.act(diskCopy, 'click', '#bringChunksButton')]);
    await popup.waitForSelector('#shareRequest:not([hidden])', { timeout: 120000 });
    await this.act(popup, 'click', '#sendChunksButton');
    await this.waitForLog(diskCopy, 'brought 1 chunks from the website copy', 60000).catch(() => {});
    this.report('a copy on disk brings chunks from the website copy', /brought 1 chunks/.test(await this.text(diskCopy, '#activityLog')), await this.text(diskCopy, '#holdStatus'));
    await bridgeContext.close();
    server.close();

    // The one-button start: offline here, it must stop at the live block and say why.
    await this.act(page, 'click', '#quickStartButton');
    await page.waitForFunction(() => /✗|Mining\./.test(document.getElementById('quickStartStages').textContent), null, { timeout: 180000 }).catch(() => {});
    const stages = await this.text(page, '#quickStartStages');
    this.report('the one-button start reports each stage and where it stopped', /✓ Mining for /.test(stages) && /✗|Mining\./.test(stages), stages.slice(0, 160));

    await page.setViewportSize({ width: 400, height: 900 });
    this.report('no sideways scroll at phone width', !(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
    await page.setViewportSize({ width: 1200, height: 1000 });
    await page.screenshot({ path: 'page-check.png', fullPage: true });
    this.report('no page errors', errors.length === 0, errors.join(' | '));
    this.finish();
  }
}

await PageCheck.main(process.argv.slice(2));
