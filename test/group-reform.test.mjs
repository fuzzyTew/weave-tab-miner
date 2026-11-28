// test/group-reform.test.mjs — GroupReform's steps with key making stood in for (the real one,
// Cggmp24Engine.makeKeyShare, takes minutes of primes and proofs): after a proven attack the
// survivors make a key without the attacker, at the raised threshold, and each signs only a
// move of the balance to that key's address.
// Run: node test/group-reform.test.mjs
import { GroupMembership } from '../src/group/group-membership.js';
import { GroupReform } from '../src/group/group-reform.js';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { TestCase } from './test-case.mjs';

class GroupReformTest extends TestCase {
  async run() {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const membership = new GroupMembership({ checkEvidence: () => null, keyMembers: ids });
    ids.forEach((memberId) => membership.recordShares(memberId, 500));
    const made = [];
    const fakePublicKey = new Uint8Array(33).fill(2); // the new key every survivor would compute
    const reformFor = (memberId) => new GroupReform({
      membership, memberId,
      makeKeyShare: async (terms) => { made.push({ memberId, ...terms }); return `share of ${memberId}`; },
      publicKeyOf: () => fakePublicKey,
    });

    let early = 'made';
    await reformFor('a').makeNewKey().catch((error) => { early = error.message; });
    this.report('with no proven attack, nothing is re-formed', /nothing calls for re-forming/.test(early), early);

    membership.recordEvidence({ accused: 2 }); // member c, proven
    const attacker = await reformFor('c').makeNewKey();
    this.report('the attacker takes no part in the new key', attacker === null);
    const reform = reformFor('a');
    const result = await reform.makeNewKey();
    this.report('the survivors make it, 4 holders, at the raised threshold', result.members.join() === 'a,b,d,e' && made.at(-1).partyCount === 4 && made.at(-1).threshold === membership.thresholdFor(4) && made.at(-1).threshold >= 3, JSON.stringify(made.at(-1)));
    this.report('its address is SHA-256 of the new key', result.address === Bytes.toBase64Url(Sha256.hash(fakePublicKey)));

    const policy = reform.transferPolicy();
    const transfer = reform.transferFields({ balanceWinston: 5_000_000n, rewardWinston: 1000n, anchor: 'anchor' });
    this.report('the move to the new key is signed', (await policy(transfer)) === null && transfer.quantity === '4999000');
    this.report('a move anywhere else is refused', /may only go to the new key/.test(await policy({ ...transfer, target: 'x'.repeat(43) })));

    reform.finished();
    this.report('once moved, the new key is the group\'s, and other transactions go back to the usual policy', membership.keyMembers.join() === 'a,b,d,e' && !membership.reformNeeded && (await policy(transfer)) === 'this party signs no transactions');
    this.finish();
  }
}

await new GroupReformTest().run();
