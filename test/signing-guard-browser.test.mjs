// test/signing-guard-browser.test.mjs — in a browser, a DoubleSigningGuard over a
// BrowserItemStorage keeps its records in IndexedDB across a reload, reads records older
// versions left in localStorage, and lets only one of two tabs claim rival blocks.
// Run: node test/signing-guard-browser.test.mjs   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { TestCase } from './test-case.mjs';

class SigningGuardBrowserTest extends TestCase {
  /** In `page`, a fresh guard claims a block with `blockHash`; resolves the conflicting hash, or null. */
  static claimIn(page, blockHash) {
    return page.evaluate(async (hash) => {
      const { DoubleSigningGuard } = await import('/src/blocks/signing-guard.js');
      const { BrowserItemStorage } = await import('/src/storage/browser-item-storage.js');
      const guard = new DoubleSigningGuard({ storage: new BrowserItemStorage({ databaseName: 'weave-tab-miner.signed-blocks' }) });
      const conflict = await guard.claim('shared-key', { height: 10, cumulativeDiff: 1000n, previousCumulativeDiff: 900n, blockHash: hash });
      return conflict?.blockHash ?? null;
    }, blockHash);
  }

  async run() {
    const server = await BrowserHarness.serve('index.html');
    const browser = await BrowserHarness.launch();
    try {
      const context = await browser.newContext();
      const url = `http://127.0.0.1:${server.address().port}/test/test-case.mjs`;
      const [first, second] = [await context.newPage(), await context.newPage()];
      await Promise.all([first.goto(url), second.goto(url)]);

      // Two tabs claim rival blocks at once: one signs, the other is shown the first's record.
      const claims = await Promise.all([SigningGuardBrowserTest.claimIn(first, 'tab-a'), SigningGuardBrowserTest.claimIn(second, 'tab-b')]);
      this.report('of two tabs claiming rival blocks at once, exactly one may sign', claims.filter((conflict) => conflict === null).length === 1, JSON.stringify(claims));
      const winner = claims[0] === null ? 'tab-a' : 'tab-b';

      await first.reload();
      this.report('after a reload, a third rival is refused by the stored record', (await SigningGuardBrowserTest.claimIn(first, 'tab-c')) === winner);
      const inIndexedDb = await first.evaluate(() => localStorage.getItem('weave-tab-miner.signed-blocks.shared-key') === null);
      this.report('the record lives in IndexedDB, not localStorage', inIndexedDb);

      // A record an older version left in localStorage still counts.
      const older = await first.evaluate(async () => {
        localStorage.setItem('weave-tab-miner.signed-blocks.older-key', JSON.stringify([{ height: 7, cumulativeDiff: '70', previousCumulativeDiff: '60', blockHash: 'old' }]));
        const { DoubleSigningGuard } = await import('/src/blocks/signing-guard.js');
        const { BrowserItemStorage } = await import('/src/storage/browser-item-storage.js');
        const guard = new DoubleSigningGuard({ storage: new BrowserItemStorage({ databaseName: 'weave-tab-miner.signed-blocks' }) });
        return (await guard.conflictFor('older-key', { height: 7, cumulativeDiff: 70n, previousCumulativeDiff: 60n, blockHash: 'new' }))?.blockHash ?? null;
      });
      this.report('a record an older version kept in localStorage still refuses a rival', older === 'old');
    } finally {
      await browser.close();
      server.close();
    }
    this.finish();
  }
}

await new SigningGuardBrowserTest().run();
