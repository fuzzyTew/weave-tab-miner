// test/fill-simulation.test.mjs — fetching for a fill over a SimulatedArweave shaped like the
// live network a fill met (most positions holes, a few fast nodes, many gateways that hang),
// with time scaled down a hundredfold: fetching keeps going at a useful rate, the pacer climbs
// rather than shrinking, holes are told apart from hangs, and a crowded source slows it down.
// Run: node test/fill-simulation.test.mjs
import { ConsensusConstants } from '../src/core/constants.js';
import { ArweaveGateway } from '../src/network/gateway.js';
import { ChunkFetcher } from '../src/network/chunk-fetcher.js';
import { FetchPacer } from '../src/network/fetch-pacer.js';
import { Replica29Layout } from '../src/mining/packing.js';
import { SimulatedArweave, SimulatedSource } from './simulated-arweave.mjs';
import { TestCase } from './test-case.mjs';

class FillSimulationTest extends TestCase {
  // A two-hundredth of real time: a node's 1 s answer takes 5 ms, a 10 s timeout 50 ms, the pacer's 5 s window 25 ms.
  static SCALE = 0.005;

  /** Sources as a widened fill found them: hanging gateways listed first, then a few nodes that serve. */
  static liveShapedSources({ crowdedAbove = Infinity } = {}) {
    const scaled = (ms) => ms * FillSimulationTest.SCALE;
    return [
      ...Array.from({ length: 12 }, (_, index) => new SimulatedSource({ url: `https://slow${index}.test`, latencyMs: scaled(3000), hangs: 0.7, servesData: index % 3 === 0 })),
      ...Array.from({ length: 3 }, (_, index) => new SimulatedSource({ url: `https://node${index}.test`, latencyMs: scaled(1000), crowdedAbove })),
    ];
  }

  /** Fetches `wanted` chunks over `network`; resolves the rate, the pacer's end, and what was skipped. */
  /**
   * Sources as nodes are: each stores some of the partition (here every eighth sector, a
   * different eighth each), answers GET /footprints, and 404s chunks it lacks; and two gateways
   * that have everything but answer slowly (fetching from nodes themselves).
   */
  static sparseNodeSources() {
    const scaled = (ms) => ms * FillSimulationTest.SCALE;
    return [
      ...Array.from({ length: 8 }, (_, index) => new SimulatedSource({
        url: `http://10.0.0.${index}:1984`, latencyMs: scaled(1000), footprints: true,
        holds: (endOffset) => Replica29Layout.footprintLocation(endOffset).position % 8 === index,
      })),
      ...Array.from({ length: 2 }, (_, index) => new SimulatedSource({ url: `https://gateway${index}.test`, latencyMs: scaled(4000) })),
    ];
  }

  static async fetchOver(network, { wanted, nodeUrls = [], learnHoldings = true }) {
    const gateway = new ArweaveGateway({ gatewayUrls: network.sources.map((source) => source.url).filter((url) => !nodeUrls.includes(url)), chunkTimeoutMs: 10_000 * FillSimulationTest.SCALE, fetchImpl: (url, init) => network.fetch(url, init), learnHoldings });
    gateway.sourceHoldings && (gateway.sourceHoldings.timeoutMs = 3_000 * FillSimulationTest.SCALE);
    if (nodeUrls.length) gateway.preferPeers(nodeUrls);
    const pacer = new FetchPacer({ startConcurrency: 16, maxConcurrency: 64, windowMs: 5_000 * FillSimulationTest.SCALE });
    const fetcher = new ChunkFetcher({ gateway, pacer });
    // In a fill's own order (a footprint's 1024 chunks, then the next), in partition 65 as the live fills were.
    const partitionStart = 65n * ConsensusConstants.PARTITION_SIZE;
    const positions = () => Replica29Layout.entropySharingPositions(partitionStart + BigInt(ConsensusConstants.DATA_CHUNK_SIZE), partitionStart + ConsensusConstants.PARTITION_SIZE);
    let holes = 0;
    let otherFailures = 0;
    let fetched = 0;
    let peakConcurrency = pacer.concurrency;
    const started = performance.now();
    for await (const batch of fetcher.batches(positions(), {
      wanted, batchSize: 32,
      onProgress: () => { peakConcurrency = Math.max(peakConcurrency, pacer.concurrency); },
      onSkip: (weaveByte, error) => { if (ChunkFetcher.isMissingEverywhere(error)) holes++; else otherFailures++; },
    })) fetched += batch.length;
    const realSeconds = (performance.now() - started) / 1000 / FillSimulationTest.SCALE;
    const nodeLacked = network.sources.filter((source) => nodeUrls.includes(source.url)).reduce((total, source) => total + source.lacked, 0);
    return { fetched, perSecond: fetched / realSeconds, holes, otherFailures, endConcurrency: pacer.concurrency, peakConcurrency, nodeLacked };
  }

