// test/cloud-browser.test.mjs — the built page's "Join a mining cloud": a CloudServer on a local
// port, two devices (browser profiles) open dist/weave-tab-miner.html and join it, meet through the relay, link directly
// (WebRTC, the relay carrying the signals), and each shows the other in the cloud's log;
// a tab opened on the first device after both close is the same member and still sees them
// (the server kept the log).
// Run: node test/cloud-browser.test.mjs [path to the built page]
//   (PLAYWRIGHT_MODULE and PLAYWRIGHT_CHANNEL as in peers-browser.test.mjs)
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudServer } from '../apps/node/cloud-server.mjs';
import { TestCase } from './test-case.mjs';

class CloudBrowserTest extends TestCase {
  static async chromium() {
    const module = process.env.PLAYWRIGHT_MODULE ? await import(process.env.PLAYWRIGHT_MODULE) : await import('playwright-core').catch(() => import('playwright'));
    return module.chromium;
  }

  async run() {
    const pageUrl = pathToFileURL(path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url)))).href;
    const server = new CloudServer({});
    const url = `http://127.0.0.1:${await server.listen()}`;
    // Headless Chromium hides local addresses behind mDNS names, which do not resolve here.
    const browser = await (await CloudBrowserTest.chromium()).launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined, args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
    try {
      const devices = [await browser.newContext(), await browser.newContext()]; // separate storage: two devices
      const open = async (device) => {
        const page = await device.newPage();
        page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
        await page.goto(pageUrl);
        return page;
      };
      const tabs = [await open(devices[0]), await open(devices[1])];
      for (const tab of tabs) {
        await tab.fill('#cloudUrl', url);
        await tab.click('#joinCloudButton');
        await tab.waitForFunction(() => /Joined/.test(document.getElementById('cloudStatus').textContent), null, { timeout: 10_000 });
      }
      const linked = await tabs[0].waitForFunction(() => /\(by relay\)|[0-9a-f]{10}…$/.test(document.getElementById('groupLinked').textContent), null, { timeout: 10_000 }).then(() => true, () => false);
      this.report('two tabs join the cloud and reach each other', linked, await tabs[0].textContent('#groupLinked'));
      const direct = await tabs[0].waitForFunction(() => { const text = document.getElementById('groupLinked').textContent; return text !== 'none yet' && !text.includes('(by relay)'); }, null, { timeout: 10_000 }).then(() => true, () => false);
      this.report('and link directly, the relay having carried the signals', direct, await tabs[0].textContent('#groupLinked'));
      await tabs[0].evaluate(() => window.app?.readCloudLog?.());
      const shown = await tabs[0].waitForFunction(() => /2 member/.test(document.getElementById('cloudMembers').textContent), null, { timeout: 20_000 }).then(() => true, () => false);
      this.report('each tab shows both members from the cloud\'s log', shown, (await tabs[0].textContent('#cloudMembers')).slice(0, 120));

      const firstMember = await tabs[0].textContent('#memberId');
      await Promise.all(tabs.map((tab) => tab.close()));
      const returning = await open(devices[0]);
      await returning.fill('#cloudUrl', url);
      await returning.click('#joinCloudButton');
      const remembered = await returning.waitForFunction(() => /2 member/.test(document.getElementById('cloudMembers').textContent), null, { timeout: 10_000 }).then(() => true, () => false)
        && (await returning.textContent('#memberId')) === firstMember;
      this.report('with every tab closed, one coming back still finds the cloud\'s record (and is the same member)', remembered, (await returning.textContent('#cloudMembers')).slice(0, 120));
    } finally {
      await browser.close();
      await server.close();
    }
    this.finish();
  }
}

await new CloudBrowserTest().run();
