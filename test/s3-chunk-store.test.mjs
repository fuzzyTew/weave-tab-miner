// test/s3-chunk-store.test.mjs — S3Client signs as AWS's published "GET Object" example does
// (Signature Version 4), and S3ChunkStore keeps chunks in a bucket: here an S3 stand-in in
// memory that refuses unsigned requests. Saved chunks read back, also from a new store (a
// restart), and the HeldStorage restored from its index mines from it.
// Run: node test/s3-chunk-store.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { Bytes } from '../src/core/bytes.js';
import { BucketSet } from '../src/mining/bucket-set.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { S3ChunkStore } from '../src/storage/s3-chunk-store.js';
import { S3Client } from '../src/storage/s3-client.js';
import { FakeS3Server } from './fake-s3-server.mjs';
import { TestCase } from './test-case.mjs';

class S3ChunkStoreTest extends TestCase {
  async run() {
    const example = new S3Client({ endpoint: 'https://examplebucket.s3.amazonaws.com', bucket: 'examplebucket', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: () => new Date('2013-05-24T00:00:00Z') });
    const { authorization } = example.signedHeaders({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9' }, payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    this.report('signing matches AWS\'s published GET Object example', authorization.endsWith('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'));

    const fake = new FakeS3Server();
    const client = new S3Client({ endpoint: await fake.listen(), bucket: 'weave', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
    const address = 'test-address';
    const threshold = ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD;
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const ends = [threshold + chunkSize, threshold + 5n * chunkSize, threshold + 2_000_000n * chunkSize];
    const chunkFor = (end) => new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE).fill(Number(end % 251n));
    const store = new S3ChunkStore({ client, prefix: 'miner/' });
    const allSaved = await store.save(address, [...ends.map((end) => [end, chunkFor(end)]), [1000n, chunkFor(1000n)]]);
    this.report('chunks on the bucket grid are saved; one below the threshold is skipped', allSaved === false && [...fake.objects.keys()].filter((key) => key.includes('/chunks/')).length === 3);

    const restarted = new S3ChunkStore({ client, prefix: 'miner/' });
    const readBack = await Promise.all(ends.map((end) => restarted.loadOne(address, end)));
    this.report('a new store reads each chunk back whole', readBack.every((chunk, index) => chunk && Bytes.equal(chunk, chunkFor(ends[index]))));
    this.report('an unsaved chunk reads as null, without asking the bucket', (await restarted.loadOne(address, threshold + 9n * chunkSize)) === null);
    this.report('offsets lists the saved ends in order', (await restarted.offsets(address)).join() === ends.join());

    const storage = new HeldStorage({ loadChunk: (end) => restarted.loadOne(address, end) });
    storage.addSavedIndex(await restarted.savedIndex(address));
    this.report('a HeldStorage restored from the bucket\'s index holds the chunks', storage.chunkCount === 3);
    await this.runsAndWriters({ client, fake, chunkFor });
    fake.close();
    await this.overHttp({ ends, chunkFor });
    this.report('"weave", "weave/" and "/weave" name one folder, as the page and the Node miner write them', ['weave', 'weave/', '/weave', ' weave/ '].every((prefix) => S3ChunkStore.folder(prefix) === 'weave/') && S3ChunkStore.folder('') === '');
    this.finish();
  }

  /**
   * Runs: a save holding every chunk of a run writes it as one object, and reading a recall
   * range of consecutive chunks from it takes one ranged request; compact() turns single
   * chunks into runs; two writers filling one address at once lose none of each other's
   * index; and the earlier layout's index (index/page-<n>.bits) is still read.
   */
  async runsAndWriters({ client, fake, chunkFor }) {
    const address = 'runs-address';
    const runBuckets = 8;
    const run = Array.from({ length: runBuckets }, (_, index) => HeldStorage.bucketEnd(1024 + index)); // run 128
    const store = new S3ChunkStore({ client, prefix: 'runs/', runBuckets });
    await store.save(address, run.map((end) => [end, chunkFor(end)]));
    const objects = [...fake.objects.keys()].filter((key) => key.startsWith(`runs/${address}/`) && !key.includes('/index/'));
    this.report('a save holding a whole run writes it as one object', objects.length === 1 && objects[0].endsWith('/runs/128'), objects.join());
    const reader = new S3ChunkStore({ client, prefix: 'runs/', runBuckets });
    await reader.savedIndex(address);
    const readStart = fake.requests;
    const recallRange = await reader.loadSome(address, run.slice(2, 7));
    this.report('a recall range of consecutive chunks in a run is read in one ranged request', recallRange.length === 5 && fake.requests - readStart === 1 && recallRange.every(([end, chunk]) => Bytes.equal(chunk, chunkFor(end))), `${fake.requests - readStart} requests, ${recallRange.length} chunks`);
    this.report('one chunk of a run reads back alone, by range', Bytes.equal(await reader.loadOne(address, run[3]), chunkFor(run[3])));

    // Single chunks of a run, saved apart (as a browser filling one position across sectors does), compact into a run.
    const loose = Array.from({ length: runBuckets }, (_, index) => HeldStorage.bucketEnd(2048 + index));
    for (const end of loose) await store.save(address, [[end, chunkFor(end)]]);
    const runsWritten = await store.compact(address);
    const singlesLeft = [...fake.objects.keys()].filter((key) => key.startsWith(`runs/${address}/chunks/`)).length;
    this.report('compact turns a run of single chunks into one object, deleting the singles', runsWritten === 1 && singlesLeft === 0 && Bytes.equal(await new S3ChunkStore({ client, prefix: 'runs/', runBuckets }).loadOne(address, loose[5]), chunkFor(loose[5])));

    // A batch of chunks not forming runs (a small fill's) goes up as one pack, read back by range, also after a restart.
    const scattered = Array.from({ length: 12 }, (_, index) => HeldStorage.bucketEnd(4096 + index * runBuckets)); // each in its own run
    const packer = new S3ChunkStore({ client, prefix: 'packs/', runBuckets, writerId: 'filler' });
    const putsBefore = [...fake.objects.keys()].length;
    await packer.save(address, scattered.map((end) => [end, chunkFor(end)]));
    const packKeys = [...fake.objects.keys()].filter((key) => key.startsWith(`packs/${address}/packs/`));
    this.report('a batch that forms no run is saved as one pack and its directory, not one object a chunk', packKeys.length === 2 && ![...fake.objects.keys()].some((key) => key.startsWith(`packs/${address}/chunks/`)), `${[...fake.objects.keys()].length - putsBefore} objects: ${packKeys.join(' ')}`);
    const packReader = new S3ChunkStore({ client, prefix: 'packs/', runBuckets });
    const fromPack = await packReader.loadSome(address, scattered);
    this.report('each packed chunk reads back whole, from a new store', fromPack.length === 12 && fromPack.every(([end, chunk]) => Bytes.equal(chunk, chunkFor(end))));

    // Packs filling one run compact into it, and the spent packs go.
    const runFromPacks = Array.from({ length: runBuckets }, (_, index) => HeldStorage.bucketEnd(8192 + index));
    const halves = [runFromPacks.filter((_, index) => index % 2 === 0), runFromPacks.filter((_, index) => index % 2 === 1)];
    const twoPacker = new S3ChunkStore({ client, prefix: 'packed-run/', runBuckets, packMinimum: 2 });
    for (const half of halves) await twoPacker.save(address, half.map((end) => [end, chunkFor(end)]));
    const packsBefore = [...fake.objects.keys()].filter((key) => /packed-run\/.*\/packs\/main\//.test(key)).length;
    const compacted = await twoPacker.compact(address);
    const packsAfter = [...fake.objects.keys()].filter((key) => /packed-run\/.*\/packs\/main\//.test(key)).length;
    const compactedReader = new S3ChunkStore({ client, prefix: 'packed-run/', runBuckets });
    this.report('packs that fill a run compact into it, and the spent packs are deleted', packsBefore === 2 && compacted === 1 && packsAfter === 0
      && (await compactedReader.loadSome(address, runFromPacks)).every(([end, chunk]) => Bytes.equal(chunk, chunkFor(end))), `${packsBefore} packs, then ${packsAfter}`);

    // Saves at once each add a pack; directory PUTs finishing out of order must not leave an older directory on top.
    const stored = new Map();
    let putCount = 0;
    const slowFirst = {
      put: async (key, bytes) => {
        const delay = key.endsWith('.json') ? (putCount++ === 0 ? 30 : 1) : 0; // the first directory write is the slowest
        await new Promise((resolve) => setTimeout(resolve, delay));
        stored.set(key, bytes);
      },
      get: async (key) => stored.get(key) ?? null,
      list: async ({ prefix }) => ({ keys: [...stored.keys()].filter((key) => key.startsWith(prefix)), prefixes: [] }),
      delete: async (key) => stored.delete(key),
    };
    const racing = new S3ChunkStore({ client: slowFirst, prefix: 'race/', runBuckets, packMinimum: 2 });
    const batchesAtOnce = Array.from({ length: 6 }, (_, batch) => Array.from({ length: 3 }, (_, index) => HeldStorage.bucketEnd(16384 + (batch * 3 + index) * runBuckets)));
    await Promise.all(batchesAtOnce.map((ends) => racing.writeChunks(address, ends.map((end) => [end, chunkFor(end)]))));
    const finalDirectory = JSON.parse(new TextDecoder().decode(stored.get(`race/${address}/packs/main.json`)));
    this.report('packs saved at once all end up in the directory, whatever order its writes land in', Object.keys(finalDirectory.packs).length === 6, `${Object.keys(finalDirectory.packs).length} of 6`);

    // Two writers at once, each its own index: a reader sees both writers' chunks.
    const hostA = new S3ChunkStore({ client, prefix: 'shared/', runBuckets, writerId: 'host-a' });
    const hostB = new S3ChunkStore({ client, prefix: 'shared/', runBuckets, writerId: 'host-b' });
    const fromA = [10, 11, 12].map((bucket) => HeldStorage.bucketEnd(bucket));
    const fromB = [13, 14, 15].map((bucket) => HeldStorage.bucketEnd(bucket)); // the same index page as A's
    await Promise.all([hostA.save(address, fromA.map((end) => [end, chunkFor(end)])), hostB.save(address, fromB.map((end) => [end, chunkFor(end)]))]);
    const joined = await new S3ChunkStore({ client, prefix: 'shared/', runBuckets }).offsets(address);
    this.report('two writers saving to one address at once lose none of each other\'s index', joined.length === 6, `${joined.length} of 6`);

    // The earlier layout's index, written as it was (no writer folder), is still read.
    const earlier = HeldStorage.bucketEnd(77);
    const legacy = new BucketSet();
    legacy.add(77);
    await client.put(`legacy/${address}/chunks/77`, chunkFor(earlier));
    await client.put(`legacy/${address}/index/page-0.bits`, legacy.pages.get(0));
    await client.put(`legacy/${address}/index/pages.json`, new TextEncoder().encode('[0]'));
    this.report('the earlier layout\'s index and chunks are still read', Bytes.equal(await new S3ChunkStore({ client, prefix: 'legacy/' }).loadOne(address, earlier), chunkFor(earlier)));
  }

  /**
   * The rest of the page's store interface (loadSome, addresses, deleteAddress), over real
   * HTTP to a local bucket, as the page and the Node miner reach B2 or R2: listing in
   * pages, and deleting chunks before the index.
   */
  async overHttp({ ends, chunkFor }) {
    const server = new FakeS3Server();
    const endpoint = await server.listen();
    try {
      const client = new S3Client({ endpoint, bucket: 'weave', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
      const store = new S3ChunkStore({ client, prefix: 'miner/' });
      const [first, second] = ['A'.repeat(43), 'B'.repeat(43)];
      await store.save(first, ends.map((end) => [end, chunkFor(end)]));
      await store.save(second, [[ends[0], chunkFor(ends[0])]]);
      const listed = await new S3ChunkStore({ client, prefix: 'miner/' }).addresses();
      this.report('addresses lists each address with its chunk count, over HTTP', JSON.stringify(listed) === JSON.stringify([{ address: first, chunkCount: 3 }, { address: second, chunkCount: 1 }]), JSON.stringify(listed));
      const some = await store.loadSome(first, [ends[2], ends[0], 12345n]);
      this.report('loadSome reads several in parallel, in order, skipping unsaved ones', some.length === 2 && some[0][0] === ends[0] && Bytes.equal(some[1][1], chunkFor(ends[2])));
      const paged = await client.list({ prefix: 'miner/' });
      const manyKeys = new S3Client({ endpoint, bucket: 'weave', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
      const firstPage = await manyKeys.listPage({ prefix: 'miner/', token: null });
      this.report('a listing reads every page', paged.keys.length === firstPage.keys.length && paged.keys.length >= 4);
      await store.deleteAddress(first);
      const left = [...server.objects.keys()];
      this.report('deleteAddress removes the address\'s chunks and index, and nothing else', left.every((key) => key.startsWith(`miner/${second}/`)) && left.length > 0 && (await store.addresses()).length === 1, left.join(', '));
    } finally {
      server.close();
    }
  }
}

await new S3ChunkStoreTest().run();