  async run() {
    // Long enough that the start (untried sources asked in their listed order, slow ones first) does not decide the rate.
    const live = await FillSimulationTest.fetchOver(new SimulatedArweave({ sources: FillSimulationTest.liveShapedSources(), holeFraction: 0.7 }), { wanted: 1200 });
    const summary = (result) => `${result.perSecond.toFixed(1)} chunks/s (simulated time), ${result.holes} holes, ${result.otherFailures} other failures, concurrency peak ${result.peakConcurrency} end ${result.endConcurrency}`;
    this.report('a fill through mostly holes and hanging gateways gets all it wanted', live.fetched === 1200, summary(live));
    // 64 asks in flight to nodes answering in 1 s, a hole costing two asks and 30% of positions
    // holding data, give about 12 chunks a second at best; before the pacer and hole fixes it was under 2.
    this.report('and fetches at a useful rate (at least 4 chunks a second)', live.perSecond >= 4, summary(live));
    this.report('the pacer does not shrink for holes and hangs', live.endConcurrency >= 16, summary(live));
    this.report('most holes are known as holes (every source asked said it lacks them)', live.holes > live.otherFailures, summary(live));

    const crowded = await FillSimulationTest.fetchOver(new SimulatedArweave({ sources: FillSimulationTest.liveShapedSources({ crowdedAbove: 4 }), holeFraction: 0.7 }), { wanted: 300 });
    // Sparse nodes: asking each only for what it said it holds, against asking blind.
    const nodeUrls = FillSimulationTest.sparseNodeSources().filter((source) => source.footprints).map((source) => source.url);
    const blind = await FillSimulationTest.fetchOver(new SimulatedArweave({ sources: FillSimulationTest.sparseNodeSources(), holeFraction: 0.3 }), { wanted: 600, nodeUrls, learnHoldings: false });
    const informed = await FillSimulationTest.fetchOver(new SimulatedArweave({ sources: FillSimulationTest.sparseNodeSources(), holeFraction: 0.3 }), { wanted: 600, nodeUrls });
    const compare = `asking blind: ${summary(blind)}, ${blind.nodeLacked} asks wasted on nodes; knowing holdings: ${summary(informed)}, ${informed.nodeLacked} wasted`;
    this.report('over sparse nodes, knowing what each holds fetches faster', informed.perSecond > blind.perSecond * 1.25, compare);
    this.report('and wastes few asks on nodes that lack the chunk', informed.nodeLacked < blind.nodeLacked / 4, compare);
    // A node 404s what it does not store: that alone must not make a chunk a hole (it would be saved as one).
    // Knowing holdings finds every hole; asking blind may leave some undecided (tried again later) but never adds false ones.
    this.report('nodes lacking a chunk do not make it a hole (asking blind calls no more holes than there are)', blind.holes <= informed.holes && informed.otherFailures === 0, compare);
    this.report('sources answering 429 bring the pacer down', crowded.endConcurrency < 16, summary(crowded));
    this.finish();
  }
}

await new FillSimulationTest().run();
