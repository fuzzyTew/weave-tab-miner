// test/weave-holes.test.mjs — WeaveHoles over a stand-in bucket: two machines' holes are saved
// in their own files and a later fill joins them, and ChunkFiller.notHeld skips known holes as
// it skips held chunks; positions no node asked had are skipped for a while, then asked again.
// Run: node test/weave-holes.test.mjs
import { ChunkFetcher } from '../src/network/chunk-fetcher.js';
import { WeaveHoles } from '../src/storage/weave-holes.js';
import { ChunkFiller } from '../src/network/chunk-filler.js';
import { TestCase } from './test-case.mjs';

class WeaveHolesTest extends TestCase {
  /** A bucket in memory with list, get and put. */
  static bucket() {
    const objects = new Map();
    return {
      objects,
      list: async ({ prefix }) => ({ keys: [...objects.keys()].filter((key) => key.startsWith(prefix)) }),
      get: async (key) => objects.get(key) ?? null,
      put: async (key, bytes) => { objects.set(key, bytes); },
      delete: async (key) => { objects.delete(key); },
    };
  }

  async run() {
    const bucket = WeaveHolesTest.bucket();
    const holesOf = (writer, partition = 3) => new WeaveHoles({ bucket, prefix: 'weave/', partition, writer });
    const first = holesOf('j1-0');
    const second = holesOf('j1-1');
    first.add(100n);
    first.add('200');
    second.add(300);
    await Promise.all([first.save(), second.save()]);
    this.report('each machine saves its own file, in the version 2 folder', bucket.objects.size === 2 && [...bucket.objects.keys()].every((key) => key.startsWith('weave/fill-holes/v2/partition-3/')), [...bucket.objects.keys()].join());
    // A list from before version 2 may name real chunks: loading deletes it rather than skipping what it names.
    bucket.objects.set('weave/fill-holes/partition-3/old-0.json', new TextEncoder().encode(JSON.stringify(['999'])));

    const later = holesOf('j2-0');
    this.report('a later fill joins every machine\'s holes', (await later.load()) === 3 && later.has(100) && later.has(300n) && !later.has(999));
    this.report('and deletes the old lists', !bucket.objects.has('weave/fill-holes/partition-3/old-0.json') && later.prunedOldLists === 1);
    this.report('another partition\'s holes are its own', (await holesOf('j2-0', 4).load()) === 0);
    await later.save();
    this.report('a fill that found none writes nothing', bucket.objects.size === 2);

    const held = { keyForByte: (weaveByte) => (weaveByte === 400 ? 'run-0' : null) };
    const left = [...ChunkFiller.notHeld([100, 250, 300, 400, 500], held, later)];
    this.report('the filler skips held chunks and known holes', left.join() === '250,500', left.join());
    // Unavailable (only nodes asked, all said 404): skipped for retryAfterMs, then asked again.
    let clock = 1_000_000;
    const unavailableBucket = WeaveHolesTest.bucket();
    const finder = new WeaveHoles({ bucket: unavailableBucket, prefix: 'weave/', partition: 5, writer: 'w1', retryAfterMs: 1000, now: () => clock });
    const nodesLacked = new Error('no gateway succeeded for GET /chunk/9:\nGET http://1.2.3.4:1984/chunk/9: Error: HTTP 404 Not Found: \nGET http://5.6.7.8:1984/chunk/9: Error: HTTP 404 Not Found: ');
    const timedOut = new Error('no gateway succeeded for GET /chunk/9:\nGET http://1.2.3.4:1984/chunk/9: TimeoutError: timed out');
    this.report('a chunk every node asked lacked is told apart from one that timed out', ChunkFetcher.isLackedByAllAsked(nodesLacked) && !ChunkFetcher.isLackedByAllAsked(timedOut));
    // As Dec 14: two said they lack it, one gateway was busy, one timed out; it is lacked. One "lacked" alone among silence is not enough, nor any other answer.
    const mostlyLacked = new Error('no gateway succeeded for GET /chunk/9:\nGET http://1.2.3.4:1984/chunk/9: Error: HTTP 404 Not Found: \nGET https://arweave.net/chunk/9: Error: HTTP 400 Bad Request: \nGET https://busy.test/chunk/9: Error: HTTP 503 Service Unavailable: \nGET https://slow.test/chunk/9: TimeoutError: The operation was aborted due to timeout');
    const oneLacked = new Error('no gateway succeeded for GET /chunk/9:\nGET http://1.2.3.4:1984/chunk/9: Error: HTTP 404 Not Found: \nGET https://busy.test/chunk/9: Error: HTTP 503 Service Unavailable: ');
    const badProof = new Error('no gateway succeeded for GET /chunk/9:\nGET http://1.2.3.4:1984/chunk/9: Error: HTTP 404 Not Found: \nGET http://5.6.7.8:1984/chunk/9: Error: proof does not check against the block index');
    this.report('lacked by two, the rest only busy or silent, counts as lacked', ChunkFetcher.isLackedByAllAsked(mostlyLacked));
    this.report('but not one lacking amid silence, nor beside a source that answered otherwise', !ChunkFetcher.isLackedByAllAsked(oneLacked) && !ChunkFetcher.isLackedByAllAsked(badProof));
    finder.markUnavailable(900n);
    await finder.save();
    const laterFill = new WeaveHoles({ bucket: unavailableBucket, prefix: 'weave/', partition: 5, writer: 'w2', retryAfterMs: 1000, now: () => clock });
    await laterFill.load();
    const skippedSoon = laterFill.has(900n) && laterFill.unavailableCount === 1;
    clock += 2000;
    this.report('a position no node had is skipped by later fills for a while, then asked again', skippedSoon && !laterFill.has(900n) && laterFill.unavailableCount === 0);
    this.finish();
  }
}

await new WeaveHolesTest().run();
