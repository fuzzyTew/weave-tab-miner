// test/storage-scale.test.mjs — the slider scale every storage place shares: none, doubling
// steps, and "max" where a browser offers it; amounts map to positions and back.
// Run: node test/storage-scale.test.mjs
import { StorageScale } from '../src/storage/storage-scale.js';
import { TestCase } from './test-case.mjs';

class StorageScaleTest extends TestCase {
  run() {
    const browser = new StorageScale({ withMax: true });
    this.report('none, 256 MiB doubling to 4 TiB, then max', browser.choices[0] === 0 && browser.choices[1] === 2 ** 28 && browser.choices.at(-2) === 2 ** 42 && browser.choices.at(-1) === 'max' && browser.choices.length === 17);
    this.report('an amount shows at the largest step at or below it', browser.positionOf(3 * 2 ** 30) === browser.positionOf(2 ** 31) && browser.amountAt(browser.positionOf(2 ** 31)) === 2 ** 31);
    this.report('max and none round-trip', browser.amountAt(browser.positionOf('max')) === 'max' && browser.amountAt(browser.positionOf(0)) === 0);
    const bucket = new StorageScale({ largestBytes: 2 ** 47 });
    this.report('a bucket\'s scale has no max: max shows as its largest amount', !bucket.choices.includes('max') && bucket.amountAt(bucket.positionOf('max')) === 2 ** 47);
    this.report('positions past either end clamp', bucket.amountAt(-3) === 0 && bucket.amountAt(99) === 2 ** 47);
    this.finish();
  }
}

new StorageScaleTest().run();
