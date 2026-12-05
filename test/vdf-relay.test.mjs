// test/vdf-relay.test.mjs — VdfRelay over a memory mesh: a tab that reaches a VDF server shares
// its updates, a tab that reaches none mines on them through its VdfServerPool, fills a gap
// with a session asked of the sharing member, drops a member caught sending a bad step, and
// does not pass relayed steps on again. Time is the test's own clock, so it runs at once.
// Run: node test/vdf-relay.test.mjs
import { Bytes } from '../src/core/bytes.js';
import { VdfServerPool, VdfUpdate } from '../src/network/vdf-client.js';
import { VdfRelay } from '../src/network/vdf-relay.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { MemoryMeshHub } from '../src/peers/memory-mesh.js';
import { TestCase } from './test-case.mjs';

class VdfRelayTest extends TestCase {
  static encodeInt(value) {
    const bytes = Bytes.unsignedBigEndian(value);
    return Bytes.concat(new Uint8Array([bytes.length]), bytes);
  }

  /** A GET /vdf body (ar_serialize.erl format 2) whose newest step is `stepNumber`, holding `stepCount` steps. */
  static body(stepNumber, stepCount = 2) {
    const steps = Array.from({ length: stepCount }, (_, index) => new Uint8Array(32).fill((stepNumber - index) % 251));
    return Bytes.concat(
      new Uint8Array(48).fill(7), VdfRelayTest.encodeInt(1_134_000n), Bytes.fromBigInt(1200n, 8), new Uint8Array([0]),
      Bytes.fromBigInt(0n, 2), Bytes.fromBigInt(BigInt(stepNumber), 8), new Uint8Array(48).fill(9),
      VdfRelayTest.encodeInt(10n ** 12n), VdfRelayTest.encodeInt(10n ** 12n + 1n), Bytes.fromBigInt(BigInt(stepCount), 2), ...steps,
    );
  }

  /** A VdfServerClient stand-in whose server is at `server.step`. */
  static serverClient(server) {
    const update = (count) => ({ ...VdfUpdate.parse(VdfRelayTest.body(server.step, count)), body: VdfRelayTest.body(server.step, count) });
    return { serverUrl: 'http://server.test', latest: async () => update(2), session: async () => update(40), previousSession: async () => update(40) };
  }

  static settle() {
    return new Promise((resolve) => setTimeout(resolve, 5));
  }

  async run() {
    const hub = new MemoryMeshHub();
    const ids = ['reaches-server', 'blocked', 'liar'];
    const muxes = Object.fromEntries(ids.map((id) => [id, new ChannelMux({ mesh: hub.join(id) })]));
    let clock = 0;
    const server = { step: 1000 };
    const relays = {};
    const pools = {};
    for (const id of ids) {
      relays[id] = new VdfRelay({ channels: muxes[id], selfId: id, members: () => ids, now: () => clock, sessionBody: () => pools[id].serverSessionBody() });
    }
    pools['reaches-server'] = new VdfServerPool({ clients: [VdfRelayTest.serverClient(server)], relay: relays['reaches-server'] });
    pools.blocked = (await VdfServerPool.connect([], { relay: relays.blocked })).pool;
    pools.liar = new VdfServerPool({ clients: [], relay: relays.liar });
    this.report('with a relay, a tab whose servers all fail still gets a pool', pools.blocked !== null);
    relays.blocked.clients(); // listening from the start, as the page's pool is

    await pools['reaches-server'].poll(-1);
    await VdfRelayTest.settle();
    const first = await pools.blocked.poll(-1);
    this.report('the relay knows who relays to it, and that the server tab shares', relays.blocked.relayingMembers().has('reaches-server') && relays['reaches-server'].sharingNow && !relays.blocked.sharingNow);
    this.report('a blocked tab mines on the step a member relayed', first.newest.stepNumber === 1000 && first.newestFrom === 'relay:reaches-server');

    // The server moves on 30 steps; the blocked tab is behind, so it asks the member for the whole session.
    server.step = 1030;
    clock += 1000;
    await pools['reaches-server'].poll(1000);
    await VdfRelayTest.settle();
    const caughtUp = await pools.blocked.poll(1000);
    this.report('a gap is filled with the session asked of the relaying member', caughtUp.gapFilled && caughtUp.missing === 0 && caughtUp.fresh.length === 30, `${caughtUp.fresh.length} fresh, ${caughtUp.missing} missing`);

    // The blocked tab relays nothing on: its steps came from a member, not a server.
    let echoed = false;
    relays.liar.channel().onMessage(({ from }) => { if (relays.liar.transport.members[from] === 'blocked') echoed = true; });
    await pools.blocked.poll(1030);
    await VdfRelayTest.settle();
    this.report('relayed steps are not passed on again', !echoed);

    // A member sends a step far ahead; caught by a spot check, it is dropped and ignored.
    relays.liar.channel().send({ to: null, payload: { update: Bytes.toBase64Url(VdfRelayTest.body(5000)) } });
    await VdfRelayTest.settle();
    const lured = await pools.blocked.poll(1030);
    this.report('the newest step wins, whoever sent it', lured.newestFrom === 'relay:liar');
    pools.blocked.drop('relay:liar');
    relays.liar.channel().send({ to: null, payload: { update: Bytes.toBase64Url(VdfRelayTest.body(6000)) } });
    await VdfRelayTest.settle();
    const after = await pools.blocked.poll(1030);
    this.report('a dropped member is ignored from then on', after.newestFrom === 'relay:reaches-server' && relays.blocked.clients().every((client) => client.memberId !== 'liar'));

    // A member that goes quiet stops counting as a source.
    clock += 10_000;
    const quiet = await pools.blocked.poll(1030).then(() => 'answered', (error) => error.message);
    this.report('members quiet for longer than staleMs are not asked', /no VDF server answers, and no cloud member/.test(quiet), quiet);
    this.finish();
  }
}

await new VdfRelayTest().run();
