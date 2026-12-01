// test/pool-formation.test.mjs — forming a cloud's pool key with nobody in charge: members
// with primes say they are ready, the lowest id proposes, the members named make the key
// over the session's channels (a stand-in engine that exchanges real messages: the real one
// takes minutes of primes, and is tested in threshold/cggmp24-wasm), and the pool key is
// theirs once all report one address. A later member does not make the key change; losing
// the holders does; a member that went away is left out. Time is scaled down.
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { CloudLog } from '../src/group/cloud-log.js';
import { PoolFormation } from '../src/group/pool-formation.js';
import { PoolMember } from '../src/group/pool-member.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { MemoryMeshHub } from '../src/peers/memory-mesh.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';

/** A key-making stand-in: each party sends its index to the others over the transport and waits to hear from all, as a real run's rounds do. */
class StandInEngine {
  static async makeKeyShare({ formationId, partyIndex, partyCount, transport }) {
    const heard = new Set([partyIndex]);
    const all = new Promise((resolve) => transport.onMessage(({ from }) => { heard.add(from); if (heard.size === partyCount) resolve(); }));
    for (let party = 0; party < partyCount; party++) if (party !== partyIndex) await transport.send({ to: party, payload: { partyIndex } });
    await Promise.race([all, new Promise((resolve, reject) => setTimeout(() => reject(new Error('a party did not answer')), 200))]);
    return JSON.stringify({ formationId, partyIndex });
  }

  /** The key every party of one formation finds: 33 bytes from the formation's id. */
  static publicKeyOf(share) {
    return Bytes.concat(new Uint8Array([2]), Sha256.hash(new TextEncoder().encode(JSON.parse(share).formationId)));
  }
}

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

    const follower = addMember(false);
    const third = addMember();
    await stepAll();
    this.report('a member joining later, or one only following, does not change the key', third.pool.poolKey?.address === key.address && follower.pool.poolKey?.address === key.address && !(await third.pool.poolKeyShare()));

    // The first member goes away: its "ready" goes stale, and the key's 2 of 2 cannot sign.
    members.splice(members.indexOf(first), 1);
    clock += 61_000;
    await stepAll();
    const reformed = third.pool.poolKey;
    this.report('when too few holders remain to sign, the members still here make a new key', reformed && reformed.address !== key.address && !reformed.members.includes(first.id) && reformed.members.includes(third.id), reformed?.members.map((id) => id.slice(0, 6)).join(', '));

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
    this.finish();
  }
}

await new PoolFormationTest().run();
