// test/source-holdings.test.mjs — SourceHoldings and Replica29Layout's footprint geometry: the
// node's own documented /footprints example decodes to the positions it lists; a chunk's
// footprint location matches the node's numbering; nodes are asked once per footprint; a 404
// means the node holds none of the partition, anything else says nothing; neither a 404 nor
// a 400 is asked again for that partition.
// Run: node test/source-holdings.test.mjs
import { Replica29Layout } from '../src/mining/packing.js';
import { SourceHoldings } from '../src/network/source-holdings.js';
import { SimulatedArweave } from './simulated-arweave.mjs';
import { TestCase } from './test-case.mjs';

class SourceHoldingsTest extends TestCase {
  async run() {
    // ar_http_iface_middleware.erl's example: partition 104, footprint 6426, record offsets (1434904576, 1434905600].
    const positions = Replica29Layout.footprintPositions([['1434904576', '1434904577'], ['1434904578', '1434904586'], ['1434904588', '1434905600']], 104, 6426);
    this.report('the node\'s documented example decodes to all but the three positions it leaves out', positions.size === 1021 && !positions.has(1) && !positions.has(10) && !positions.has(11) && positions.has(0) && positions.has(1023));
    const location = Replica29Layout.footprintLocation(SimulatedArweave.footprintChunkEnd(104, 6426, 3));
    this.report('a chunk\'s footprint location follows the node\'s numbering', location.partition === 104 && location.footprint === 6426 && location.position === 3, JSON.stringify(location));

    const asked = [];
    const replies = {
      'http://holds.test': { intervals: [[String(SimulatedArweave.footprintRecordOffset(104, 6426, 3) - 1n), String(SimulatedArweave.footprintRecordOffset(104, 6426, 3))]] },
      'http://elsewhere.test': 404, 'http://old.test': 400,
    };
    const holdings = new SourceHoldings({ fetchJson: async (url) => {
      asked.push(url);
      const reply = replies[new URL(url).origin];
      if (typeof reply === 'number') throw Object.assign(new Error(`HTTP ${reply}`), { status: reply });
      return reply;
    } });
    const nodes = Object.keys(replies);
    const held = SimulatedArweave.footprintChunkEnd(104, 6426, 3);
    const other = SimulatedArweave.footprintChunkEnd(104, 6426, 4);
    await holdings.learn(nodes, held);
    await holdings.learn(nodes, other);
    this.report('each node is asked once for a footprint, however many of its chunks are wanted', asked.length === 3, asked.join());
    this.report('a node that listed the chunk holds it, and lacks the footprint\'s others', (await holdings.holds('http://holds.test', held)) && (await holdings.lacks('http://holds.test', other)));
    this.report('a 404 means the node holds none of the partition', await holdings.lacks('http://elsewhere.test', held));
    this.report('an older node\'s 400 says nothing either way', !(await holdings.lacks('http://old.test', held)) && !(await holdings.holds('http://old.test', held)));
    // Another footprint of the same partition: the 404 node and the 400 node are not asked again.
    const askedBefore = asked.length;
    const nextFootprint = SimulatedArweave.footprintChunkEnd(104, 6427, 3);
    await holdings.learn(nodes, nextFootprint);
    const askedAgain = asked.slice(askedBefore).map((url) => new URL(url).origin);
    this.report('a node that stores none of the partition, or does not know the request, is not asked again', askedAgain.join() === 'http://holds.test' && (await holdings.lacks('http://elsewhere.test', nextFootprint)) && !(await holdings.lacks('http://old.test', nextFootprint)), askedAgain.join());
    // An answer of one interval far wider than the footprint is read in no time (clamped first).
    const started = performance.now();
    const wide = Replica29Layout.footprintPositions([['0', String(2n ** 60n)]], 104, 6426);
    this.report('a vast interval is clamped to the footprint, not walked', wide.size === 1024 && performance.now() - started < 100, `${(performance.now() - started).toFixed(1)} ms`);
    // A node that timed out once is asked again only after forgetUnknown; known answers are never forgotten.
    let flakyAsks = 0;
    const flaky = new SourceHoldings({ fetchJson: async () => {
      flakyAsks++;
      if (flakyAsks === 1) throw Object.assign(new Error('timeout'), { status: undefined });
      throw Object.assign(new Error('not stored'), { status: 404 });
    } });
    const where = { partition: 5, footprint: 9 };
    const first = await flaky.answerFor('http://9.9.9.9:1984', where);
    const kept = await flaky.answerFor('http://9.9.9.9:1984', where);
    await flaky.forgetUnknown('http://9.9.9.9:1984', where);
    const again = await flaky.answerFor('http://9.9.9.9:1984', where);
    await flaky.forgetUnknown('http://9.9.9.9:1984', where);
    const stays = await flaky.answerFor('http://9.9.9.9:1984', where);
    this.report('an unknown answer is kept until forgotten, then asked again; a known one stays', first === null && kept === null && again === SourceHoldings.NONE && stays === SourceHoldings.NONE && flakyAsks === 2, `${flakyAsks} asks`);
    this.finish();
  }
}

await new SourceHoldingsTest().run();
