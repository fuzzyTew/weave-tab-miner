// test/account-browser.test.mjs — the built page's account: kept in the browser with nothing
// asked; a generated passphrase is strong; backed up sealed through Turbo (a stand-in here,
// answering as Turbo and a gateway do) and restored from the passphrase alone in another
// browser, which then speaks as the same member and keeps its chunks in the same bucket (key
// included, sealed); and a plain account file restores too.
// Run: node test/account-browser.test.mjs [path to the built page]   (PLAYWRIGHT_* as in scripts/browser-harness.mjs)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { BrowserHarness } from '../scripts/browser-harness.mjs';
import { DataItem } from '../src/wallet/bundle.js';
import { FakeS3Server } from './fake-s3-server.mjs';
import { TestCase } from './test-case.mjs';

class AccountBrowserTest extends TestCase {
  /** Answers as Turbo (upload) and a gateway (GraphQL by tag, data by id), from items kept in memory. */
  static async standInArweave(context, items) {
    await context.route('https://upload.ardrive.io/v1/tx', async (route) => {
      const bytes = new Uint8Array(route.request().postDataBuffer());
      const parsed = await DataItem.parseAndVerify(bytes);
      const tags = AccountBrowserTest.tagsOf(bytes);
      items.push({ id: parsed.id, data: parsed.data, tags, valid: parsed.valid });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: parsed.id, winc: '0' }) });
    });
    await context.route(/\/graphql$/, async (route) => {
      const { variables } = JSON.parse(route.request().postData());
      const [{ name, values }] = variables.tags;
      const edges = items.filter((item) => item.tags.some(([tagName, value]) => tagName === name && values.includes(value))).reverse().map((item) => ({ node: { id: item.id } }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { transactions: { edges } } }) });
    });
    await context.route(/^https:\/\/[^/]+\/[A-Za-z0-9_-]{43}$/, async (route) => {
      const id = new URL(route.request().url()).pathname.slice(1);
      const item = items.find((candidate) => candidate.id === id);
      await (item ? route.fulfill({ status: 200, body: Buffer.from(item.data) }) : route.fulfill({ status: 404, body: '' }));
    });
  }

  /** An ANS-104 item's tags as [name, value] text pairs (Avro: zigzag counts and lengths). */
  static tagsOf(bytes) {
    let offset = 2 + 512 + 512;
    for (let field = 0; field < 2; field++) offset += bytes[offset] === 1 ? 33 : 1;
    offset += 16;
    const readLong = () => {
      let value = 0; let shift = 0; let byte;
      do { byte = bytes[offset++]; value |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
      return (value >>> 1) ^ -(value & 1);
    };
    const text = () => { const length = readLong(); const value = new TextDecoder().decode(bytes.subarray(offset, offset + length)); offset += length; return value; };
    const tags = [];
    for (let count = readLong(); count !== 0; count = readLong()) for (let index = 0; index < Math.abs(count); index++) tags.push([text(), text()]);
    return tags;
  }

  async run() {
    const builtPage = path.relative(BrowserHarness.ROOT, path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/weave-tab-miner.html', import.meta.url))));
    const server = await BrowserHarness.serve(builtPage);
    const pageUrl = `http://127.0.0.1:${server.address().port}/#account`;
    const browser = await BrowserHarness.launch();
    const items = [];
    const bucket = new FakeS3Server();
    const endpoint = await bucket.listen();
    try {
      const first = await BrowserHarness.returningVisitor(browser);
      await AccountBrowserTest.standInArweave(first, items);
      const page = await first.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.stack));
      await page.goto(pageUrl);
      await page.waitForFunction(() => /ready:/.test(document.getElementById('activityLog').textContent), null, { timeout: 30_000 });
      const memberKey = () => page.evaluate(() => new Promise((resolve) => {
        const request = indexedDB.open('weave-tab-miner-cloud');
        request.onsuccess = () => { const get = request.result.transaction('records').objectStore('records').get('weave-tab-miner.member-key'); get.onsuccess = () => resolve(get.result ?? null); get.onerror = () => resolve(null); };
        request.onerror = () => resolve(null);
      }));
      // A bucket, so the backup carries where chunks are kept, with its key.
      await page.click('[data-nav="storage"]');
      await page.click('#addBucketDetails summary');
      for (const [field, value] of [['#bucketEndpointInput', endpoint], ['#bucketRegionInput', 'auto'], ['#bucketNameInput', 'weave'], ['#bucketKeyIdInput', 'id'], ['#bucketSecretInput', 'secret']]) await page.fill(field, value);
      await page.click('#addBucketButton');
      await page.waitForFunction(() => /^Connected/.test(document.getElementById('bucketStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      await page.click('[data-nav="account"]');
      await page.click('#makePassphraseButton');
      const passphrase = await page.inputValue('#accountPassphraseInput');
      this.report('a generated passphrase is shown, with its strength', /^(\w{6} ){5}\w{6}$/.test(passphrase) && /bits\. Long enough/.test(await page.textContent('#accountPassphraseStrength')), passphrase);
      await page.click('#backUpAccountButton');
      await page.waitForFunction(() => /^(Backed up|Not backed up)/.test(document.getElementById('accountStatus').textContent), null, { timeout: 30_000 }).catch(() => {});
      this.report('backing up sends one sealed item, tagged with the passphrase\'s ID', /^Backed up/.test(await page.textContent('#accountStatus')) && items.length === 1 && items[0].valid && items[0].tags.some(([name]) => name === 'Weave-Account'), await page.textContent('#accountStatus'));
      const tagged = items[0]?.tags.find(([name]) => name === 'Weave-Account')?.[1] ?? '';
      const check = await page.textContent('#accountCheck');
      this.report('the page shows the passphrase check: the start of the ID the backup is tagged with', tagged.length > 6 && check.includes(`check: ${tagged.slice(0, 6)}`), check);
      const original = await memberKey();
      this.report('the item does not show the member key', original && !Buffer.from(items[0].data).toString('latin1').includes(original));

      const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => { document.getElementById('accountPassphraseInput').value = ''; document.getElementById('saveAccountFileButton').click(); })]);
      const plainFile = await download.path();

      // Another browser: the passphrase alone brings the account back.
      const second = await BrowserHarness.returningVisitor(browser);
      await AccountBrowserTest.standInArweave(second, items);
      const other = await second.newPage();
      other.on('pageerror', (error) => errors.push(error.stack));
      await other.goto(pageUrl);
      await other.waitForFunction(() => /ready:/.test(document.getElementById('activityLog').textContent), null, { timeout: 30_000 });
      await other.fill('#accountPassphraseInput', passphrase);
      await other.click('#restoreAccountButton');
      await other.waitForFunction(() => /ready:/.test(document.getElementById('activityLog')?.textContent ?? '') && performance.getEntriesByType('navigation')[0]?.type === 'reload', null, { timeout: 30_000 }).catch(() => {});
      const restored = await other.evaluate(() => new Promise((resolve) => {
        const request = indexedDB.open('weave-tab-miner-cloud');
        request.onsuccess = () => { const get = request.result.transaction('records').objectStore('records').get('weave-tab-miner.member-key'); get.onsuccess = () => resolve(get.result ?? null); };
      }));
      this.report('in another browser, the passphrase alone restores the same member', restored === original, `${restored?.slice(0, 8)} vs ${original?.slice(0, 8)}`);
      await other.waitForFunction(() => /weave\/weave at .*held of/.test(document.getElementById('storagePlaces')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {});
      this.report('and keeps its chunks in the same bucket, connected with the key the backup carried', /weave\/weave at .*held of/.test(await other.textContent('#storagePlaces')), (await other.textContent('#storagePlaces')).slice(0, 120));

      const third = await (await BrowserHarness.returningVisitor(browser)).newPage();
      await third.goto(pageUrl);
      await third.waitForFunction(() => /ready:/.test(document.getElementById('activityLog').textContent), null, { timeout: 30_000 });
      const contents = JSON.parse(readFileSync(plainFile, 'utf8'));
      this.report('an account file saved without a passphrase is plain, and said to be private', contents.account?.memberKey === original);
      await third.setInputFiles('#restoreAccountFileInput', plainFile);
      await third.waitForFunction(() => /Restored/.test(document.getElementById('accountStatus').textContent), null, { timeout: 15_000 }).catch(() => {});
      this.report('and it restores in a third browser', /Restored/.test(await third.textContent('#accountStatus')), await third.textContent('#accountStatus'));
      this.report('no page errors', errors.length === 0, errors.join('; '));
    } finally {
      await browser.close();
      server.close();
      bucket.close();
    }
    this.finish();
  }
}

await new AccountBrowserTest().run();
