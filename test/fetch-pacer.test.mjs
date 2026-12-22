// test/fetch-pacer.test.mjs — FetchPacer on a stand-in clock: it climbs while sources serve as
// much or more, backs off when they serve less at as many in flight (crowding) or say they are overloaded, does not back
// off when only the rate falls (holes, waiting on packing), stays within its bounds, and holds a
// download under a bandwidth cap; ChunkFetcher follows it. Run: node test/fetch-pacer.test.mjs
import { ChunkAnswer } from '../src/blocks/chunk-answer.js';
import { FetchPacer } from '../src/network/fetch-pacer.js';
import { ChunkFetcher } from '../src/network/chunk-fetcher.js';
import { Bytes } from '../src/core/bytes.js';
import { TestCase } from './test-case.mjs';

class FetchPacerTest extends TestCase {
  /** Feeds `pacer` one window at `bytesPerSecond`, `failedShare` of its requests failing as overload, served ones taking `servedMs`. */
  static window(pacer, clock, bytesPerSecond, failedShare = 0, servedMs = 500) {
    const requests = Math.max(64, pacer.roundsPerWindow * pacer.concurrency); // enough to close a window
    for (let request = 0; request < requests; request++) {
      clock.ms += pacer.windowMs / requests;
      const ok = request >= requests * failedShare;
      pacer.finished(ok ? (bytesPerSecond * pacer.windowMs) / 1000 / requests : 0, ok, ok ? servedMs : null);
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
    this.report('while sources answer as fast as before it keeps more requests in flight', seen.join() === '7,8,10,12', seen.join());
    FetchPacerTest.window(pacer, clock, 1e6);
    this.report('the rate falling alone (holes, waiting on packing) does not lower it', pacer.concurrency === 15, `${pacer.concurrency}`);
    FetchPacerTest.window(pacer, clock, 4e6, 0, 1500);
    this.report('sources serving less than before at as many in flight (crowding) lowers it', pacer.concurrency === 11, `${pacer.concurrency}`);
    FetchPacerTest.window(pacer, clock, 0, 1);
    this.report('a window of nothing served (all holes or failed as overload) does not raise it', pacer.concurrency === 8, `${pacer.concurrency}`);
    FetchPacerTest.window(pacer, clock, 5e6, 0.3);
    this.report('when many requests fail as overload it backs off', pacer.concurrency === 6, `${pacer.concurrency}`);
    for (let window = 0; window < 20; window++) FetchPacerTest.window(pacer, clock, 1e6 * (window + 10));
    this.report('it never passes its bound', pacer.concurrency === 20, `${pacer.concurrency}`);

    // As Dec 9: answers slowing from 390 ms at 22 to 550 ms at 64 serve twice as much, so it climbs on;
    // past what the sources can serve (time each growing as fast as the number in flight) it stops.
    const nodeClock = { ms: 0 };
    const node = new FetchPacer({ startConcurrency: 16, maxConcurrency: 256, now: () => nodeClock.ms });
    const servedMsAt = (inFlight) => Math.max(390 + (inFlight - 22) * 3.8, inFlight * 1000 / 150); // serving at most 150 a second
    const path = [];
    for (let window = 0; window < 30; window++) {
      FetchPacerTest.window(node, nodeClock, 1e6, 0, servedMsAt(node.concurrency));
      path.push(node.concurrency);
    }
    const settled = path.slice(-10);
    this.report('each window\'s decision is kept for the fill\'s report', node.history.length >= 28 &&  node.history.some((entry) => entry.crowded) && node.history.every((entry) => entry.servedPerSecond > 0), JSON.stringify(node.history.at(-1)));
    this.report('slower answers that serve more do not hold it down', Math.max(...path) > 64, path.join());
    this.report('it settles near what the sources can serve, not at its ceiling', Math.max(...settled) < 256 && Math.min(...settled) * 1000 / servedMsAt(Math.min(...settled)) > 100, settled.join());

    // As Dec 22: one fast first window (fresh sources) must not mark every window after it crowded.
    const spikeClock = { ms: 0 };
    const spiked = new FetchPacer({ startConcurrency: 64, maxConcurrency: 256, now: () => spikeClock.ms });
    FetchPacerTest.window(spiked, spikeClock, 1e6, 0, 200); // 320 a second, once
    const afterSpike = [];
    for (let window = 0; window < 40; window++) {
      FetchPacerTest.window(spiked, spikeClock, 1e6, 0, servedMsAt(spiked.concurrency));
      afterSpike.push(spiked.concurrency);
    }
    const lateServed = afterSpike.slice(-10).map((inFlight) => inFlight * 1000 / servedMsAt(inFlight));
    this.report('one fast window is forgotten: it climbs back to what the sources serve', Math.min(...lateServed) > 100, afterSpike.join());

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
    const gateway = { chunk: async () => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(16)), offset: '262144', chunk_size: '262144' });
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
