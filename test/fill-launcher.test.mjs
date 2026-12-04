// test/fill-launcher.test.mjs — FillLauncher against a stand-in provider and bucket, on a scaled
// clock: it refuses a plan over the money cap, rents one machine per slice, destroys a machine
// once its report is in the bucket and one Vast.ai says will never run, destroys all at the time
// cap, and its start script keeps keys out of the command line. Run: node test/fill-launcher.test.mjs
import { FillLauncher, FillMachineScript, FillPlan } from '../apps/node/fill-launch.mjs';
import { TestCase } from './test-case.mjs';

class StandInProvider {
  /** Offers at the given prices; each instance runs as `behaviour(index)` says: 'report' after two looks, 'crash', or 'hang'. */
  constructor({ prices, behaviour, bucket }) {
    Object.assign(this, { behaviour, bucket });
    this.offers = prices.map((price, index) => ({ id: 100 + index, dph_total: price, cpu_cores_effective: 16, inet_up: 1000, inet_down: 1000 }));
    this.instances = new Map();
    this.destroyed = [];
  }

  async searchOffers() {
    return this.offers;
  }

  async createInstance(offerId, { onstart, label }) {
    const id = 9000 + this.instances.size;
    this.instances.set(id, { label, onstart, looks: 0, index: this.instances.size });
    return id;
  }

  async instance(id) {
    const machine = this.instances.get(id);
    if (!machine) return null;
    machine.looks++;
    const kind = this.behaviour(machine.index);
    if (kind === 'crash') return { actual_status: 'exited' };
    if (kind === 'report' && machine.looks >= 2) this.bucket.objects.set(`weave/fill-reports/${machine.label.replace('weave-', '')}.json`, new TextEncoder().encode(JSON.stringify({ chunks: 4000, seconds: 600, packSeconds: 400, mebibytesPerSecond: 1.7 })));
    return { actual_status: 'running' };
  }

  async destroy(id) {
    this.destroyed.push(id);
    this.instances.delete(id);
  }
}

class FillLauncherTest extends TestCase {
  static launcher({ prices, behaviour, machines, maxDollars = 5, maxHours = 1 }) {
    const bucket = { objects: new Map(), get: async (key) => bucket.objects.get(key) ?? null };
    const provider = new StandInProvider({ prices, behaviour, bucket });
    let clock = 0;
    const launcher = new FillLauncher({
      provider, bucket, prefix: 'weave/', plan: new FillPlan({ machines, chunksPerMachine: 4000, partition: 62 }), offerFilter: {},
      scriptFor: (slice) => `fill ${slice.writer} from ${slice.fillStart}`, maxDollars, maxHours, pollMs: 60_000,
      now: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {},
    });
    return { launcher, provider };
  }

  async run() {
    const tooDear = FillLauncherTest.launcher({ prices: [0.5, 0.6], behaviour: () => 'report', machines: 2, maxDollars: 1 });
    const refused = await tooDear.launcher.run().then(() => 'ran', (error) => error.message);
    this.report('a plan whose worst case passes the money cap rents nothing', /over the cap/.test(refused) && tooDear.provider.instances.size === 0, refused);

    const mixed = FillLauncherTest.launcher({ prices: [0.3, 0.1, 0.2, 0.9], behaviour: (index) => ['report', 'crash', 'hang'][index], machines: 3, maxDollars: 2 });
    const reports = await mixed.launcher.run();
    const states = reports.map((report) => report.state).join();
    this.report('the cheapest offers are rented, one per slice', [...mixed.launcher.machines].map((machine) => machine.offer.id).join() === '101,102,100');
    this.report('a machine is done when its report is in the bucket; one that crashed failed; one that hangs is stopped at the time cap', states === 'done,failed,stopped', states);
    this.report('every rented machine is destroyed', mixed.provider.destroyed.length === 3 && mixed.provider.instances.size === 0);
    this.report('the report is read back', reports[0].report?.chunks === 4000);

    const plan = new FillPlan({ machines: 4, chunksPerMachine: 1000, partition: 62 });
    this.report('slices start evenly across the partition, each with its own writer', plan.slices().map((slice) => `${slice.writer}@${slice.fillStart}`).join() === 'fill-0@0,fill-1@0.25,fill-2@0.5,fill-3@0.75');
    const script = FillMachineScript.build({ repoUrl: 'https://example.test/repo', ref: 'abc123', store: 's3://bucket/weave', address: 'A'.repeat(43), partition: 62, slice: plan.slices()[1], maxHours: 2, env: { AWS_SECRET_ACCESS_KEY: "se'cret" }, runBufferGib: 2 });
    this.report('the start script passes keys by environment, quoted, never as arguments', script.includes("export AWS_SECRET_ACCESS_KEY='se'\\''cret'") && !/miner\.mjs[^\n]*cret/.test(script));
    this.report('it fills its own slice under a time limit and destroys itself after', /timeout 7200 node apps\/node\/miner\.mjs .*--fill-start 0\.25 .*writer=fill-1/.test(script) && /DELETE .*CONTAINER_ID/.test(script));
    this.report('it fits Vast.ai\'s 4048-character limit', script.length < 4048, `${script.length} characters`);
    this.finish();
  }
}

await new FillLauncherTest().run();
