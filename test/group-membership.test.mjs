// test/group-membership.test.mjs — GroupMembership's rules, on a made-up clock: unproven
// accusations change nothing, a proven attacker is out for good, and each proven attack
// raises the history a newcomer needs and the next key's threshold, relaxing with time.
// Run: node test/group-membership.test.mjs
import { GroupMembership } from '../src/group/group-membership.js';
import { TestCase } from './test-case.mjs';

class GroupMembershipTest extends TestCase {
  static DAY_MS = 86_400_000;

  run() {
    let clock = 0;
    const options = { checkEvidence: (evidence) => (evidence.proves ? null : 'it proves nothing'), now: () => clock };
    const ids = Array.from({ length: 10 }, (_, index) => `member-${index}`);
    const membership = new GroupMembership({ ...options, keyMembers: ids });
    ids.forEach((memberId) => membership.recordShares(memberId, 150));
    membership.recordShares('newcomer', 150);

    this.report('with no attacks, 100 shares of history hold a seat, and 10 holders need 6 to sign', membership.historyNeeded() === 100 && membership.thresholdFor(10) === 6);
    this.report('a false accusation is refused and changes nothing', membership.recordEvidence({ proves: false, accused: 3 }) === 'it proves nothing' && !membership.reformNeeded && membership.mayHoldShare('member-3'));

    this.report('proven evidence is accepted', membership.recordEvidence({ proves: true, accused: 3 }) === null);
    this.report('the attacker is out, and re-forming is called for', !membership.mayHoldShare('member-3') && membership.reformNeeded && !membership.nextKeyMembers().includes('member-3'));
    let rejoin = 'joined';
    try {
      membership.join('member-3');
    } catch (error) {
      rejoin = error.message;
    }
    this.report('it cannot rejoin', /cannot rejoin/.test(rejoin), rejoin);
    this.report('the history a newcomer needs doubles', membership.historyNeeded() === 200 && !membership.mayHoldShare('newcomer'));
    this.report('the same evidence again counts once', membership.recordEvidence({ proves: true, accused: 3 }) === null && membership.attacks.length === 1);

    membership.recordEvidence({ proves: true, accused: 5 });
    this.report('a second attack doubles it again, and raises the threshold to 7 of 10', membership.historyNeeded() === 400 && membership.thresholdFor(10) === 7, `${membership.historyNeeded()}, ${membership.thresholdFor(10)}`);

    membership.recordSilence('member-0');
    const order = membership.signerOrder();
    this.report('signers are tried reliable first, attackers never', !order.includes(3) && !order.includes(5) && order.at(-1) === 0, order.join());

    clock += 60 * GroupMembershipTest.DAY_MS;
    this.report('two quiet half-lives later, the bar relaxes, but not to where it started', membership.historyNeeded() === Math.ceil(100 * 2 ** 0.5), String(membership.historyNeeded()));

    const restored = GroupMembership.fromSnapshot(JSON.parse(JSON.stringify(membership.snapshot())), options);
    this.report('a snapshot restores the same terms', restored.historyNeeded() === membership.historyNeeded() && !restored.mayHoldShare('member-5') && restored.signerOrder().join() === order.join());
    this.finish();
  }
}

new GroupMembershipTest().run();
