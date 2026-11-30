// test/trystero-browser.test.mjs — the vendored Trystero bundle for real, in two browser pages:
// they meet in a password-protected room through a Nostr relay (a local one, see
// nostr-test-relay.mjs, so no public relay is needed), link directly by WebRTC, exchange a
// sealed message, and sign a localnet block with the group key over the link.
// Run: node test/trystero-browser.test.mjs [fixtures directory]   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { NostrTestRelay } from './nostr-test-relay.mjs';
import { TestCase } from './test-case.mjs';

class TrysteroBrowserTest extends TestCase {
  async run() {
    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    const relay = new NostrTestRelay();
    const relayUrl = await relay.listen();
    const server = await BrowserHarness.serve('test/trystero-browser-page.html');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await BrowserHarness.launch();
    try {
      const pages = await Promise.all([0, 1].map(async () => {
        const page = await (await browser.newContext()).newPage();
        page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
        await page.goto(origin);
        return page;
      }));
      const roomId = `room-${Date.now()}`;
      const ids = await Promise.all(pages.map((page) => page.evaluate((options) => window.member.start(options), { relayUrl, roomId })));
      const seen = await Promise.all(pages.map((page) => page.evaluate(() => window.member.waitForPeers(1, 20_000))));
      this.report('two pages meet in the room through the relay, by member id', seen[0][0] === ids[1] && seen[1][0] === ids[0], `${relay.events.length} relay events`);
      this.report('the relay saw only encrypted discovery, no member ids', !relay.events.some((event) => JSON.stringify(event).includes(ids[0].slice(2, 30))));

      await pages[0].evaluate((to) => window.member.say(to, 'over trystero'), ids[1]);
      const heard = await pages[1].evaluate(() => window.member.waitToHear(5000));
      this.report('a sealed message goes between them', heard[0] === 'over trystero', heard.join());

      const childFile = existsSync(fixtures) ? readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0] : null;
      if (!childFile) {
        console.log('SKIP  signing over trystero: no localnet fixtures');
        return this.finish();
      }
      const keyMembers = [ids[0], ids[1], 'f'.repeat(66)]; // key share 2's holder is absent: 0 and 1 sign
      await Promise.all(pages.map((page, keyIndex) => page.evaluate((options) => window.member.joinGroup(options), { keyIndex, keyMembers })));
      const childUrl = `/${path.relative(BrowserHarness.ROOT, path.resolve(fixtures, childFile))}`;
      const signed = await pages[0].evaluate((url) => window.member.signBlock(url, [0, 1]), childUrl);
      const problem = await BlockVerifier.problem(signed);
      this.report('the two sign a block with the group key over Trystero, and it passes BlockVerifier', problem === null, problem ?? '');
    } finally {
      await browser.close();
      server.close();
      await relay.close();
    }
    this.finish();
  }
}

await new TrysteroBrowserTest().run();
