// test/gateway-race.test.mjs — ArweaveGateway.request with raceAfterMs: a source that has not
// answered in time is raced by the next; the first answer wins, the slow one is cancelled and
// not marked either way; at most mostRacing run at once; without racing the order is as before.
// Chunk requests race after a delay learned from how fast chunks have come (ChunkLatency).
// Time is scaled: the slow source takes 2 s unless cancelled, the race starts after 20 ms.
// Run: node test/gateway-race.test.mjs
import { ArweaveGateway } from '../src/network/gateway.js';
import { SourceRecord } from '../src/network/source-record.js';
import { TestCase } from './test-case.mjs';

class GatewayRaceTest extends TestCase {
  /** Sources: slow.example answers after `slowMs` (or when cancelled), others at once; down.example fails. */
  static network(log, slowMs = 2000) {
    return async (url, { signal }) => {
      const { origin } = new URL(url);
      log.push(`start ${origin}`);
      if (origin === 'https://slow.example') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, slowMs);
          signal.addEventListener('abort', () => { clearTimeout(timer); log.push(`cancelled ${origin}`); reject(signal.reason); });
        });
      }
      if (origin === 'https://down.example') throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ from: origin }));
    };
  }

  async run() {
    const log = [];
    const record = new SourceRecord();
    const gateway = new ArweaveGateway({ gatewayUrls: ['https://slow.example', 'https://fast.example', 'https://third.example'], fetchImpl: GatewayRaceTest.network(log), learnHoldings: false });
    const started = performance.now();
    const answer = await gateway.request('/x', { raceAfterMs: 20, sourceRecord: record });
    const took = performance.now() - started;
    this.report('a slow source is raced by the next, which wins', answer.from === 'https://fast.example' && answer.servedBy === 'https://fast.example' && took < 500, `${Math.round(took)} ms`);
    this.report('the slow one is cancelled, and not marked failed', log.includes('cancelled https://slow.example') && record.countsFor('https://slow.example').failed === 0 && record.countsFor('https://slow.example').inFlight === 0);
    this.report('only two at once: the third was never asked', !log.includes('start https://third.example'), log.join(', '));

    const failing = [];
    const afterFailure = await new ArweaveGateway({ gatewayUrls: ['https://down.example', 'https://slow.example', 'https://fast.example'], fetchImpl: GatewayRaceTest.network(failing), learnHoldings: false }).request('/x', { raceAfterMs: 20 });
    this.report('a failure starts the next at once, and racing goes on from there', afterFailure.from === 'https://fast.example', failing.join(', '));

    const plain = [];
    const sequential = await new ArweaveGateway({ gatewayUrls: ['https://slow.example', 'https://fast.example'], fetchImpl: GatewayRaceTest.network(plain, 30), learnHoldings: false }).request('/x');
    this.report('without racing, sources are asked one after another as before', sequential.from === 'https://slow.example' && plain.length === 1, plain.join(', '));

    const latency = gateway.chunkLatency;
    for (const milliseconds of [100, 120, 90, 110, 3000]) latency.add(milliseconds);
    this.report('chunks race after a few times the typical time a chunk takes', latency.raceAfterMs() >= 300 && latency.raceAfterMs() <= 600, `${latency.raceAfterMs()} ms`);
    this.finish();
  }
}

await new GatewayRaceTest().run();
