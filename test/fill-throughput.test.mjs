// test/fill-throughput.test.mjs — FillThroughputModel: a machine fills at the slowest of packing
// (threads by cores and memory), its link and the sources; offers rank by dollars per chunk, so a
// dearer machine with more cores can come first; reports calibrate it; fills measured per host and
// country move each estimate, and machines not yet measured rank optimistically (exploration). Run: node test/fill-throughput.test.mjs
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

    // Learning per host and country, ranking with room to explore. Two hosts in Korea advertise the same
    // machine; host 7 was measured four times at half what it advertises (it shares its line, say).
    const korea = (id, host) => ({ id, host_id: host, geolocation: 'Seoul, KR', dph_total: 0.04, cpu_cores_effective: 20, cpu_ram: 16_000, inet_down: 800 });
    const france = { id: 30, host_id: 9, geolocation: 'Paris, FR', dph_total: 0.04, cpu_cores_effective: 20, cpu_ram: 16_000, inet_down: 800 };
    const learning = new FillThroughputModel({ packChunksPerThreadSecond: 10, sourceBytesPerSecond: 40 * 2 ** 20, startupSeconds: 0 });
    const advertised = learning.ratesFor(korea(10, 7)).chunksPerSecond;
    for (let fill = 0; fill < 4; fill++) learning.observe({ chunks: 4000, seconds: 4000 / (advertised / 2), offer: korea(10, 7) });
    const slowHost = learning.estimateFor(korea(10, 7));
    const sameCountry = learning.estimateFor(korea(11, 8));
    const unmeasured = learning.estimateFor(france);
    this.report('a host that delivers less than it advertises is expected to, after a few fills', slowHost.seen === 4 && slowHost.expected < advertised * 0.65, `${slowHost.expected.toFixed(1)} of ${advertised.toFixed(1)} advertised, from ${slowHost.from}`);
    this.report('another host in its country leans on what the country measured, less certainly', sameCountry.seen === 4 && sameCountry.from.includes('country') && sameCountry.expected < advertised);
    this.report('a host never measured keeps its advertised guess, with room to be better', unmeasured.seen === 0 && unmeasured.expected === advertised && unmeasured.optimistic === advertised * 1.5);
    const learnedOrder = learning.ranked([korea(10, 7), france, korea(11, 8)], 4000).map((offer) => offer.id).join();
    this.report('so the unmeasured host is tried first, and the slow host comes last', learnedOrder === "30,11,10", learnedOrder);
    const steady = new FillThroughputModel({ startupSeconds: 0 });
    steady.observe({ chunks: 4000, seconds: 100, steadyChunksPerSecond: 80, offer: korea(12, 5) });
    this.report('a report\'s steady rate is learned over its whole-fill rate (start-up left out)', steady.measured.get('host:5')[0] === 80);
    const report = { chunks: 4000, seconds: 50 };
    learning.observe(report);
    this.report('a report without its machine teaches nothing per host', learning.measured.size === 2);
    // The guess for a machine nothing measured is the median steady rate, not one host's best moment.
    const median = FillThroughputModel.fromReports([60, 80, 100].map((steadyChunksPerSecond, index) => ({ offer: { host_id: index }, chunks: 8000, seconds: 120, steadyChunksPerSecond, peakFetchBytesPerSecond: 60 * 2 ** 20 })));
    this.report('unmeasured machines are guessed at the median steady rate, not the highest peak', median.sourceBytesPerSecond === 80 * FillThroughputModel.CHUNK_BYTES, `${median.sourceBytesPerSecond / 2 ** 20} MiB/s`);
    this.finish();
  }
}

await new FillThroughputTest().run();
