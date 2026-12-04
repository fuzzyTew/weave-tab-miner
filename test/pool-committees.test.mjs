// test/pool-committees.test.mjs — the pool's money over several committees: healthy older keys
// keep theirs (spread, so one committee's loss is not everyone's); one at risk moves its balance
// to the healthiest key, never to one that is not healthy; past maxCommittees the oldest moves
// on; payouts come from a healthy key holding enough. Events are made directly; time is a counter.
// Run: node test/pool-committees.test.mjs
import { Bytes } from '../src/core/bytes.js';
import { PoolCommittees } from '../src/group/pool-committees.js';
import { PoolFormation } from '../src/group/pool-formation.js';
import { PoolSweep } from '../src/group/pool-sweep.js';
import { StandInEngine } from './stand-in-engine.mjs';
import { TestCase } from './test-case.mjs';

class PoolCommitteesTest extends TestCase {
  static NOW = 5000;

  static event(author, at, kind, data) {
    return { claims: { author, at, kind, data } };
  }

  /** A key formed by `members` at `at` (a proposal just before, then each one's keymade). */
  static key(formationId, members, threshold, at) {
    const publicKey = Bytes.toHex(StandInEngine.publicKeyOf(JSON.stringify({ formationId })));
    return [
      PoolCommitteesTest.event(members[0], at - 5, 'propose', { formationId, members, threshold }),
      ...members.map((author) => PoolCommitteesTest.event(author, at, 'keymade', { formationId, address: PoolFormation.addressOf(Bytes.fromHex(publicKey)), publicKey })),
    ];
  }

  /** Members present say "ready" every 400 ms (it lasts 1000) from `from` to NOW. */
  static ready(authors, from = 0) {
    return authors.flatMap((author) => Array.from({ length: Math.floor((PoolCommitteesTest.NOW - from) / 400) + 1 }, (_, index) => PoolCommitteesTest.event(author, from + index * 400, 'ready', {})));
  }

  run() {
    const formation = new PoolFormation({ readyFreshMs: 1000, proposalFreshMs: 500, now: () => PoolCommitteesTest.NOW });
    const committees = new PoolCommittees({ formation, maxCommittees: 3 });
    const { key, ready } = PoolCommitteesTest;
    // Three committees, oldest first: a b c, then d e f, then g h i (the mining key).
    const formed = [...key('k1', ['a', 'b', 'c'], 2, 100), ...key('k2', ['d', 'e', 'f'], 2, 200), ...key('k3', ['g', 'h', 'i'], 2, 300)];
    const keys = (events) => formation.keys(events);
    const all = [...formed, ...ready(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'])];
    const [k1, k2, k3] = keys(all);
    this.report('three committees stand, the newest mining', keys(all).length === 3 && formation.poolKey(all).formationId === 'k3');
    this.report('healthy older keys keep their balance: the money stays spread', committees.sweepTarget(all, k1) === null && committees.sweepTarget(all, k2) === null && committees.sweepTarget(all, k3) === null);

    // c and f go quiet: k1 and k2 are at risk (2 of 3 ready, none to spare); k3 is the only healthy key.
    const twoWeak = [...formed, ...ready(['a', 'b', 'd', 'e', 'g', 'h', 'i']), ...ready(['c', 'f'], 0).filter(({ claims }) => claims.at < 1000)];
    this.report('an older key at risk moves its balance to the healthiest key', committees.sweepTarget(twoWeak, k1)?.formationId === 'k3' && committees.sweepTarget(twoWeak, k2)?.formationId === 'k3');
    const sweep = committees.sweepFor(twoWeak, k1, { balanceWinston: 1000n, feeWinston: 10n, anchor: 'A'.repeat(64) });
    this.report('its sweep goes there, tagged with the key it empties', sweep?.target === k3.address && BigInt(sweep.quantity) === 990n && PoolSweep.formationOf(sweep) === 'k1');

    // Every key weak: nowhere healthy to go, so nothing moves (money never goes to a key that is not healthy).
    const allWeak = [...formed, ...ready(['a', 'b', 'd', 'e', 'g', 'h'])];
    this.report('with no healthy key, nothing moves', committees.sweepTarget(allWeak, k1) === null);

    // A fourth committee: past maxCommittees (3), the oldest healthy key moves on.
    const four = [...formed, ...key('k4', ['j', 'k', 'l'], 2, 400), ...ready(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'])];
    const target = committees.sweepTarget(four, keys(four)[0]);
    this.report('past maxCommittees the oldest key moves its balance on, to a healthy key', target && target.formationId !== 'k1' && committees.sweepTarget(four, keys(four)[1]) === null);

    // Payouts: a healthy key holding enough, the one holding most.
    const balances = new Map([[k1.address, 50n], [k2.address, 500n], [k3.address, 300n]]);
    this.report('a payout comes from the healthy key holding most that can cover it', committees.payingKey(all, 200n, balances, 10n)?.formationId === 'k2' && committees.payingKey(twoWeak, 200n, balances, 10n)?.formationId === 'k3' && committees.payingKey(all, 600n, balances) === null);
    const whole = committees.payment(all, 200n, balances, 10n);
    const partial = committees.payment(all, 600n, balances, 10n);
    this.report('a payment one key covers is paid whole from it', whole?.key.formationId === 'k2' && whole.winston === 200n);
    this.report('a payment no key covers is paid in part, from the key holding most, less its fee', partial?.key.formationId === 'k2' && partial.winston === 490n);
    this.report('no healthy key with money: no payment', committees.payment(all, 200n, new Map()) === null);
    this.report('the pool\'s balance is every key\'s together', committees.totalBalance(all, balances) === 850n);
    this.finish();
  }
}

new PoolCommitteesTest().run();
