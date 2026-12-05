// test/fill-throughput.test.mjs — FillThroughputModel: a machine fills at the slowest of packing
// (threads by cores and memory), its link and the sources; offers rank by dollars per chunk, so a
// dearer machine with more cores can come first; reports calibrate it. Run: node test/fill-throughput.test.mjs
import { FillThroughputModel } from '../apps/node/fill-throughput.mjs';
import { TestCase } from './test-case.mjs';

class FillThroughputTest extends TestCase {
  async run() {
    const model = new FillThroughputModel({ packChunksPerThreadSecond: 10, sourceBytesPerSecond: 40 * 2 ** 20, linkShare: 0.5, startupSeconds: 0 });
    const small = { id: 1, dph_total: 0.05, cpu_cores_effective: 4, cpu_ram: 32_000, inet_down: 1000 };
    const big = { id: 2, dph_total: 0.12, cpu_cores_effective: 32, cpu_ram: 64_000, inet_down: 1000 };
    const starved = { id: 3, dph_total: 0.06, cpu_cores_effective: 64, cpu_ram: 4_000, inet_down: 1000 };
    this.report('threads are cores but one, as memory allows', model.threadsFor(small) === 3 && model.threadsFor(big) === 31 && model.threadsFor(starved) === 2, `${model.threadsFor(small)}, ${model.threadsFor(big)}, ${model.threadsFor(starved)}`);
    this.report('a small machine is limited by packing, a big one by its sources', model.ratesFor(small).limitedBy === 'packing' && model.ratesFor(big).limitedBy === 'sources');
    const order = model.ranked([small, big, starved], 4000).map((offer) => offer.id).join();
    this.report('offers rank by dollars per chunk: the dearer big machine first', order === '2,1,3', `${order}: ${[small, big, starved].map((offer) => model.describe(offer, 4000)).join(' | ')}`);
    const slowStart = new FillThroughputModel({ startupSeconds: 3600 });
    this.report('start-up time weighs on short fills', slowStart.dollarsPerChunk(small, 100) > slowStart.dollarsPerChunk(small, 100_000) * 10);

    const calibrated = FillThroughputModel.fromReports([
      { chunks: 4000, packSeconds: 295 }, // before threads were reported: not used for packing
      { chunks: 4000, packSeconds: 100, packThreads: 12, peakFetchBytesPerSecond: 20 * 2 ** 20 },
      { chunks: 4000, packSeconds: 200, packThreads: 12, peakFetchBytesPerSecond: 12 * 2 ** 20 },
    ]);
    this.report('reports give the best packing per thread and the highest source rate', Math.abs(calibrated.packChunksPerThreadSecond - 4000 / 100 / 12) < 1e-9 && calibrated.sourceBytesPerSecond === 20 * 2 ** 20 && calibrated.calibratedFrom.packing === 2);
    this.report('with no reports the defaults stand', FillThroughputModel.fromReports([]).packChunksPerThreadSecond === 13.6);
    this.finish();
  }
}

await new FillThroughputTest().run();
