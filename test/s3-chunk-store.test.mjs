// test/s3-chunk-store.test.mjs — S3Client signs as AWS's published "GET Object" example does
// (Signature Version 4), and S3ChunkStore keeps chunks in a bucket: here an S3 stand-in in
// memory that refuses unsigned requests. Saved chunks read back, also from a new store (a
// restart), and the HeldStorage restored from its index mines from it.
// Run: node test/s3-chunk-store.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { Bytes } from '../src/core/bytes.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { S3ChunkStore } from '../src/storage/s3-chunk-store.js';
import { S3Client } from '../src/storage/s3-client.js';
import { FakeS3Server } from './fake-s3-server.mjs';
import { TestCase } from './test-case.mjs';

class FakeS3 {
  /** Objects in memory behind fetch, as path-style S3 answers: 404 when missing, 403 when unsigned. */
  constructor() {
    this.objects = new Map(); // path -> bytes
    this.requests = 0;
  }

  fetch = async (url, { method, headers, body }) => {
    this.requests++;
    if (!/^AWS4-HMAC-SHA256 Credential=\S+\/\d{8}\/[\w-]+\/s3\/aws4_request,SignedHeaders=\S+,Signature=[0-9a-f]{64}$/.test(headers.authorization ?? '')) return new Response('unsigned', { status: 403 });
    const path = decodeURIComponent(new URL(url).pathname);
    if (method === 'PUT') {
      this.objects.set(path, new Uint8Array(body));
      return new Response('', { status: 200 });
    }
    const object = this.objects.get(path);
    return object ? new Response(object, { status: 200 }) : new Response('', { status: 404 });
  };
}

class S3ChunkStoreTest extends TestCase {
  async run() {
    const example = new S3Client({ endpoint: 'https://examplebucket.s3.amazonaws.com', bucket: 'examplebucket', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: () => new Date('2013-05-24T00:00:00Z') });
    const { authorization } = example.signedHeaders({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9' }, payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    this.report('signing matches AWS\'s published GET Object example', authorization.endsWith('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'));

    const fake = new FakeS3();
    const client = new S3Client({ endpoint: 'https://s3.us-west-004.backblazeb2.com', bucket: 'weave', region: 'us-west-004', accessKeyId: 'id', secretAccessKey: 'secret', fetchImpl: fake.fetch });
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
    await this.overHttp({ ends, chunkFor });
    this.report('"weave", "weave/" and "/weave" name one folder, as the page and the Node miner write them', ['weave', 'weave/', '/weave', ' weave/ '].every((prefix) => S3ChunkStore.folder(prefix) === 'weave/') && S3ChunkStore.folder('') === '');
    this.finish();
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
