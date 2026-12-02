// test/cloud-browser.test.mjs — the built page's "Join a mining cloud", as people would use it:
// two devices (browser profiles) open dist/weave-tab-miner.html and join a cloud by name,
// meeting through a Nostr relay (a local one: nostr-test-relay.mjs) with no server, link
// directly, and each shows both members in the record they keep between them. Once every tab
// has closed, a tab on the first device comes back as the same member and still has the
// record. With a cloud server given, the server gets a copy of the record too.
// Run: node test/cloud-browser.test.mjs [path to the built page]   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudServer } from '../apps/node/cloud-server.mjs';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { NostrTestRelay } from './nostr-test-relay.mjs';
import { TestCase } from './test-case.mjs';

class CloudBrowserTest extends TestCase {
  static until(page, condition, timeoutMs = 20_000) {
    return page.waitForFunction(condition, null, { timeout: timeoutMs }).then(() => true, () => false);
  }

  async run() {
    const pageUrl = pathToFileURL(path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url)))).href;
    const relay = new NostrTestRelay();
    const relayUrl = await relay.listen();
    const server = new CloudServer({});
    const serverUrl = `http://127.0.0.1:${await server.listen()}`;
    const browser = await BrowserHarness.launch();
    try {
      const devices = [await BrowserHarness.returningVisitor(browser), await BrowserHarness.returningVisitor(browser)]; // separate storage: two devices
      const open = async (device) => {
        const page = await device.newPage();
        page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
        await page.goto(pageUrl);
        return page;
      };
      const join = async (page, name, server = '') => {
        await BrowserHarness.reveal(page, '#cloudRelays'); // in Settings
        await page.fill('#cloudRelays', relayUrl);
        await page.fill('#cloudUrl', server);
        await BrowserHarness.reveal(page, '#cloudName'); // in Peers
        await page.fill('#cloudName', name);
        await page.click('#joinCloudButton');
        return CloudBrowserTest.until(page, () => /Joined/.test(document.getElementById('cloudStatus').textContent), 10_000);
      };

      const cloud = `test-cloud-${Date.now()}`;
      const tabs = [await open(devices[0]), await open(devices[1])];
      const joined = await Promise.all(tabs.map((tab) => join(tab, cloud)));
      this.report('two devices join a cloud by name, with no server', joined.every(Boolean), await tabs[0].textContent('#cloudStatus'));
      const met = await CloudBrowserTest.until(tabs[0], () => /[0-9a-f]{10}…/.test(document.getElementById('groupLinked').textContent));
      this.report('they find each other through the relay and link directly', met && !(await tabs[0].textContent('#groupLinked')).includes('by relay'), await tabs[0].textContent('#groupLinked'));
      const shown = await Promise.all(tabs.map((tab) => CloudBrowserTest.until(tab, () => /^2 member/.test(document.getElementById('cloudMembers').textContent))));
      this.report('each shows both members, from the record they keep between them', shown.every(Boolean), (await tabs[1].textContent('#cloudMembers')).slice(0, 100));

      // Earnings: a payout wallet registered on one tab is in the record the other keeps; withdrawing waits for a pool key.
      const wallet = 'W'.repeat(43);
      await tabs[0].fill('#payoutWalletInput', wallet);
      await tabs[0].click('#registerWalletButton');
      // Posting to the record can take a moment on a slow machine (CI), so wait for its answer.
      const registered = await CloudBrowserTest.until(tabs[0], () => /Withdrawals will go to W{43}/.test(document.getElementById('payoutStatus').textContent))
        && await CloudBrowserTest.until(tabs[1], () => document.querySelectorAll('#cloudMemberRows tr').length === 2);
      this.report('a member registers its payout wallet in the cloud\'s record', registered, await tabs[0].textContent('#payoutStatus'));
      await tabs[0].click('#withdrawButton');
      await CloudBrowserTest.until(tabs[0], () => /^Not withdrawn/.test(document.getElementById('payoutStatus').textContent), 5000);
      this.report('withdrawing before the cloud has a pool key says why not', /no pool key yet/.test(await tabs[0].textContent('#payoutStatus')), await tabs[0].textContent('#payoutStatus'));
      this.report('the earnings say withdrawals open with the pool key', /withdrawals open once the cloud has formed its pool key/.test(await tabs[0].textContent('#payoutSummary')), await tabs[0].textContent('#payoutSummary'));

      // Handing over before any pool key: nothing waits on this tab, so it may close at once; it stops offering a share.
      await tabs[1].click('#leaveCloudButton');
      const handedOver = await CloudBrowserTest.until(tabs[1], () => /can close now/.test(document.getElementById('leaveStatus').textContent), 10_000);
      this.report('"Hand over and leave" with no pool key yet says the tab can close, and stops offering a share', handedOver && !(await tabs[1].isChecked('#offerPoolShareInput')), await tabs[1].textContent('#leaveStatus'));

      const firstMember = await tabs[0].textContent('#memberId');
      await Promise.all(tabs.map((tab) => tab.close()));
      const returning = await open(devices[0]);
      await join(returning, cloud);
      const remembered = await CloudBrowserTest.until(returning, () => /^2 member/.test(document.getElementById('cloudMembers').textContent), 10_000);
      this.report('with every tab closed, the first device comes back as the same member, record intact', remembered && (await returning.textContent('#memberId')) === firstMember, (await returning.textContent('#cloudMembers')).slice(0, 100));
      await returning.close();

      const withServer = await open(devices[1]);
      await join(withServer, `${cloud}-served`, serverUrl);
      const copied = await CloudBrowserTest.until(withServer, () => true, 1000) && await new Promise((resolve) => setTimeout(() => resolve(server.log.events.length >= 2), 1500));
      this.report('given a cloud server, the server keeps a copy of the record', copied, `${server.log.events.length} events on the server`);
    } finally {
      await browser.close();
      await server.close();
      await relay.close();
    }
    this.finish();
  }
}

await new CloudBrowserTest().run();
