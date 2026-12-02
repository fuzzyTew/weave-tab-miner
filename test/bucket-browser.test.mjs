// test/bucket-browser.test.mjs — the built page keeps its chunks in an S3-compatible bucket (a
// local one: fake-s3-server.mjs, with CORS, as B2 or R2 with a CORS rule): chunks saved there
// by another miner (the Node miner's S3ChunkStore) are held by the page; the key is not
// remembered unless asked; and switching back to the browser's own storage works.
// Run: node test/bucket-browser.test.mjs [path to the built page]   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { ConsensusConstants } from '../src/core/constants.js';
import { S3ChunkStore } from '../src/storage/s3-chunk-store.js';
import { S3Client } from '../src/storage/s3-client.js';
import { ArweaveWallet } from '../src/wallet/wallet.js';
import { FakeS3Server } from './fake-s3-server.mjs';
import { TestCase } from './test-case.mjs';

class BucketBrowserTest extends TestCase {
  async run() {
    const builtPage = path.relative(BrowserHarness.ROOT, path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url))));
    const bucket = new FakeS3Server();
    const endpoint = await bucket.listen();
    const server = await BrowserHarness.serve(builtPage);
    const browser = await BrowserHarness.launch();
    try {
      // Another miner's chunks, for the shared key's address (what the page mines for by default).
      const { jwk } = JSON.parse(readFileSync(new URL('../data/public-key.json', import.meta.url), 'utf8'));
      const address = (await ArweaveWallet.fromJwk(jwk)).address;
      const client = new S3Client({ endpoint, bucket: 'weave', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
      const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
      const ends = [1n, 2n, 3n].map((index) => ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD + index * chunkSize);
      await new S3ChunkStore({ client, prefix: 'weave/' }).save(address, ends.map((end) => [end, new Uint8Array(Number(chunkSize)).fill(7)]));

      const page = await (await BrowserHarness.returningVisitor(browser)).newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/#settings`);
      await page.waitForFunction(() => document.getElementById('identityAddress')?.textContent.length === 43, null, { timeout: 30_000 });
      await page.fill('#bucketEndpointInput', endpoint);
      await page.fill('#bucketRegionInput', 'auto');
      await page.fill('#bucketNameInput', 'weave');
      await page.fill('#bucketKeyIdInput', 'id');
      await page.fill('#bucketSecretInput', 'secret');
      await page.click('#useBucketButton');
      await page.waitForFunction(() => /kept in weave/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('the page reaches the bucket and says what is saved there', /3 saved there, for 1 address/.test(await page.textContent('#bucketStatus')), await page.textContent('#bucketStatus'));
      await page.waitForFunction(() => /3 packed chunks/.test(document.getElementById('holdStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('it holds the chunks another miner saved there, for its address', /Holding 3 packed chunks saved in the bucket/.test(await page.textContent('#holdStatus')), await page.textContent('#holdStatus'));
      const tryBucket = async (endpointUrl, name) => {
        await page.fill('#bucketEndpointInput', endpointUrl);
        await page.fill('#bucketNameInput', name);
        await page.click('#useBucketButton');
        await page.waitForFunction(() => !/^Checking/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
        return page.textContent('#bucketStatus');
      };
      const unshared = new FakeS3Server({ cors: false });
      const unsharedEndpoint = await unshared.listen();
      const blocked = await tryBucket(unsharedEndpoint, 'weave');
      unshared.close();
      this.report('a bucket without CORS for the page is named as the reason, with where to fix it', /blocked the request/.test(blocked) && /CORS/.test(blocked) && /console/.test(blocked), blocked);
      const missing = await tryBucket(endpoint, 'no-such-bucket');
      this.report('a wrong bucket name is refused, not taken for an empty bucket', /refused/.test(missing) && /bucket name/.test(missing), missing);
      this.report('each failure is in Activity with its details', /did not answer: TypeError/.test(await page.textContent('#activityLog')) && /NoSuchBucket/.test(await page.textContent('#activityLog')));
      await tryBucket(endpoint, 'weave');
      const remembered = await page.evaluate(() => localStorage.getItem('weave-tab-miner.bucket'));
      this.report('the key is not remembered unless asked', !/secret/.test(remembered) && /weave/.test(remembered), remembered);
      await page.click('#useBrowserStorageButton');
      await page.waitForFunction(() => /browser storage/.test(document.getElementById('storageNote').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('switching back keeps chunks in the browser again', /kept in this browser/.test(await page.textContent('#bucketStatus')) && /browser storage/.test(await page.textContent('#storageNote')), await page.textContent('#storageNote'));
      this.report('no page errors', errors.length === 0, errors.join('; '));
    } finally {
      await browser.close();
      server.close();
      bucket.close();
    }
    this.finish();
  }
}

await new BucketBrowserTest().run();
