// test/fill-cost-plan.test.mjs — FillCostPlan: cheapest per TB first, each machine once, until the deadline is met.
import { FillCostPlan } from '../apps/node/fill-cost-plan.mjs';
import { FillThroughputModel } from '../apps/node/fill-throughput.mjs';

class FillCostPlanTest {
  static failures = 0;
  static report(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) FillCostPlanTest.failures++;
  }

  static run() {
    const chunk = FillThroughputModel.CHUNK_BYTES;
    const model = new FillThroughputModel({ startupSeconds: 0 });
    // France measured at 128 chunks/s (32 MiB/s); the other two never measured.
    model.observe({ offer: { host_id: 1, geolocation: 'France, FR' }, chunks: 12000, seconds: 100, steadyChunksPerSecond: 128 });
    const offers = [
      { id: 1, machine_id: 11, host_id: 1, geolocation: 'France, FR', dph_total: 0.04, cpu_cores_effective: 12, cpu_ram: 32000, inet_down: 900 },
      { id: 2, machine_id: 11, host_id: 1, geolocation: 'France, FR', dph_total: 0.04, cpu_cores_effective: 12, cpu_ram: 32000, inet_down: 900 }, // the same machine listed twice
      { id: 3, machine_id: 12, host_id: 2, geolocation: 'Korea, KR', dph_total: 0.04, cpu_cores_effective: 12, cpu_ram: 32000, inet_down: 700 },
      { id: 4, machine_id: 13, host_id: 3, geolocation: 'Spain, ES', dph_total: 0.30, cpu_cores_effective: 12, cpu_ram: 32000, inet_down: 900 },
    ];
    const franceBytesPerSecond = model.estimateFor(offers[0]).expected * chunk;
    // A target the French machine fills alone in an hour.
    const alone = new FillCostPlan({ model, targetBytes: franceBytesPerSecond * 3600, deadlineHours: 1 }).plan(offers).expected;
    this.report('the cheapest per TB alone, when it meets the deadline', alone.machines === 1 && Math.abs(alone.dollars - 0.04) < 1e-9 && alone.measuredShare === 1, JSON.stringify(alone));
    const tight = new FillCostPlan({ model, targetBytes: franceBytesPerSecond * 3600 * 1.3, deadlineHours: 1 }).plan(offers);
    this.report('a tighter deadline adds the next cheapest, and a machine listed twice counts once', tight.expected.machines === 2 && tight.expected.offersThere === 3 && tight.expected.meetsDeadline);
    this.report('unmeasured machines giving half cost more or need more machines', tight.ifUnmeasuredDeliver.dollars >= tight.expected.dollars, `${tight.expected.dollars.toFixed(3)} vs ${tight.ifUnmeasuredDeliver.dollars.toFixed(3)}`);
    const impossible = new FillCostPlan({ model, targetBytes: 1e15, deadlineHours: 1 }).plan(offers).expected;
    this.report('a deadline no set of machines meets is said so, with every machine taken', !impossible.meetsDeadline && impossible.machines === 3);
    if (FillCostPlanTest.failures) process.exit(1);
  }
}

FillCostPlanTest.run();
