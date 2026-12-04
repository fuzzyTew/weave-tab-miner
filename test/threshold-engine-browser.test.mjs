// test/threshold-engine-browser.test.mjs — the threshold engine loads in a browser through
// ThresholdEngineLoader (fetched on demand, as a pool member's tab fetches it), reads a
// key share's public key as the fixtures record it, and makes a key in its worker.
// Run: node test/threshold-engine-browser.test.mjs   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { TestCase } from './test-case.mjs';

class ThresholdEngineBrowserTest extends TestCase {
  async run() {
    const server = await BrowserHarness.serve('test/threshold-engine-browser-page.html');
    const browser = await BrowserHarness.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.address().port}/test/threshold-engine-browser-page.html`);
      await page.waitForFunction(() => window.result, null, { timeout: 30_000 });
      const result = await page.evaluate(() => window.result);
      this.report('the engine loads on demand and reads a key share\'s public key', !result.error && result.publicKey.toLowerCase() === String(result.expected).toLowerCase(), result.error ?? result.publicKey);
      this.report('three parties make a key through the engine\'s sessions, run in a worker', result.keygenOutputs === 3 && result.sessionHost === 'WorkerSessionHost', result.error ?? `${result.keygenOutputs} outputs in ${result.sessionHost}`);
    } finally {
      await browser.close();
      server.close();
    }
    this.finish();
  }
}

await new ThresholdEngineBrowserTest().run();
