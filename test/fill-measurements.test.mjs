// test/fill-measurements.test.mjs — FillMeasurements keeps fills' measured facts at the bucket's top, once each, newest kept.
import { FillMeasurements } from '../apps/node/fill-measurements.mjs';
import { FillThroughputModel } from '../apps/node/fill-throughput.mjs';
import { TestCase } from './test-case.mjs';

class FillMeasurementsTest extends TestCase {
  async run() {
    const objects = new Map();
    const bucket = { get: async (key) => objects.get(key) ?? null, put: async (key, bytes) => { objects.set(key, bytes); } };
    const measurements = new FillMeasurements({ bucket, keep: 3 });
    this.report('none yet loads as none', (await measurements.load()).length === 0);
    const offer = { host_id: 7, geolocation: 'Germany, DE', dph_total: 0.05 };
    const report = { slice: 0, offer, chunks: 8000, seconds: 91, steadyChunksPerSecond: 134, packThreads: 7, packSeconds: 63, peakFetchBytesPerSecond: 4e7, firstLines: ['long text not kept'] };
    this.report('a report with an offer is added once', await measurements.add('job1', [report, { slice: 1, chunks: 10 }]) === 1 && await measurements.add('job1', [report]) === 0);
    const [entry] = await measurements.load();
    this.report('only the measured facts are kept, at the bucket\'s top', objects.has('fill-measurements.json') && entry.id === 'job1/0' && entry.steadyChunksPerSecond === 134 && entry.firstLines === undefined);
    const model = FillThroughputModel.fromReports(await measurements.load());
    this.report('the model learns the host from them', model.measured.has('host:7'));
    for (const job of ['job2', 'job3', 'job4']) await measurements.add(job, [report]);
    const kept = await measurements.load();
    this.report('only the newest are kept', kept.length === 3 && kept[0].id === 'job2/0', kept.map((each) => each.id).join());
    const broken = new FillMeasurements({ bucket: { get: async () => new TextEncoder().encode('{not json'), put: async () => { throw new Error('refused'); } } });
    this.report('unreadable or unsavable is said, not thrown', (await broken.load()).length === 0 && await broken.add('job5', [report]) === 0);
    this.finish();
  }
}

new FillMeasurementsTest().run();
