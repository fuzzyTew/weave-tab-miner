// test/mine-plan.test.mjs — MinePlan picks the cheapest whole number of partitions on given offers and network figures,
// and its approval sheet and RunWatch plan agree with the parts it is built from.
import { MinePlan } from '../apps/node/mine-plan.mjs';
import { FillThroughputModel } from '../apps/node/fill-throughput.mjs';
import { TestCase } from './test-case.mjs';

class MinePlanTest extends TestCase {
  async run() {
    const model = new FillThroughputModel({ startupSeconds: 0 });
    // Fifty machines measured at 100 chunks/s (25 MiB/s) for $0.04/h: $0.44/TB.
    const offers = Array.from({ length: 50 }, (_, index) => ({ id: index, machine_id: index, host_id: index, geolocation: 'Germany, DE', dph_total: 0.04, cpu_cores_effective: 12, cpu_ram: 32000, inet_down: 900 }));
    for (const offer of offers) model.observe({ offer, chunks: 12000, seconds: 120, steadyChunksPerSecond: 100 });
    const network = { diff: 115792088602127986024588872677052595474900245009822269499116210799011033495916n, weaveSize: 393381165703414, blockSeconds: 146, height: 2062835 };
    const planner = new MinePlan({ network, offers, model, fillDays: 3 });
    const best = planner.cheapest();
    const neighbours = [best.partitions - 1, best.partitions + 1].filter((partitions) => partitions >= 1).map((partitions) => planner.forPartitions(partitions));
    this.report('the cheapest is no dearer than its neighbours', neighbours.every((plan) => !plan.fill.meetsDeadline || plan.estimate.total >= best.estimate.total), `${best.partitions} partitions, $${best.estimate.total.toFixed(2)}`);
    this.report('its fill price is the market plan\'s', Math.abs(best.estimate.lines.fill - best.fill.dollarsPerTb * best.estimate.heldTb) < 1e-6 && best.fill.measuredShare === 1);
    const watch = MinePlan.watchPlan(best);
    this.report('the RunWatch plan is the machines together and the total', Math.abs(watch.chunksPerSecond - best.fill.machines * 100) <= best.fill.machines && watch.dollars === best.estimate.total, JSON.stringify(watch));
    const sheet = planner.sheet(best);
    this.report('the sheet names holding, machines, cost and stops', sheet.some((line) => line.startsWith(`hold ${best.partitions} partitions`)) && sheet.some((line) => /fill with \d+ machines/.test(line)) && sheet.some((line) => /total\s+\$/.test(line)) && sheet.some((line) => /stop if spending passes/.test(line)), sheet.join('\n'));
    const tooFew = new MinePlan({ network, offers: offers.slice(0, 1), model, fillDays: 0.01 });
    this.report('with no fill that meets the deadline, the sheet says so', tooFew.cheapest() === null && /no number of partitions/.test(tooFew.sheet()[0]));
    this.finish();
  }
}

new MinePlanTest().run();
