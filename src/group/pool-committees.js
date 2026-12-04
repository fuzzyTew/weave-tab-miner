// src/group/pool-committees.js — the pool's money spread over several committees (threshold
// keys) at once, as tBTC spreads deposits over many wallets: a committee that weakens hands its
// balance to a healthy one, and only it, so no one committee's loss is everyone's.
import { PoolSweep } from './pool-sweep.js';

export class PoolCommittees {
  /**
   * Rules over the log alone (PoolFormation's keys and their health), so every member
   * reaches the same answers and a contract could run them too:
   *   - The **mining key** is the newest key (PoolFormation.poolKey): rewards land there.
   *   - Every older key that is still **healthy** keeps what it holds: the pool's money
   *     stays spread over several committees, so one committee vanishing strands only its
   *     part. Payouts draw from whichever healthy key holds enough (payingKey, payment).
   *   - An older key **at risk** (no holder to spare, or one leaving) moves its balance to
   *     the healthiest key while it can still sign (sweepTarget), and a lost one waits for
   *     its holders to return, then does the same.
   *   - At most `maxCommittees` keys are kept holding money: past that the oldest healthy
   *     key also moves its balance on, so the pool does not scatter across keys no one
   *     watches any more.
   * `balanceOf(address)` (winston) is read from the chain by the caller.
   */
  constructor({ formation, maxCommittees = 4 }) {
    Object.assign(this, { formation, maxCommittees });
  }

  /** Each standing key with its health, oldest first: [{ key, readyHolders, threshold, state, … }]. */
  committees(logEvents) {
    return this.formation.keys(logEvents).map((key) => this.formation.health(logEvents, key));
  }

  /**
   * Where `key`'s balance should go now, or null to keep it: the healthiest other key (most
   * ready holders past its threshold, newest on ties), when `key` is an older key at risk,
   * lost, or past the maxCommittees newest; never to a key that is not healthy.
   */
  sweepTarget(logEvents, key) {
    const committees = this.committees(logEvents);
    const index = committees.findIndex((committee) => committee.key.formationId === key.formationId);
    if (index < 0 || index === committees.length - 1) return null; // the mining key keeps what it earns
    const committee = committees[index];
    const tooMany = committees.length - index > this.maxCommittees;
    if (committee.state === 'healthy' && !tooMany) return null;
    const healthy = committees.filter((other) => other !== committee && other.state === 'healthy');
    const spare = (other) => other.readyHolders - other.threshold;
    healthy.sort((left, right) => spare(right) - spare(left) || right.key.at - left.key.at);
    return healthy[0]?.key ?? null;
  }

  /** The sweep transaction (PoolSweep) moving `key`'s balance to its sweepTarget, or null. */
  sweepFor(logEvents, key, { balanceWinston, feeWinston, anchor }) {
    const target = this.sweepTarget(logEvents, key);
    return target ? PoolSweep.transaction({ formationId: key.formationId, toAddress: target.address, balanceWinston, feeWinston, anchor }) : null;
  }

  /**
   * Which key pays a withdrawal of `winston`: a healthy key holding at least that plus
   * `feeWinston` (balances: Map address -> winston), the one holding most; or null.
   */
  payingKey(logEvents, winston, balances, feeWinston = 0n) {
    const able = this.committees(logEvents).filter((committee) => committee.state === 'healthy' && (balances.get(committee.key.address) ?? 0n) >= BigInt(winston) + BigInt(feeWinston));
    able.sort((left, right) => Number((balances.get(right.key.address) ?? 0n) - (balances.get(left.key.address) ?? 0n)));
    return able[0]?.key ?? null;
  }

  /**
   * How a member's withdrawal of up to `winston` is paid: { key, winston } from payingKey
   * when one healthy key covers it all, else as much as the healthy key holding most can
   * pay after `feeWinston` (the member withdraws the rest later, from it or another); null
   * when no healthy key can pay anything.
   */
  payment(logEvents, winston, balances, feeWinston = 0n) {
    const whole = this.payingKey(logEvents, winston, balances, feeWinston);
    if (whole) return { key: whole, winston: BigInt(winston) };
    const richest = this.payingKey(logEvents, 1n, balances, feeWinston);
    if (!richest) return null;
    return { key: richest, winston: (balances.get(richest.address) ?? 0n) - BigInt(feeWinston) };
  }

  /** The pool's balance: every standing key's, summed (balances: Map address -> winston). */
  totalBalance(logEvents, balances) {
    return this.formation.keys(logEvents).reduce((total, key) => total + (balances.get(key.address) ?? 0n), 0n);
  }
}
