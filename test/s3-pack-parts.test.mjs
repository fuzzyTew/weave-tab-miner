// test/s3-pack-parts.test.mjs — S3ChunkStore with packParts: batches saved at once go into a
// few pack objects as the parts of multipart uploads (not one object a batch); their chunks
// get index bits only once their pack completes, so a reader never sees a chunk it cannot
// read; flush() completes the last pack; a part that fails drops its pack; and a writer
// aborts the unfinished uploads an earlier run of it left.
// Run: node test/s3-pack-parts.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { Bytes } from '../src/core/bytes.js';
import { S3ChunkStore } from '../src/storage/s3-chunk-store.js';
import { S3Client } from '../src/storage/s3-client.js';
import { FakeS3Server } from './fake-s3-server.mjs';
import { TestCase } from './test-case.mjs';

class S3PackPartsTest extends TestCase {
  async run() {
    const chunkBytes = ConsensusConstants.DATA_CHUNK_SIZE;
    // Parts of 8 chunks (2 MiB) stand in for 32 MiB batches; the fake bucket takes parts of 2 MiB up.
    const fake = new FakeS3Server({ partMinimum: 8 * chunkBytes });
    const client = new S3Client({ endpoint: await fake.listen(), bucket: 'weave', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
    const address = 'pack-address';
    const threshold = ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD;
    const chunkSize = BigInt(chunkBytes);
    // Seven batches of 8 chunks far apart (no whole runs), as a small fill saves them.
    const batches = Array.from({ length: 7 }, (_, batch) => Array.from({ length: 8 }, (_, index) => threshold + BigInt(batch * 100_000 + index * 1024 + 1) * chunkSize));
    const chunkFor = (end) => new Uint8Array(chunkBytes).fill(Number(end % 251n));
    const writerOptions = { client, prefix: 'fill/', packParts: 3, partMinimum: 8 * chunkBytes, writerId: 'slice-0' };

    // An earlier run of this writer stopped with an upload unfinished.
    await client.createMultipartUpload('fill/pack-address/packs/slice-0/old-pack');
    const logged = [];
    const store = new S3ChunkStore({ ...writerOptions, log: (line) => logged.push(line) });
    const saved = await Promise.all(batches.map((batch) => store.save(address, batch.map((end) => [end, chunkFor(end)]))));
    this.report('the earlier run\'s unfinished upload is aborted first', ![...fake.uploads.values()].some((upload) => upload.key.endsWith('old-pack')) && logged.some((line) => /aborted 1 unfinished/.test(line)), logged.join(' | '));

    const packsNow = () => [...fake.objects.keys()].filter((key) => /\/packs\/slice-0\/[^/]+$/.test(key));
    await new Promise((resolve) => setTimeout(resolve, 50)); // the first two packs (3 parts each) complete on their own
    const beforeFlush = new S3ChunkStore({ ...writerOptions, writerId: 'reader' });
    const lastBatchEnd = batches[6][0];
    this.report('closed packs complete on their own; the open one waits', saved.every(Boolean) && packsNow().length === 2 && (await beforeFlush.loadOne(address, lastBatchEnd)) === null, `${packsNow().length} pack(s)`);
    const lastPackIndexed = (await beforeFlush.savedIndex(address)).buckets.has(Number((lastBatchEnd - threshold) / chunkSize) - 1);
    this.report('a chunk in a pack still taking parts has no index bit yet', !lastPackIndexed);

    await store.flush();
    const reader = new S3ChunkStore({ ...writerOptions, writerId: 'another-reader' });
    const every = batches.flat();
    const readBack = await Promise.all(every.map((end) => reader.loadOne(address, end)));
    this.report('after flush: 56 chunks in 3 objects, not 7', packsNow().length === 3 && fake.uploads.size === 0);
    this.report('every chunk reads back, from a store that only reads the bucket', readBack.every((bytes, index) => bytes && Bytes.equal(bytes, chunkFor(every[index]))));
    this.report('and every chunk has its index bit', (await reader.offsets(address)).length === every.length, `${(await reader.offsets(address)).length}`);

    // A part that fails drops its pack (the upload aborted), and flush says so.
    const failing = new S3ChunkStore({ ...writerOptions, writerId: 'slice-1' });
    const realUploadPart = client.uploadPart.bind(client);
    let calls = 0;
    client.uploadPart = (...args) => (++calls === 2 ? Promise.reject(new Error('connection reset')) : realUploadPart(...args));
    const results = await Promise.allSettled(batches.slice(0, 3).map((batch) => failing.save(address, batch.map((end) => [end + 7n * chunkSize, chunkFor(end)]))));
    client.uploadPart = realUploadPart;
    const flushed = await failing.flush().then(() => 'flushed', (error) => error.message);
    this.report('a failed part fails its save, and its pack is dropped, not completed', results.filter((result) => result.status === 'rejected').length === 1 && fake.uploads.size === 0 && ![...fake.objects.keys()].some((key) => key.includes('/packs/slice-1/') && !key.endsWith('.json')), `${flushed}`);
    // A pack whose completion meets the provider's cap (B2: "storage cap exceeded") makes the next save throw it, so the fill stops.
    const capped = new S3ChunkStore({ ...writerOptions, writerId: 'slice-2', log: () => {} });
    const realComplete = client.completeMultipartUpload.bind(client);
    client.completeMultipartUpload = () => Promise.reject(Object.assign(new Error('403 storage cap exceeded'), { capExceeded: true }));
    await Promise.all(batches.slice(0, 3).map((batch) => capped.save(address, batch.map((end) => [end + 14n * chunkSize, chunkFor(end)]))));
    await new Promise((resolve) => setTimeout(resolve, 50)); // the full pack tries to complete
    const afterCap = await capped.save(address, batches[3].map((end) => [end + 14n * chunkSize, chunkFor(end)])).then(() => 'saved', (error) => error);
    client.completeMultipartUpload = realComplete;
    this.report('a pack refused by the storage cap makes the next save throw the cap', afterCap?.capExceeded === true, `${afterCap?.message ?? afterCap}`);
    fake.close();
    this.finish();
  }
}

await new S3PackPartsTest().run();
