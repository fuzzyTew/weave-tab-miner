// test/fetch-pacer.test.mjs — FetchPacer on a stand-in clock: it climbs while the rate rises,
// backs off when it falls or requests fail, stays within its bounds, and holds a download
// under a bandwidth cap; ChunkFetcher follows it. Run: node test/fetch-pacer.test.mjs
import { FetchPacer } from '../src/network/fetch-pacer.js';
import { ChunkFetcher } from '../src/network/chunk-fetcher.js';
import { Bytes } from '../src/core/bytes.js';
import { TestCase } from './test-case.mjs';

class FetchPacerTest extends TestCase {
  /** Feeds `pacer` one window at `bytesPerSecond`, `failedShare` of its requests failing. */
  static window(pacer, clock, bytesPerSecond, failedShare = 0) {
    const requests = 64; // enough for a window at the bound (roundsPerWindow × 20)
    for (let request = 0; request < requests; request++) {
      clock.ms += pacer.windowMs / requests;
      const ok = request >= requests * failedShare;
      pacer.finished(ok ? (bytesPerSecond * pacer.windowMs) / 1000 / requests : 0, ok);
    }
  }

  async run() {
    const clock = { ms: 0 };
    const pacer = new FetchPacer({ startConcurrency: 6, maxConcurrency: 20, now: () => clock.ms });
    const seen = [];
    // A window with too few results does not count: nothing changes until enough finish.
    const sparseClock = { ms: 0 };
    const sparse = new FetchPacer({ startConcurrency: 6, now: () => sparseClock.ms });
    sparse.finished(1e6, true);
    sparseClock.ms += sparse.windowMs;
    sparse.finished(1e6, true);
    this.report('a window with only a few results changes nothing', sparse.concurrency === 6 && sparse.lastRate === null);
    for (const rate of [1e6, 2e6, 3e6, 4e6]) {
      FetchPacerTest.window(pacer, clock, rate);
      seen.push(pacer.concurrency);
    }
    this.report('while the rate rises it keeps more requests in flight, up to its bound', seen.join() === '7,8,10,12', seen.join());
    FetchPacerTest.window(pacer, clock, 2.5e6);
    this.report('when the rate falls by a quarter or more it backs off', pacer.concurrency === 9, `${pacer.concurrency}`);
    FetchPacerTest.window(pacer, clock, 2.51e6);
    FetchPacerTest.window(pacer, clock, 2.2e6);
    this.report('when the rate holds or dips a little it stays', pacer.concurrency === 9, `${pacer.concurrency}`);
    FetchPacerTest.window(pacer, clock, 5e6, 0.3);
    this.report('when many requests fail it backs off even if the rate rose', pacer.concurrency === 6, `${pacer.concurrency}`);
    for (let window = 0; window < 20; window++) FetchPacerTest.window(pacer, clock, 1e6 * (window + 10));
    this.report('it never passes its bound', pacer.concurrency === 20);

    const capped = new FetchPacer({ bytesPerSecondCap: 1_000_000, requestBytes: 250_000, burstSeconds: 1, now: () => clock.ms });
    let started = 0;
    const startedAt = clock.ms;
    while (clock.ms - startedAt < 10_000) {
      const wait = capped.waitMs();
      if (wait > 0) clock.ms += wait;
      else { capped.started(); started++; }
    }
    this.report('under a cap of 1 MB/s, ten seconds start about 10 MB of requests', started >= 40 && started <= 45, `${started} × 250 kB`);

    // ChunkFetcher keeps no more in flight than its pacer allows.
    let inFlight = 0;
    let most = 0;
    const gateway = { chunkJson: async () => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return { chunk: Bytes.toBase64Url(new Uint8Array(16)), offset: '262144', chunk_size: '262144' };
    } };
    const fetcher = new ChunkFetcher({ gateway, pacer: FetchPacer.fixed(3) });
    const positions = (function* () { for (let byte = 0n; ; byte += 262144n) yield byte; })();
    let got = 0;
    for await (const batch of fetcher.batches(positions, { wanted: 12, batchSize: 4 })) got += batch.length;
    this.report('ChunkFetcher keeps in flight what its pacer says', got === 12 && most === 3, `${got} chunks, at most ${most} at once`);
    const missing = new Error('no gateway succeeded for GET /chunk/1:\nGET https://a.test/chunk/1: Error: HTTP 404 Not Found: \nGET https://b.test/chunk/1: Error: HTTP 400 Bad Request: ');
    const unreachable = new Error('no gateway succeeded for GET /chunk/1:\nGET https://a.test/chunk/1: Error: HTTP 404 Not Found: \nGET https://b.test/chunk/1: TimeoutError: The operation was aborted due to timeout');
    this.report('a chunk every source lacks is a hole in the weave, not overload; one timed out is', ChunkFetcher.isMissingEverywhere(missing) && !ChunkFetcher.isMissingEverywhere(unreachable));
    this.finish();
  }
}

await new FetchPacerTest().run();
