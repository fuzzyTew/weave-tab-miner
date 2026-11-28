// test/share-ledger.test.mjs — ShareLedger over a simulated group: two members, one with twice
// the storage, finding shares; each share is a block one time in sharesPerBlock, its reward
// released some shares later (Arweave locks rewards for about 30 days). The money must add
// up; a float sized by floatNeeded must pay shares at once while its fee repays the loan;
// a float too small must leave shares waiting, not go below zero; pay must follow work.
// Run: node test/share-ledger.test.mjs
import { ShareLedger } from '../src/group/share-ledger.js';
import { TestCase } from './test-case.mjs';

class SeededRandom {
  /**
   * mulberry32, a tiny seeded generator: Math.random cannot be seeded, and a test whose
   * numbers change every run could pass once and fail the next.
   */
  constructor(seed) {
    this.state = seed >>> 0;
  }

  next() {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let value = this.state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  }
}

class ShareLedgerTest extends TestCase {
  static REWARD = 1_000_000_000_000n; // one AR, in winston
  static SHARES_PER_BLOCK = 100;

  /** Runs `shareCount` shares; `lockShares` shares pass between a block and its reward's release. */
  static simulate({ loanWinston, shareCount, lockShares, seed }) {
    const random = new SeededRandom(seed);
    const ledger = new ShareLedger({ expectedRewardWinston: ShareLedgerTest.REWARD, sharesPerBlock: ShareLedgerTest.SHARES_PER_BLOCK, loanWinston });
    let paidAtOnce = 0;
    let waited = 0;
    const locked = []; // share index at which each found block's reward is released
    let released = 0n;
    let firstShareOwed = null;
    for (let index = 0; index < shareCount; index++) {
      const owedBefore = ledger.owedTotal;
      ledger.recordShare(random.next() < 2 / 3 ? 'large' : 'small');
      if (ledger.owedTotal === owedBefore) paidAtOnce++;
      else waited++;
      if (index === 0) firstShareOwed = ledger.owedTotal;
      if (random.next() < 1 / ShareLedgerTest.SHARES_PER_BLOCK) {
        locked.push(index + lockShares);
        ledger.rewardFound(ShareLedgerTest.REWARD);
      }
      while (locked.length && locked[0] <= index) {
        locked.shift();
        ledger.rewardReleased(ShareLedgerTest.REWARD);
        released += ShareLedgerTest.REWARD;
      }
    }
    const paid = [...ledger.paid.values()].reduce((total, winston) => total + winston, 0n);
    return { ledger, released, paid, firstShareOwed, paidAtOnceShare: paidAtOnce / shareCount, waited };
  }

  run() {
    const { REWARD, SHARES_PER_BLOCK } = ShareLedgerTest;
    const lockBlocks = 3;
    const floatBlocks = Math.ceil(ShareLedger.floatNeeded({ expectedLockBlocks: lockBlocks, feeShare: 0.02 }));
    const loan = BigInt(floatBlocks) * REWARD;
    const run = ShareLedgerTest.simulate({ loanWinston: loan, shareCount: 200_000, lockShares: lockBlocks * SHARES_PER_BLOCK, seed: 7 });
    const { ledger, released, paid } = run;
    const repaid = loan - ledger.loanOutstanding;
    this.report('every winston is accounted for: paid + balance + loan repaid = loan + rewards released', paid + ledger.balance + repaid === loan + released);
    this.report('the balance never goes below zero', ledger.balance >= 0n);
    this.report(`a float sized by floatNeeded (${floatBlocks} rewards) pays shares at once`, run.firstShareOwed === 0n && run.paidAtOnceShare > 0.99, `${(run.paidAtOnceShare * 100).toFixed(2)}%`);
    this.report('while its fee repays part of the loan, out of surplus only', repaid > 0n && ledger.loanOutstanding > 0n, `${(Number(repaid) / Number(loan) * 100).toFixed(0)}% repaid`);
    const ratio = Number(ledger.paid.get('large')) / Number(ledger.paid.get('small'));
    this.report('twice the storage, about twice the pay', Math.abs(ratio - 2) < 0.1, ratio.toFixed(3));

    const small = ShareLedgerTest.simulate({ loanWinston: REWARD, shareCount: 50_000, lockShares: lockBlocks * SHARES_PER_BLOCK, seed: 11 });
    const smallRepaid = REWARD - small.ledger.loanOutstanding;
    this.report('a one-reward float leaves some shares waiting, yet the books still balance', small.waited > 0 && small.paid + small.ledger.balance + smallRepaid === REWARD + small.released, `${(small.paidAtOnceShare * 100).toFixed(1)}% paid at once`);

    const unfunded = ShareLedgerTest.simulate({ loanWinston: 0n, shareCount: 1000, lockShares: 300, seed: 7 });
    this.report('without a loan, the first share waits', unfunded.firstShareOwed === unfunded.ledger.sharePay);

    const options = { expectedRewardWinston: REWARD, sharesPerBlock: ShareLedgerTest.SHARES_PER_BLOCK, loanWinston: loan };
    const restored = ShareLedger.fromSnapshot(JSON.parse(JSON.stringify(ledger.snapshot())), options);
    this.report('a snapshot restores the same books', restored.balance === ledger.balance && restored.owedTotal === ledger.owedTotal && restored.paid.get('large') === ledger.paid.get('large'));
    this.finish();
  }
}

new ShareLedgerTest().run();
