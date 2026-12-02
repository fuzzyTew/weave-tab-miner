// test/pool-ledger.test.mjs — PoolLedger: members earn their shares' expected value, draw pro
// rata from part of the balance, are paid in full when it covers them, cannot be marked paid
// by non-holders, withdrawing over and over never runs the balance dry, and a member gone
// quiet stays owed while its share of the pot pays active members early.
import { ConsensusConstants } from '../src/core/constants.js';
import { CloudShare } from '../src/group/cloud-share.js';
import { PoolLedger } from '../src/group/pool-ledger.js';
import { TestCase } from './test-case.mjs';

class PoolLedgerTest extends TestCase {
  /** A share claim worth `CloudShare.valueWinston` of it: an H1 hash at odds 1024 on a network where one hash in 2^20 wins. */
  static claim(address) {
    return { address, kind: 'H1', odds: 1024, networkDiff: String(ConsensusConstants.MAX_DIFF - ConsensusConstants.MAX_DIFF / 2n ** 20n), rewardWinston: '1000000000000' };
  }

  static event(author, seq, kind, data) {
    return { claims: { author, seq, at: seq, kind, data } };
  }

  async run() {
    const pool = 'P'.repeat(43);
    const value = CloudShare.valueWinston(PoolLedgerTest.claim(pool));
    const events = [
      ...[1, 2, 3].map((seq) => PoolLedgerTest.event('alice', seq, 'share', PoolLedgerTest.claim(pool))),
      PoolLedgerTest.event('bob', 4, 'share', PoolLedgerTest.claim(pool)),
      PoolLedgerTest.event('bob', 5, 'share', PoolLedgerTest.claim('X'.repeat(43))), // mined for another address
      PoolLedgerTest.event('alice', 6, 'wallet', { address: 'A'.repeat(43) }),
      PoolLedgerTest.event('alice', 7, 'wallet', { address: 'B'.repeat(43) }),
    ];
    const ledgerAt = (balanceWinston, extra = [], now = 100) => PoolLedger.fromLog([...events, ...extra], { countedAddresses: new Set([pool]), holderIds: new Set(['holder']), balanceWinston, now });
    const unit = BigInt(Math.floor(value));
    const short = ledgerAt(2n * unit); // payable: half, one share's worth, shared 3 : 1
    this.report('members earn their shares\' expected value; shares for other addresses do not count', short.unpaid('alice') === BigInt(Math.floor(3 * value)) && short.unpaid('bob') === unit, `${short.unpaid('alice')} and ${short.unpaid('bob')} winston (a share: ${value.toFixed(1)})`);
    const aliceShare = short.withdrawable('alice');
    const bobShare = short.withdrawable('bob');
    this.report('short of balance, members draw pro rata from half of it', aliceShare + bobShare <= unit && aliceShare > 2n * bobShare && bobShare > 0n, `${aliceShare} and ${bobShare} of ${unit}`);
    const plenty = ledgerAt(1000n * unit);
    this.report('with balance to spare, each may draw everything unpaid', plenty.withdrawable('alice') === plenty.unpaid('alice') && plenty.withdrawable('bob') === unit);
    this.report('the latest registered wallet is the payout wallet', short.walletOf('alice') === 'B'.repeat(43) && short.walletOf('bob') === null);

    const paid = ledgerAt(1000n * unit, [
      PoolLedgerTest.event('holder', 8, 'paid', { memberId: 'bob', winston: String(unit), transactionId: 't1' }),
      PoolLedgerTest.event('other-holder', 9, 'paid', { memberId: 'bob', winston: String(unit), transactionId: 't1' }), // not a holder
      PoolLedgerTest.event('holder', 10, 'paid', { memberId: 'bob', winston: String(unit), transactionId: 't1' }), // the same transaction again
      PoolLedgerTest.event('mallory', 11, 'paid', { memberId: 'alice', winston: String(3n * unit), transactionId: 't2' }), // not a holder
    ]);
    this.report('a holder\'s record of paying counts once; anyone else\'s does not count', paid.unpaid('bob') === 0n && paid.unpaid('alice') === BigInt(Math.floor(3 * value)));

    // Owed four shares' worth with two in the pool: everyone withdraws whatever they may, a hundred times over, with no new income.
    const drain = ledgerAt(2n * unit);
    let balance = drain.balanceWinston;
    for (let round = 0; round < 100; round++) {
      for (const member of ['alice', 'bob']) {
        drain.balanceWinston = balance;
        const amount = drain.withdrawable(member);
        if (amount > 0n) {
          drain.recordPaid({ memberId: member, winston: amount, transactionId: `round-${round}-${member}` });
          balance -= amount;
        }
      }
    }
    this.report('short of balance, withdrawing again and again never runs it dry', balance > 0n && drain.unpaidTotal > 0n, `${balance} winston left of ${2n * unit}, with ${drain.unpaidTotal} still owed`);

    // Carol mined six shares' worth, then closed her tab and forgot it; a week and a day later alice and bob are still mining.
    const week = PoolLedger.ACTIVE_WINDOW_MS;
    const later = week + 86_400_000;
    const carolShares = [1, 2, 3, 4, 5, 6].map((seq) => PoolLedgerTest.event('carol', seq, 'share', PoolLedgerTest.claim(pool)));
    const recent = [PoolLedgerTest.event('alice', later - 5, 'status', {}), PoolLedgerTest.event('bob', later - 5, 'status', {})];
    const quiet = ledgerAt(2n * unit, [...carolShares, ...recent], later);
    const awake = ledgerAt(2n * unit, carolShares, 100);
    this.report('a member gone quiet is still owed in full', quiet.unpaid('carol') === BigInt(Math.floor(6 * value)) && !quiet.isActive('carol') && quiet.isActive('alice'));
    this.report('meanwhile its share of the pot pays active members early', quiet.withdrawable('alice') > awake.withdrawable('alice') && quiet.withdrawable('bob') > awake.withdrawable('bob'), `alice ${awake.withdrawable('alice')} → ${quiet.withdrawable('alice')}`);
    // Carol asking again counts her claim beside the active ones: half the balance, shared by what each is owed.
    const carolOwed = quiet.unpaid('carol');
    const expected = (unit * carolOwed) / (carolOwed + quiet.unpaid('alice') + quiet.unpaid('bob'));
    this.report('when it returns it draws by the same rule as anyone', quiet.withdrawable('carol') === expected, `${quiet.withdrawable('carol')} winston, as ${expected}`);
    this.finish();
  }
}

await new PoolLedgerTest().run();
