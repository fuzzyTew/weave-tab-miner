// test/node-storage-places.test.mjs — the Node miner's --store values as storage places: a folder
// and a bucket, each with its own target and read budget, the defaults per kind (and
// --read-budget's), a bucket's endpoint from the store or the environment, and its key only
// from the environment; then two folder places used as one, filling in order.
// Run: node test/node-storage-places.test.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeStoragePlaces } from '../apps/node/storage-places.mjs';
import { ConsensusConstants } from '../src/core/constants.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { ChunkStoreSet } from '../src/storage/chunk-store-set.js';
import { TestCase } from './test-case.mjs';

class NodeStoragePlacesTest extends TestCase {
  static ENVIRONMENT = { AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret', WEAVE_S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com', WEAVE_S3_REGION: 'us-west-004' };

  static refusal(action) {
    try {
      action();
      return '';
    } catch (error) {
      return error.message;
    }
  }

  async run() {
    const directory = mkdtempSync(join(tmpdir(), 'weave-places-'));
    try {
      const log = () => {};
      const environment = NodeStoragePlacesTest.ENVIRONMENT;
      const folder = NodeStoragePlaces.placeFor(`${join(directory, 'a')}?target=500GB`, { log, environment });
      this.report('a folder place, with its target, reading freely by default', folder.kind === 'folder' && folder.targetBytes === 500e9 && folder.readBudget === 'unlimited');
      const bucket = NodeStoragePlaces.placeFor('s3://my-bucket/weave?target=4TiB', { log, environment });
      this.report('a bucket place, within free downloads by default, its key from the environment', bucket.kind === 's3' && bucket.targetBytes === 4 * 2 ** 40 && bucket.readBudget === 'free' && bucket.store.client.region === 'us-west-004' && bucket.store.prefix === 'weave/');
      const named = NodeStoragePlaces.placeFor('s3://other/w?endpoint=https://acct.r2.cloudflarestorage.com&region=auto&read=unlimited', { log, environment: { AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret' } });
      this.report('a bucket may name its own endpoint, region and budget', named.store.client.region === 'auto' && /r2\.cloudflarestorage/.test(named.store.client.endpoint) && named.readBudget === 'unlimited');
      this.report('--read-budget is the default for places that set none', NodeStoragePlaces.placeFor('s3://b', { log, environment, readBudget: '4' }).readBudget === '4');
      const noKey = NodeStoragePlacesTest.refusal(() => NodeStoragePlaces.placeFor('s3://b?endpoint=https://e&region=r', { log, environment: {} }));
      this.report('a bucket\'s key is only ever from the environment, and its absence is named', /AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY/.test(noKey), noKey);
      this.report('a bucket may name this host as one of several writers', NodeStoragePlaces.placeFor('s3://b/w?writer=host-3', { log, environment }).store.writerId === 'host-3');
      this.report('a folder refuses bucket options', /folder takes no &endpoint=/.test(NodeStoragePlacesTest.refusal(() => NodeStoragePlaces.placeFor('/x?region=r', { log, environment }))));

      const chunk = ConsensusConstants.DATA_CHUNK_SIZE;
      const first = NodeStoragePlaces.placeFor(`${join(directory, 'first')}?target=${chunk}B`, { log, environment });
      const second = NodeStoragePlaces.placeFor(join(directory, 'second'), { log, environment });
      const set = new ChunkStoreSet({ places: [first, second] });
      await set.countHeld();
      const address = 'A'.repeat(43);
      const ends = [5, 6, 7].map((bucketNumber) => HeldStorage.bucketEnd(bucketNumber));
      await set.save(address, ends.map((end) => [end, new Uint8Array(chunk).fill(Number(end % 251n))]));
      const reopened = new ChunkStoreSet({ places: [NodeStoragePlaces.placeFor(`${join(directory, 'first')}?target=${chunk}B`, { log, environment }), NodeStoragePlaces.placeFor(join(directory, 'second'), { log, environment })] });
      await reopened.countHeld();
      this.report('two folders used as one fill in order, and read back after a restart',
        reopened.places[0].heldBytes === chunk && reopened.places[1].heldBytes === 2 * chunk && (await reopened.loadOne(address, ends[2]))?.[0] === Number(ends[2] % 251n));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    this.finish();
  }
}

await new NodeStoragePlacesTest().run();
