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
      await page.waitForFunction(() => /^Connected/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('the page reaches the bucket and says what is saved there', /768(\.0)? KiB saved there/.test(await page.textContent('#bucketStatus')), await page.textContent('#bucketStatus'));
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
      const places = () => page.$$eval('#storagePlaces > li', (items) => items.map((item) => item.textContent.trim()));
      const listed = await places();
      this.report('this browser and two buckets are in use at once, in order, each with its own amount',
        (await page.isChecked('#browserPlaceInput')) && listed.length === 3 && /^1\. This browser/.test(listed[0]) && /^2\. weave\/weave at.*of 100(\.0)? GiB/.test(listed[1]) && /^3\. weave\/other at.*of 2(\.0)? GiB/.test(listed[2]), listed.join(' | '));
      this.report('a bucket\'s row shows its rates, and how many chunks a second mining could read from it', /downloads [\d.]+ (B|KiB|MiB)\/s while busy/.test(listed[1]) && /could read about [\d.]+ chunks a second/.test(listed[1]), listed[1].slice(listed[1].indexOf('In the last')));
      const parts = await page.$$eval('#storagePlaces > li', (items) => items.map((item) => ['input[type=checkbox]', 'meter', 'input[type=range]', 'input[type=number]'].every((part) => item.querySelector(part))));
      this.report('every place\'s row has the same parts: in use, meter, slider, typed amount', parts.every(Boolean), parts.join());
      const remembered = await page.evaluate(() => localStorage.getItem('weave-tab-miner.storage-places'));
      const rememberedBuckets = JSON.parse(remembered).buckets;
      this.report('a key is remembered on the device by default, and not when unticked', rememberedBuckets.find((settings) => settings.prefix === 'weave/')?.secret === 'secret' && rememberedBuckets.find((settings) => settings.prefix === 'other/')?.secret === '', remembered);
      await page.uncheck('#storagePlaces > li:nth-child(3) input[type=checkbox]');
      await page.waitForFunction(() => /Not in use/.test(document.getElementById('storagePlaces').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('unticking a bucket stops its use and leaves its chunks; its row stays, to tick again', /No longer using weave\/other/.test(await page.textContent('#bucketStatus')) && /weave\/other at.*Not in use/.test((await places())[2]), (await places()).join(' | '));
      await page.uncheck('#browserPlaceInput');
      await page.waitForFunction(() => /No longer using this browser/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('the browser can be left out, the bucket then keeping everything', !(await page.isChecked('#browserPlaceInput')) && /^1\. weave\/weave at/.test((await places())[1]), await page.textContent('#bucketStatus'));
      await page.click('#storagePlaces > li:nth-child(2) input[type=checkbox]'); // a click, not uncheck(): the page puts the tick back
      await page.waitForFunction(() => /somewhere to go/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('the last place in use cannot be left out: it says so, and its box stays ticked', /somewhere to go/.test(await page.textContent('#bucketStatus')) && (await page.isChecked('#storagePlaces > li:nth-child(2) input[type=checkbox]')), await page.textContent('#bucketStatus'));
      await page.reload();
      await page.waitForFunction(() => /ready:/.test(document.getElementById('activityLog')?.textContent ?? '') && /weave\/weave at .*held of/.test(document.getElementById('storagePlaces')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {});
      const afterReload = await places();
      this.report('a reload keeps this tab\'s buckets (their keys last the tab\'s session), and one stopped stays stopped',
        !(await page.isChecked('#browserPlaceInput')) && /weave\/weave at .*held of/.test(afterReload[1]) && /weave\/other at .*Not in use/.test(afterReload[2]), afterReload.join(' | '));
      // The bucket refuses reads (a used-up daily cap): ticking the stopped one again fails, says why, and its box shows it unused.
      bucket.refusingReads = true;
      await page.click('#storagePlaces > li:nth-child(3) input[type=checkbox]');
      await page.waitForFunction(() => /daily cap is used up|Not changed/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 30_000 }).catch(() => {});
      await page.waitForFunction(() => !document.querySelector('#storagePlaces > li:nth-child(3) input[type=checkbox]').disabled, null, { timeout: 5000 }).catch(() => {});
      this.report('ticking a bucket that refuses says why in plain words, and its box shows it unused', /daily cap is used up/.test(await page.textContent('#bucketStatus')) && !(await page.isChecked('#storagePlaces > li:nth-child(3) input[type=checkbox]')), await page.textContent('#bucketStatus'));
      bucket.refusingReads = false;
      const newTab = await page.context().newPage();
      await newTab.goto(`http://127.0.0.1:${server.address().port}/#storage`);
      await newTab.waitForFunction(() => /ready:/.test(document.getElementById('activityLog')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {});
      await newTab.waitForFunction(() => /weave\/weave at .*held of/.test(document.getElementById('storagePlaces').textContent), null, { timeout: 15_000 }).catch(() => {});
      const connectedInNewTab = await newTab.$$eval('#storagePlaces > li', (items) => items.map((item) => item.textContent));
      this.report('closing the tab loses nothing: a new tab connects the remembered bucket; one stopped stays stopped',
        /weave\/weave at .*held of/.test(connectedInNewTab[1]) && /weave\/other at .*Not connected/.test(connectedInNewTab[2]) && connectedInNewTab.length === 3, connectedInNewTab.join(' | '));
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
