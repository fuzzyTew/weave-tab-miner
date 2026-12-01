// scripts/pool-forming-browser.mjs — a full run of forming a cloud's pool key with the real
// engine between browser tabs: tabs join one cloud through a local Nostr relay, make their
// primes, propose, make the key and agree on its address. It takes minutes (each tab's
// primes alone are minutes of one core), so it is a script to run by hand, not a test in CI.
// Run: node scripts/pool-forming-browser.mjs [tabs, default 2] [minutes allowed, default 30]
//   (PLAYWRIGHT_* as in browser-harness.mjs)
import { BrowserHarness } from './browser-harness.mjs';
import { NostrTestRelay } from '../test/nostr-test-relay.mjs';

class PoolFormingRun {
  static POLL_MS = 15_000;

  constructor({ tabCount, minutesAllowed }) {
    Object.assign(this, { tabCount, minutesAllowed });
  }

  async run() {
    const relay = new NostrTestRelay();
    const relayUrl = await relay.listen();
    const server = await BrowserHarness.serve('dist/weave-tab-miner.html');
    const pageUrl = `http://127.0.0.1:${server.address().port}/?engine=/vendor/threshold-cggmp24/`;
    const browser = await BrowserHarness.launch();
    const started = Date.now();
    try {
      const tabs = [];
      for (let index = 0; index < this.tabCount; index++) {
        const page = await (await BrowserHarness.returningVisitor(browser)).newPage();
        page.on('pageerror', (error) => console.log(`tab ${index} page error: ${error.message}`));
        await page.goto(pageUrl);
        await BrowserHarness.reveal(page, '#cloudRelays');
        await page.fill('#cloudRelays', relayUrl);
        await BrowserHarness.reveal(page, '#cloudName');
        await page.fill('#cloudName', `pool-run-${started}`);
        await page.click('#joinCloudButton');
        tabs.push(page);
      }
      const deadline = started + this.minutesAllowed * 60_000;
      let addresses = [];
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, PoolFormingRun.POLL_MS));
        const states = await Promise.all(tabs.map((tab) => tab.evaluate(() => [document.getElementById('poolAddress').textContent, document.getElementById('poolStatus').textContent])));
        const minutes = ((Date.now() - started) / 60_000).toFixed(1);
        states.forEach(([address, status], index) => console.log(`${minutes} min  tab ${index}: ${status} | ${address.slice(0, 70)}`));
        addresses = states.map(([address]) => address.split(' ')[0]);
        if (addresses.every((address) => /^[A-Za-z0-9_-]{43}$/.test(address)) && new Set(addresses).size === 1) break;
      }
      const formed = addresses.length && addresses.every((address) => /^[A-Za-z0-9_-]{43}$/.test(address)) && new Set(addresses).size === 1;
      console.log(formed ? `PASS  ${this.tabCount} tabs formed one pool key, ${addresses[0]}, in ${((Date.now() - started) / 60_000).toFixed(1)} min` : `FAIL  no agreed pool key within ${this.minutesAllowed} minutes`);
      process.exitCode = formed ? 0 : 1;
    } finally {
      await browser.close();
      server.close();
      relay.close();
    }
  }
}

await new PoolFormingRun({ tabCount: Number(process.argv[2] ?? 2), minutesAllowed: Number(process.argv[3] ?? 30) }).run();
