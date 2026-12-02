// test/bucket-browser.test.mjs — the built page keeps its chunks in S3-compatible buckets (local
// ones: fake-s3-server.mjs, with CORS, as B2 or R2 with a CORS rule) beside this browser:
// chunks saved there by another miner (the Node miner's S3ChunkStore) are held by the page;
// two buckets and the browser are in use at once, each with its own amount; a key is
// remembered unless "remember" is unticked, and then lasts only the tab's session; and
// stopping a bucket's use, or the browser's, works.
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
      await page.goto(`http://127.0.0.1:${server.address().port}/#storage`);
      await page.click('#addBucketDetails summary');
      await page.waitForFunction(() => document.getElementById('identityAddress')?.textContent.length === 43, null, { timeout: 30_000 });
      await page.fill('#bucketEndpointInput', endpoint);
      await page.fill('#bucketRegionInput', 'auto');
      await page.fill('#bucketNameInput', 'weave');
      await page.fill('#bucketKeyIdInput', 'id');
      await page.fill('#bucketSecretInput', 'secret');
      await page.click('#addBucketButton');
      await page.waitForFunction(() => /^Added/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('the page reaches the bucket and says what is saved there', /3 chunks saved there, for 1 address/.test(await page.textContent('#bucketStatus')), await page.textContent('#bucketStatus'));
      await page.waitForFunction(() => /3 packed chunks/.test(document.getElementById('holdStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('it holds the chunks another miner saved there, for its address', /Holding 3 packed chunks saved in 2 places/.test(await page.textContent('#holdStatus')), await page.textContent('#holdStatus'));
      const tryBucket = async (endpointUrl, name) => {
        await page.fill('#bucketEndpointInput', endpointUrl);
        await page.fill('#bucketNameInput', name);
        await page.click('#addBucketButton');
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
      await page.uncheck('#bucketRememberInput'); // as on a public machine
      await page.fill('#bucketPrefixInput', 'other/');
      await page.fill('#bucketTargetInput', '2');
      await tryBucket(endpoint, 'weave');
      const places = () => page.$$eval('#storagePlaces > li', (items) => items.map((item) => item.textContent));
      const listed = await places();
      this.report('this browser and two buckets are in use at once, in order, each with its own amount',
        (await page.isChecked('#browserPlaceInput')) && listed.length === 2 && /weave\/weave at/.test(listed[0]) && /100(\.0)? GiB/.test(listed[0]) && /weave\/other at/.test(listed[1]) && /of 2(\.0)? GiB/.test(listed[1]), listed.join(' | '));
      const remembered = await page.evaluate(() => localStorage.getItem('weave-tab-miner.storage-places'));
      const rememberedBuckets = JSON.parse(remembered).buckets;
      this.report('a key is remembered on the device by default, and not when unticked', rememberedBuckets.find((settings) => settings.prefix === 'weave/')?.secret === 'secret' && rememberedBuckets.find((settings) => settings.prefix === 'other/')?.secret === '', remembered);
      await page.click('#storagePlaces > li:nth-child(2) button');
      await page.waitForFunction(() => /not connected/.test(document.getElementById('storagePlaces').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('stopping a bucket\'s use leaves its chunks, and lists it to connect again', /No longer using weave\/other/.test(await page.textContent('#bucketStatus')) && /not connected/.test((await places()).join()), (await places()).join(' | '));
      await page.uncheck('#browserPlaceInput');
      await page.waitForFunction(() => /No longer using this browser/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('the browser can be left out, the bucket then keeping everything', !(await page.isChecked('#browserPlaceInput')) && /weave\/weave at/.test((await places())[0]), await page.textContent('#bucketStatus'));
      await page.reload();
      await page.waitForFunction(() => /ready:/.test(document.getElementById('activityLog')?.textContent ?? '') && /held of/.test(document.getElementById('storagePlaces').textContent), null, { timeout: 30_000 }).catch(() => {});
      const afterReload = await places();
      this.report('a reload keeps this tab\'s buckets (their keys last the tab\'s session), and one stopped stays stopped',
        !(await page.isChecked('#browserPlaceInput')) && /weave\/weave at .*held of/.test(afterReload[0]) && /weave\/other at .*not connected/.test(afterReload[1]), afterReload.join(' | '));
      const newTab = await page.context().newPage();
      await newTab.goto(`http://127.0.0.1:${server.address().port}/#storage`);
      await newTab.waitForFunction(() => /ready:/.test(document.getElementById('activityLog')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {});
      await newTab.waitForFunction(() => /held of/.test(document.getElementById('storagePlaces').textContent), null, { timeout: 15_000 }).catch(() => {});
      const connectedInNewTab = await newTab.$$eval('#storagePlaces > li', (items) => items.map((item) => item.textContent));
      this.report('closing the tab loses nothing: a new tab connects the remembered bucket; one stopped stays stopped',
        /weave\/weave at .*held of/.test(connectedInNewTab[0]) && /weave\/other at .*not connected/.test(connectedInNewTab[1]) && connectedInNewTab.length === 2, connectedInNewTab.join(' | '));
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
