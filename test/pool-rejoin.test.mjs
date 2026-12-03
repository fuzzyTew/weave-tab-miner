// test/pool-rejoin.test.mjs — two groups a year apart in one cloud: group 1 mines and forms a key,
// then everyone leaves; a year later group 2, knowing nothing of it, forms its own; then group
// 1 comes back. Neither group's balance or record may be lost: the records join; group 2's
// 2-of-2 key, with no holder to spare, grows into one held by both groups; every share still
// counts; the older keys' holders keep their shares, and may move their balances to the
// current key and nowhere else (PoolSweep).
// Time is a counter; key making is the stand-in engine.
// Run: node test/pool-rejoin.test.mjs
import { Bytes } from '../src/core/bytes.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { CloudLog } from '../src/group/cloud-log.js';
import { PoolFormation } from '../src/group/pool-formation.js';
import { PoolLedger } from '../src/group/pool-ledger.js';
import { PoolMember } from '../src/group/pool-member.js';
import { PoolSigningService } from '../src/group/pool-signing.js';
import { PoolCommittees } from '../src/group/pool-committees.js';
import { PoolSweep } from '../src/group/pool-sweep.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { MemoryMeshHub } from '../src/peers/memory-mesh.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { StandInEngine } from './stand-in-engine.mjs';
import { TestCase } from './test-case.mjs';

class PoolRejoinTest extends TestCase {
  static YEAR_MS = 365 * 86_400_000;

  constructor() {
    super();
    this.clock = 1_000_000;
    this.formation = new PoolFormation({ readyFreshMs: 60_000, proposalFreshMs: 30_000, now: () => this.clock });
    this.hub = new MemoryMeshHub();
    this.present = []; // members whose tabs are open: each event reaches every present member's log
  }

  static pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** A share claim for `address`, as a member mining for it posts one. */
  static claim(address) {
    return { address, kind: 'H1', odds: 1024, networkDiff: String(ConsensusConstants.MAX_DIFF - ConsensusConstants.MAX_DIFF / 2n ** 20n), rewardWinston: '1000000000000' };
  }

  async broadcast(event) {
    for (const member of this.present) await member.log.add(event);
  }

  /** A member with its own log and secrets, present from now on, knowing what the present members' logs hold. */
  addMember() {
    const identity = Secp256k1Key.generate();
    const id = Bytes.toHex(identity.ownerBytes);
    const mux = new ChannelMux({ mesh: new AuthenticatedMesh({ mesh: this.hub.join(id), identity, isMember: () => true }) });
    const log = new CloudLog();
    for (const other of this.present) for (const { event } of other.log.events) log.add(event);
    let seq = 0;
    const keys = new Map();
    const member = { id, log, keys, post: async (kind, data) => this.broadcast(await CloudLog.sign(identity, { seq: ++seq, kind, data, at: this.clock })) };
    member.pool = new PoolMember({
      formation: this.formation, log, memberId: id, now: () => this.clock, post: member.post,
      keys: { get: async (key) => keys.get(key), put: async (key, value) => keys.set(key, value) },
      makePrimes: async () => `primes of ${id.slice(0, 6)}`,
      makeKeyShare: ({ formationId, partyIndex, partyCount, members: ids }) => StandInEngine.makeKeyShare({ formationId, partyIndex, partyCount, transport: mux.transport(`pool/${formationId}`, ids) }),
      publicKeyOf: StandInEngine.publicKeyOf,
    });
    this.present.push(member);
    return member;
  }

  async stepAll() {
    for (let round = 0; round < 4; round++) {
      for (const member of this.present) await member.pool.step();
      await PoolRejoinTest.pause(20);
    }
  }

