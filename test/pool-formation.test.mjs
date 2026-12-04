// test/pool-formation.test.mjs — forming a cloud's pool key with nobody in charge: members
// with primes say they are ready, the lowest id proposes, the members named make the key
// over the session's channels (a stand-in engine that exchanges real messages: the real one
// takes minutes of primes, and is tested in threshold/cggmp24-wasm), and the pool key is
// theirs once all report one address. A healthy key does not change for later members; a key
// short of holders does, while it can still sign; a member that went away (or vanished while
// holding) is left out; one that says it is leaving is handed over. Time is scaled down.
import { Bytes } from '../src/core/bytes.js';
import { CloudLog } from '../src/group/cloud-log.js';
import { PoolFormation } from '../src/group/pool-formation.js';
import { PoolMember } from '../src/group/pool-member.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { MemoryMeshHub } from '../src/peers/memory-mesh.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { StandInEngine } from './stand-in-engine.mjs';
import { TestCase } from './test-case.mjs';

class PoolFormationTest extends TestCase {
  static pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async run() {
    let clock = 1_000_000;
    const now = () => clock;
    const formation = new PoolFormation({ readyFreshMs: 60_000, proposalFreshMs: 30_000, now });
    const hub = new MemoryMeshHub();
    const members = [];
    // Every event goes to every member's log, as the cloud's gossip carries it.
    const broadcast = async (event) => { for (const member of members) await member.log.add(event); };

    const addMember = (offering = true) => {
      const identity = Secp256k1Key.generate();
      const id = Bytes.toHex(identity.ownerBytes);
      const mux = new ChannelMux({ mesh: new AuthenticatedMesh({ mesh: hub.join(id), identity, isMember: () => true }) });
      const log = new CloudLog();
      for (const other of members) for (const { event } of other.log.events) log.add(event); // catches up
      let seq = 0;
      const keys = new Map();
      const member = { id, log, keys, offering };
      member.pool = new PoolMember({
        formation, log, memberId: id, offering, now,
        post: async (kind, data) => broadcast(await CloudLog.sign(identity, { seq: ++seq, kind, data, at: clock })),
        keys: { get: async (key) => keys.get(key), put: async (key, value) => keys.set(key, value) },
        makePrimes: async () => `primes of ${id.slice(0, 6)}`,
        makeKeyShare: ({ formationId, partyIndex, partyCount, members: ids }) => StandInEngine.makeKeyShare({ formationId, partyIndex, partyCount, transport: mux.transport(`pool/${formationId}`, ids) }),
        publicKeyOf: StandInEngine.publicKeyOf,
      });
      members.push(member);
      return member;
    };
    const stepAll = async () => {
      for (let round = 0; round < 4; round++) {
        for (const member of members) await member.pool.step();
        await PoolFormationTest.pause(20);
      }
    };

    const first = addMember();
    await stepAll();
    this.report('one ready member alone proposes nothing', !formation.activeProposal(first.log.events) && !first.pool.poolKey);

    const second = addMember();
    await stepAll();
    const key = second.pool.poolKey;
    this.report('two ready members form a key, any 2 signing, both reporting one address', key?.members.length === 2 && key.threshold === 2 && first.pool.poolKey?.address === key.address, key?.address);
    // Both may propose when they become ready together, and both runs may finish: the first key to finish stands.
    await stepAll();
    this.report('two proposals at once still leave one key standing', formation.keys(first.log.events).length === 1 && second.pool.poolKey?.address === key.address, `${formation.keys(first.log.events).length} keys`);
    this.report('each holder keeps its own share', Boolean(await first.pool.poolKeyShare()) && Boolean(await second.pool.poolKeyShare()));

    // A 2-of-2 key has no holder to spare: a third member ready grows it, once, into a 2 of 3.
    const third = addMember();
    clock += 1000; // a proposal made at the very moment a key finished would count as made before it
    await stepAll();
    await stepAll();
    const grown = third.pool.poolKey;
    this.report('a key with no holder to spare grows once a third member is ready', grown && grown.address !== key.address && grown.members.length === 3 && grown.threshold === 2 && formation.health(third.log.events)?.state === 'healthy', grown?.members.length);
    const follower = addMember(false);
    const fourth = addMember();
    clock += 1000;
    await stepAll();
    await stepAll();
    this.report('a healthy key is not re-made for members joining later, or only following', fourth.pool.poolKey?.address === grown.address && follower.pool.poolKey?.address === grown.address && !(await fourth.pool.poolKeyShare()));

    // The first member goes away without a word: its "ready" goes stale, and the 2 of 3 has none to spare.
    members.splice(members.indexOf(first), 1);
    // The rest keep saying "ready" as time passes (a step every 20 s), as open tabs do.
    for (let elapsed = 0; elapsed < 61_000; elapsed += 20_000) {
      clock += 20_000;
      await stepAll();
    }
    await stepAll();
    const reformed = third.pool.poolKey;
    this.report('when a key runs short of holders, the members still here make a new key while it can still sign the move', reformed && reformed.address !== grown.address && !reformed.members.includes(first.id) && reformed.members.includes(fourth.id), reformed?.members.map((id) => id.slice(0, 6)).join(', '));
    // A holder hands over and leaves: the members staying form a key without it, and it is done once no older key it holds keeps a balance.
    const leaver = reformed.members.includes(second.id) ? second : third;
    this.report('a holder is not handed over while it holds a share of the current key', !(await leaver.pool.handedOver(async () => 0n)));
    await leaver.pool.leave();
    clock += 1000;
    await stepAll();
    await stepAll();
    const afterLeaving = fourth.pool.poolKey;
    this.report('a holder handing over is left out of a new key, formed at once', afterLeaving && afterLeaving.address !== reformed.address && !afterLeaving.members.includes(leaver.id), afterLeaving?.members.length);
    this.report('it is handed over once the older keys it holds are empty, not before', (await leaver.pool.handedOver(async () => 0n)) && !(await leaver.pool.handedOver(async () => 5n)));
    this.report('and leaving is not held against it', !formation.isExcluded(leaver.id, fourth.log.events));
    this.report('the member that vanished while holding is chosen only after others for a while', formation.isExcluded(first.id, third.log.events) && !formation.isExcluded(third.id, third.log.events));

    // Two proposals made at once, both finished: the first to finish stands, the other is stale.
    const publicKey = (seed) => Bytes.toHex(StandInEngine.publicKeyOf(JSON.stringify({ formationId: seed })));
    const event = (author, at, kind, data) => ({ claims: { author, at, kind, data } });
    const race = [
      event('a', 10, 'propose', { formationId: 'f1', members: ['a', 'b'], threshold: 2 }),
      event('b', 10, 'propose', { formationId: 'f2', members: ['a', 'b'], threshold: 2 }),
      ...['a', 'b'].map((author) => event(author, 20, 'keymade', { formationId: 'f2', address: PoolFormation.addressOf(Bytes.fromHex(publicKey('f2'))), publicKey: publicKey('f2') })),
      ...['a', 'b'].map((author) => event(author, 25, 'keymade', { formationId: 'f1', address: PoolFormation.addressOf(Bytes.fromHex(publicKey('f1'))), publicKey: publicKey('f1') })),
    ];
    const standing = formation.keys(race);
    this.report('of two proposals made at once and both finished, only the first to finish stands', standing.length === 1 && standing[0].formationId === 'f2' && !formation.activeProposal(race));

    // Leaving with notice: a holder of a 2-of-3 key says "leaving"; the others form a key without it, and it is not held against it.
    const rules = new PoolFormation({ readyFreshMs: 1000, proposalFreshMs: 500, now: () => 5000 });
    const keyOf = (formationId, members, threshold, at) => [
      event(members[0], at - 5, 'propose', { formationId, members, threshold }),
      ...members.map((author) => event(author, at, 'keymade', { formationId, address: PoolFormation.addressOf(Bytes.fromHex(publicKey(formationId))), publicKey: publicKey(formationId) })),
    ];
    // Members present say "ready" every 400 ms (under the 1000 ms it lasts), from `from` until 4500.
    const ready = (authors, from) => authors.flatMap((author) => Array.from({ length: Math.floor((4500 - from) / 400) + 1 }, (_, index) => event(author, from + index * 400, 'ready', {})));
    const threeOfThem = [...ready(['a', 'b', 'c'], 10), ...keyOf('k1', ['a', 'b', 'c'], 2, 100), ...ready(['d'], 4500)];
    this.report('a key with every holder ready and one to spare is healthy, and nobody proposes', rules.health(threeOfThem).state === 'healthy' && !rules.proposalFrom('a', threeOfThem, new Map()));
    const cLeaves = [...threeOfThem, event('c', 4600, 'leaving', {})];
    this.report('a holder leaving puts the key at risk, and the members staying propose a key without it', rules.health(cLeaves).state === 'at risk' && rules.proposalFrom('a', cLeaves, new Map())?.members.join() === 'a,b,d');
    this.report('a holder that said it was leaving is not held to have vanished', !rules.isExcluded('c', [...cLeaves, ...keyOf('k2', ['a', 'b', 'd'], 2, 4700)]));
    const nobodyNew = [...ready(['a', 'b'], 10), ...ready(['c'], 4500 - 3000), ...keyOf('k1', ['a', 'b', 'c'], 2, 100)].filter(({ claims }) => claims.author !== 'c' || claims.at <= 3000);
    const allSlept = [...keyOf('k1', ['a', 'b', 'c'], 2, 100), ...['a', 'b', 'c'].map((author) => event(author, 4500, 'ready', {}))];
    this.report('if every holder vanished (laptops asleep), a committee still forms from them: exclusion only routes around when it can', ['a', 'b', 'c'].every((member) => rules.isExcluded(member, allSlept)) && rules.committee(allSlept, new Map())?.members.join() === 'a,b,c');
    const accusation = [...ready(['a', 'b', 'c', 'd'], 4000), event('b', 4400, 'audit', { share: 'a/17', problem: 'its hash does not match the data' })];
    this.report('a member accused of a made-up share is chosen last, by every member alike', rules.isExcluded('a', accusation) && !rules.isExcluded('b', accusation) && rules.readyMembers(accusation, new Map()).at(-1) === 'a');
    this.report('an accusation of one\'s own share counts for nothing', !rules.isExcluded('a', [...ready(['a'], 4000), event('a', 4400, 'audit', { share: 'a/1', problem: 'x' })]));
    this.report('a key at risk with no better committee to offer is left as it is (no churn)', rules.health(nobodyNew).state === 'at risk' && !rules.proposalFrom('a', nobodyNew, new Map()));

    // A founder: one member alone, offering to found, makes a key of its own; it is at risk (none to spare),
    // so a second and third member ready move the pool to a shared key.
    const founding = new PoolFormation({ readyFreshMs: 1000, proposalFreshMs: 500, now: () => 5000 });
    const alone = [event('f', 4900, 'ready', { founding: true })];
    this.report('one member alone offering to found is a committee of one, 1 of 1', founding.committee(alone, new Map())?.members.join() === 'f' && founding.committee(alone, new Map()).threshold === 1);
    this.report('one member alone not offering to found is not', founding.committee([event('f', 4900, 'ready', {})], new Map()) === null);
    const founded = [...alone, ...keyOf('kf', ['f'], 1, 4950)];
    const joined = [...founded, event('f', 4990, 'ready', { founding: true }), event('g', 4990, 'ready', {})];
    this.report('a founder key is at risk from the start, so a second member ready moves the pool to a shared key', founding.health(founded).state === 'at risk' && founding.proposalFrom('f', joined, new Map())?.members.join() === 'f,g');
    this.finish();
  }
}

await new PoolFormationTest().run();
