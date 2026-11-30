// test/peers-browser.test.mjs — the peers layer (PeerSession) between real browser pages over
// WebRTC: page A invites B and C with codes, B and C are introduced through A (and trust
// each other on A's word) and link directly, and then
// B and C (key shares 1 and 2) sign a localnet block with the group key over their link,
// every message signed by its member. The pages load the library straight from this
// repository, served on a local port.
// Run: node test/peers-browser.test.mjs [fixtures directory]
//   (PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs to use a Playwright other than this
//   repository's; PLAYWRIGHT_CHANNEL=chrome for an installed Chrome, as check-page.mjs)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { TestCase } from './test-case.mjs';

class PeersBrowserTest extends TestCase {
  static ROOT = fileURLToPath(new URL('..', import.meta.url));
  static TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.html': 'text/html' };

  /** Serves this repository's files (and nothing outside it) on a free local port. */
  static serve() {
    const server = createServer((request, response) => {
      const relative = decodeURIComponent(new URL(request.url, 'http://local').pathname);
      const file = path.join(PeersBrowserTest.ROOT, relative === '/' ? 'test/peers-browser-page.html' : relative);
      if (!file.startsWith(PeersBrowserTest.ROOT) || !existsSync(file)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': PeersBrowserTest.TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
  }

  static async chromium() {
    const module = process.env.PLAYWRIGHT_MODULE ? await import(process.env.PLAYWRIGHT_MODULE) : await import('playwright-core').catch(() => import('playwright'));
    return module.chromium;
  }

  async run() {
    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    const server = await PeersBrowserTest.serve();
    const origin = `http://127.0.0.1:${server.address().port}`;
    // Headless Chromium hides local addresses behind mDNS names, which do not resolve here.
    const browser = await (await PeersBrowserTest.chromium()).launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined, args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
    try {
      const pages = await Promise.all([0, 1, 2].map(async () => {
        const page = await browser.newPage();
        page.on('pageerror', (error) => console.log(`page error: ${error.message}`));
        await page.goto(origin);
        return page;
      }));
      const [a, b, c] = pages;
      const ids = await Promise.all(pages.map((page) => page.evaluate(() => window.peers.start())));
      // No roster given: A trusts B and C from their codes, they trust A likewise, and B and C trust each other because A introduced them.

      for (const invitee of [b, c]) {
        const invite = await a.evaluate(() => window.peers.invite());
        const reply = await invitee.evaluate((code) => window.peers.accept(code), invite);
        await a.evaluate((code) => window.peers.complete(code), reply);
      }
      const linked = await Promise.all(pages.map((page) => page.evaluate(() => window.peers.waitForLinks(2, 8000))));
      this.report('A links to B and C by invite codes', linked[0].length === 2, linked[0].map((id) => id.slice(0, 8)).join(', '));
      this.report('B and C, introduced through A, link to each other directly', linked[1].includes(ids[2]) && linked[2].includes(ids[1]));

      const echoed = await b.evaluate((cId) => window.peers.ask(cId, 'are you there?'), ids[2]);
      this.report('a signed message goes from B to C over their own link', echoed === 'yes: are you there?', String(echoed));

      const childFile = existsSync(fixtures) ? readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0] : null;
      if (!childFile || !existsSync(path.join(PeersBrowserTest.ROOT, 'vendor/threshold-cggmp24/threshold-cggmp24_bg.wasm'))) {
        console.log('SKIP  signing across pages: needs localnet fixtures and the cggmp24 build');
        return this.finish();
      }
      const childUrl = `/${path.relative(PeersBrowserTest.ROOT, path.resolve(fixtures, childFile))}`;
      await Promise.all(pages.map((page, keyIndex) => page.evaluate(({ keyIndex, keyMembers }) => window.peers.joinGroup({ keyIndex, keyMembers }), { keyIndex, keyMembers: ids })));
      const started = Date.now();
      const signed = await b.evaluate((url) => window.peers.signBlock(url, [1, 2]), childUrl).catch(async (error) => {
        for (const [index, page] of pages.entries()) console.log(`page ${'ABC'[index]}: ${JSON.stringify(await page.evaluate(() => window.peers.diagnosis()))}`);
        throw error;
      });
      const problem = await BlockVerifier.problem(signed);
      this.report('B and C sign a block with the group key across their pages, and it passes BlockVerifier', problem === null, problem ?? `${Date.now() - started} ms`);
    } finally {
      await browser.close();
      server.close();
    }
    this.finish();
  }
}

await new PeersBrowserTest().run();
