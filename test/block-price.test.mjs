// BlockPriceEstimate: the sums its lines claim, checked against hand arithmetic at the Dec 15 network figures.
import { BlockPriceEstimate } from '../src/mining/block-price.js';

class BlockPriceTest {
  static failures = 0;
  static report(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) BlockPriceTest.failures++;
  }

  static run() {
    const estimate = new BlockPriceEstimate({ diff: 115792088602127986024588872677052595474900245009822269499116210799011033495916n, weaveSize: 393381165703414 });
    this.report('0.95 confidence is about 3 expected waits', Math.abs(estimate.waits - 2.9957) < 1e-3, estimate.waits.toFixed(4));
    const { h1, h2 } = estimate.passChances;
    this.report('H1 passes 100× less often than H2', Math.abs(h2 / h1 - 100) < 1e-3 && h2 > 6.8e-9 && h2 < 6.9e-9, `${h2}`);

    const one = estimate.forHeld(3.6e12);
    const byHand = 1 / (320 * (h1 + (3.6e12 / 393381165703414) * h2)) / 86400; // solutions per step for one whole partition
    this.report('one partition waits as SolutionOdds says', Math.abs(one.expectedDays - byHand) / byHand < 1e-9, `${one.expectedDays.toFixed(1)} days`);
    this.report('the storage line is TB × rate × months', Math.abs(one.lines.storage - 3.6 * 6.95 * one.windowDays / 30) < 1e-6);
    this.report('reads within 3× stored are free', one.readsPerStoredMonth < 3 && one.lines.reads === 0, one.readsPerStoredMonth.toFixed(2));
    this.report('the total is the sum of its lines', Math.abs(one.total - Object.values(one.lines).reduce((sum, dollars) => sum + dollars, 0)) < 1e-9);

    const { best, rows } = estimate.cheapest();
    this.report('the cheapest row is no dearer than any other', rows.every((row) => row.total >= best.total), `${best.partitions} partitions, $${best.total.toFixed(0)}`);
    const whole = rows[rows.length - 1];
    this.report('holding the whole weave reads past the free egress and pays for it', whole.readsPerStoredMonth > 3 && whole.lines.reads > 0, `${whole.readsPerStoredMonth.toFixed(2)}×`);
    if (BlockPriceTest.failures) process.exit(1);
  }
}

BlockPriceTest.run();