  async run() {
    // Group 1 forms a key, mines a share each for it, and leaves.
    const groupOne = [this.addMember(), this.addMember()];
    await this.stepAll();
    const oldKey = groupOne[0].pool.poolKey;
    for (const member of groupOne) await member.post('share', PoolRejoinTest.claim(oldKey.address));
    this.present = [];

    // A year later group 2 starts the same cloud afresh, with none of group 1's record.
    this.clock += PoolRejoinTest.YEAR_MS;
    const groupTwo = [this.addMember(), this.addMember()];
    await this.stepAll();
    const newKey = groupTwo[0].pool.poolKey;
    for (const member of groupTwo) await member.post('share', PoolRejoinTest.claim(newKey.address));
    this.report('group 2, knowing nothing of group 1, forms its own key', newKey && newKey.address !== oldKey.address && !newKey.members.some((id) => groupOne.some((member) => member.id === id)));

    // Group 1 comes back: the records join, every event to every log, as gossip carries them.
    this.clock += 60_000;
    const everyone = [...groupOne, ...groupTwo];
    const all = everyone.flatMap((member) => member.log.events.map(({ event }) => event));
    for (const member of everyone) for (const event of all) await member.log.add(event);
    this.present = everyone;
    await this.stepAll();
    this.clock += 1000;
    await this.stepAll();
    await this.stepAll();
    const keysSeen = everyone.map((member) => this.formation.keys(member.log.events).map((key) => key.address).join());
    const joinedKey = groupOne[0].pool.poolKey;
    this.report('the records join: every member sees both groups\' keys, the older first', keysSeen.every((seen) => seen === keysSeen[0] && seen.startsWith(`${oldKey.address},${newKey.address}`)), keysSeen[0]);
    this.report('group 2\'s key, with no holder to spare, grows into one held by both groups, the pool\'s for everyone',
      // Which members it names depends on whose "ready" the proposer had heard; it names some of each group.
      joinedKey && joinedKey.address !== newKey.address && everyone.every((member) => member.pool.poolKey?.address === joinedKey.address)
        && groupOne.some((member) => joinedKey.members.includes(member.id)) && groupTwo.some((member) => joinedKey.members.includes(member.id)), joinedKey?.members.length);
    this.report('the older keys\' holders still keep their shares of them', (await Promise.all([...groupOne.map((member) => member.keys.get(`share/${oldKey.formationId}`)), ...groupTwo.map((member) => member.keys.get(`share/${newKey.formationId}`))])).every(Boolean));

    const ledger = PoolLedger.fromLog(groupOne[0].log.events, { countedAddresses: new Set(this.formation.keys(groupOne[0].log.events).map((key) => key.address)), holderIds: new Set(), now: this.clock });
    this.report('both groups\' shares still count, at every member', everyone.every((member) => ledger.unpaid(member.id) > 0n), everyone.map((member) => ledger.unpaid(member.id)).join(', '));

    // Group 1's holders move the old key's balance to the current key, and nowhere else.
    const committees = new PoolCommittees({ formation: this.formation, maxCommittees: 1 });
    const sweep = new PoolSweep({ targetFor: (formationId) => committees.sweepTarget(groupOne[0].log.events, this.formation.keys(groupOne[0].log.events).find((key) => key.formationId === formationId))?.address });
    const balance = 5n * 10n ** 12n;
    const toCurrent = PoolSweep.transaction({ formationId: oldKey.formationId, toAddress: joinedKey.address, balanceWinston: balance, feeWinston: 10n ** 7n, anchor: Bytes.toBase64Url(new Uint8Array(48)) });
    this.report('a sweep of the old key\'s balance to the current key is signed', (await sweep.check(toCurrent)) === null && BigInt(toCurrent.quantity) === balance - 10n ** 7n && PoolSweep.formationOf(toCurrent) === oldKey.formationId);
    const elsewhere = PoolSweep.transaction({ formationId: oldKey.formationId, toAddress: 'Z'.repeat(43), balanceWinston: balance, feeWinston: 10n ** 7n, anchor: toCurrent.last_tx });
    this.report('a sweep anywhere else is refused', /goes only where this holder/.test(await sweep.check(elsewhere)));
    const withdrawal = PoolLedger.withdrawalTransaction({ memberId: groupOne[0].id, wallet: 'W'.repeat(43), winston: 10n ** 9n, anchor: toCurrent.last_tx, rewardWinston: 10n ** 7n });
    this.report('an older key signs nothing but a sweep', /only moves its balance on/.test(await sweep.check(withdrawal)));
    this.report('a sweep the fee would eat is not drawn up', PoolSweep.transaction({ formationId: oldKey.formationId, toAddress: joinedKey.address, balanceWinston: 5n, feeWinston: 10n, anchor: toCurrent.last_tx }) === null);
    const holders = oldKey.members;
    this.report('one holder starts it: the lowest id online', PoolSweep.initiator(holders, () => true) === [...holders].sort()[0] && PoolSweep.initiator(holders, (id) => id === holders[1]) === holders[1] && PoolSweep.initiator(holders, () => false) === null);

    // Signed, a sweep pays no member, so no one is recorded paid; a withdrawal is.
    const paid = [];
    const service = new PoolSigningService({
      party: { signTransaction: async (transaction) => ({ ...transaction, id: `signed-${paid.length}` }) },
      selfId: holders[0], members: holders, threshold: 2, channels: null, onPaid: async (record) => paid.push(record),
    });
    await service.signTransaction(toCurrent);
    this.report('a signed sweep records no one paid', paid.length === 0);
    await service.signTransaction(withdrawal);
    this.report('a signed withdrawal records its member paid', paid.length === 1 && paid[0].memberId === groupOne[0].id);
    this.finish();
  }
}

await new PoolRejoinTest().run();
