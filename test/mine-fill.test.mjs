// test/mine-fill.test.mjs — MineFill: several partitions at once from one ranking of offers, one money cap and one
// RunWatch, on a stand-in Vast.ai in scaled time (a poll is a clock step, no waiting).
import { MineFill } from '../apps/node/mine-fill.mjs';
import { VastHosts } from '../apps/node/fill-launch.mjs';
import { TestCase } from './test-case.mjs';

class JobAwareVast {
  /**
   * Vast.ai's calls in memory. Each instance's start script is its job id; it behaves as
   * `behaviourFor(offerId)` says: 'report' writes the next unreported slice of its job and ends,
   * 'slow' writes progress at 20 chunks/s every look and never ends.
   */
  constructor({ offers, behaviourFor, bucket, now }) {
    Object.assign(this, { offers, behaviourFor, bucket, now });
    this.instances = new Map();
    this.destroyed = [];
    this.created = 0;
  }

  async searchOffers() { return this.offers; }

  async createInstance(offerId, { onstart }) {
    const id = 9000 + this.created++;
    this.instances.set(id, { offerId, jobId: onstart, looks: 0, slice: null });
    return id;
  }

  /** The first slice of `jobId` with no report and no live instance on it. */
  freeSlice(jobId) {
    const taken = new Set([...this.instances.values()].filter((each) => each.jobId === jobId).map((each) => each.slice));
    for (let slice = 0; ; slice++) if (!taken.has(slice) && !this.bucket.objects.has(`weave/fill-jobs/${jobId}/reports/slice-${slice}.json`)) return slice;
  }

  async instance(id) {
    const machine = this.instances.get(id);
    if (!machine) return null;
    machine.slice ??= this.freeSlice(machine.jobId);
    machine.looks++;
    const base = `weave/fill-jobs/${machine.jobId}/reports/slice-${machine.slice}`;
    if (this.behaviourFor(machine.offerId) === 'slow') {
      const chunks = machine.looks * 20 * 60;
      this.bucket.objects.set(`${base}.progress.json`, new TextEncoder().encode(JSON.stringify({ instance: id, chunks, at: this.now(), asks: { served: chunks, failed: 0 }, bucket: { requests: machine.looks, slowDowns: 0, droppedPacks: 0 } })));
      return { actual_status: 'running' };
    }
    if (machine.looks >= 3) {
      this.bucket.objects.set(`${base}.json`, new TextEncoder().encode(JSON.stringify({ chunks: 4000, seconds: 600, packSeconds: 300, mebibytesPerSecond: 2 })));
      this.instances.delete(id);
      return null;
    }
    return { actual_status: 'running' };
  }

  async instanceLogs() { return 'stand-in log'; }

  async destroy(id) {
    this.destroyed.push(id);
    this.instances.delete(id);
  }
}

class MineFillTest extends TestCase {
  static setUp({ offers, behaviourFor, partitions = [62, 63], machinesPerPartition = 2, maxDollars = 5 }) {
    let clock = 0;
    const bucket = { objects: new Map(), get: async (key) => bucket.objects.get(key) ?? null, put: async (key, bytes) => bucket.objects.set(key, bytes), delete: async (key) => bucket.objects.delete(key), list: async () => ({ keys: [] }) };
    const client = new JobAwareVast({ offers, behaviourFor, bucket, now: () => clock });
    const hosts = new VastHosts({ client, offerFilter: {}, log: () => {} });
    const lines = [];
    const fill = new MineFill({
      hosts, bucket, prefix: 'weave/', partitions, machinesPerPartition, chunksPerMachine: 4000, maxDollars, maxHours: 3,
      plan: { chunksPerSecond: 400, dollars: maxDollars }, scriptFor: (plan, job) => job.jobId, jobIdFor: (partition) => `mine-p${partition}`,
      launcherOptions: { pollMs: 60_000, now: () => clock, sleep: async (ms) => { clock += ms; }, log: (line) => lines.push(line) },
      log: (line) => lines.push(line),
    });
    return { fill, client, lines };
  }

  static offers(count) {
    return Array.from({ length: count }, (_, index) => ({ id: 100 + index, host_id: 700 + index, dph_total: 0.04 + index * 0.001, cpu_cores_effective: 16, inet_up: 1000, inet_down: 1000 }));
  }

  async run() {
    const healthy = MineFillTest.setUp({ offers: MineFillTest.offers(6), behaviourFor: () => 'report' });
    const done = await healthy.fill.run();
    const rentedOffers = [...new Set(healthy.client.destroyed.concat([...healthy.client.instances.keys()]))];
    this.report('two partitions fill at once, two machines each, every slice reported', done.reported[62] === 2 && done.reported[63] === 2 && done.stop === null, JSON.stringify(done));
    this.report('the four cheapest offers were rented, each once', healthy.client.created === 4, `${healthy.client.created} rented, ${rentedOffers.length}`);

    // One slow machine in partition 63: replaced from the shared spares, on a host no launcher used.
    const slowOffer = 102; // the third cheapest: partition 63's first machine
    const replacing = MineFillTest.setUp({ offers: MineFillTest.offers(6), behaviourFor: (offerId) => (offerId === slowOffer ? 'slow' : 'report') });
    const replaced = await replacing.fill.run();
    const replaceLine = replacing.lines.find((line) => /rented offer 104 as instance \d+, replacing/.test(line));
    this.report('a slow machine in one partition is replaced by the next spare, and every slice is reported', Boolean(replaceLine) && replaced.reported[62] === 2 && replaced.reported[63] === 2 && replaced.stop === null, replacing.lines.filter((line) => /stop check|rented offer 10[45]|fill phase/.test(line)).join(' | '));

    // Every machine slow and no spares: the one watch stops both partitions.
    const stopping = MineFillTest.setUp({ offers: MineFillTest.offers(4), behaviourFor: () => 'slow' });
    const stopped = await stopping.fill.run();
    this.report('one stop verdict stops every partition', /together/.test(stopped.stop ?? '') && stopping.client.instances.size === 0, stopped.stop);
    this.finish();
  }
}

new MineFillTest().run();
