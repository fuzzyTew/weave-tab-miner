// test/peers.test.mjs — the peers layer in memory: AuthenticatedMesh takes members' signed
// messages and drops forgeries, replays, outsiders and passed-on protocol messages;
// ChannelMux numbers parties and keeps early messages; and three members sign a localnet
// block with the group key over authenticated channels, as they would between devices.
// Run: node test/peers.test.mjs [fixtures directory]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { Bytes } from '../src/core/bytes.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { FallbackMesh } from '../src/peers/fallback-mesh.js';
import { MemoryMeshHub } from '../src/peers/memory-mesh.js';
import { PresignatureStore } from '../src/threshold/presignature-store.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';
import { ThresholdFixtures } from './threshold-fixtures.mjs';

class PeersTest extends TestCase {
  static settle() {
    return new Promise((resolve) => setTimeout(resolve, 20));
  }

  /** Three members on one memory hub, each with an AuthenticatedMesh trusting the three. */
  static members() {
    const keys = [0, 1, 2].map(() => Secp256k1Key.generate());
    const ids = keys.map((key) => Bytes.toHex(key.ownerBytes));
    const hub = new MemoryMeshHub();
    const raw = ids.map((id) => hub.join(id));
    const meshes = keys.map((identity, index) => new AuthenticatedMesh({ mesh: raw[index], identity, isMember: (memberId) => ids.includes(memberId) }));
    return { keys, ids, hub, raw, meshes };
  }

  async run() {
    const { ids, hub, raw, meshes } = PeersTest.members();
    const heard = [];
    meshes[1].onMessage((message) => heard.push(message));
    let captured = null;
    raw[1].onMessage(({ message }) => { captured ??= message; });

    await meshes[0].send(ids[1], { hello: 'b' });
    await PeersTest.settle();
    this.report('a member\'s signed message arrives, named by its sender', heard.length === 1 && heard[0].from === ids[0] && heard[0].message.hello === 'b');

    raw[0].send(ids[1], captured);
    await PeersTest.settle();
    this.report('the same envelope played again is dropped', heard.length === 1 && /replay/.test(meshes[1].rejected.at(-1)?.reason));

    const claims = JSON.parse(captured.signed);
    raw[2].send(ids[1], { ...captured, signed: JSON.stringify({ ...claims, seq: claims.seq + 5, body: { hello: 'changed' } }) });
    await PeersTest.settle();
    this.report('a changed message no longer matches its signature, and is dropped', heard.length === 1 && /signature/.test(meshes[1].rejected.at(-1)?.reason));

    const outsiderKey = Secp256k1Key.generate();
    const outsider = new AuthenticatedMesh({ mesh: hub.join(Bytes.toHex(outsiderKey.ownerBytes)), identity: outsiderKey, isMember: () => true });
    await outsider.send(ids[1], { hello: 'let me in' });
    await PeersTest.settle();
    this.report('a validly signed message from an outsider is dropped', heard.length === 1 && /not a member/.test(meshes[1].rejected.at(-1)?.reason));
    outsider.close();

    // A sealed message then a broadcast, sent at once: they arrive in the order sent, though the sealed one waits to be decrypted.
    const ordered = [];
    meshes[2].onMessage(({ message }) => ordered.push(message.step));
    // Opening a seal made slow (a busy device): without ordering, the broadcast behind it would be handed on first.
    const open = meshes[2].open.bind(meshes[2]);
    meshes[2].open = async (from, sealed) => { await new Promise((resolve) => setTimeout(resolve, 30)); return open(from, sealed); };
    meshes[0].send(ids[2], { step: 'sealed first' });
    meshes[0].send(null, { step: 'broadcast second' });
    await PeersTest.settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    this.report('one sender\'s messages are handed on in the order sent, sealed or not', ordered.join() === 'sealed first,broadcast second', ordered.join());


    await this.relayThroughFirewall();
    await this.fallBackToRelay();

    // ChannelMux: numbered parties, and messages kept for a channel opened late.
    const muxes = meshes.map((mesh) => new ChannelMux({ mesh }));
    const early = muxes[0].transport('run/early', ids);
    early.send({ to: 1, payload: { round: 1 } });
    await PeersTest.settle();
    const got = [];
    muxes[1].transport('run/early', ids).onMessage((message) => got.push(message));
    await PeersTest.settle();
    this.report('a channel opened late still gets what was sent before, numbered as sent', got.length === 1 && got[0].from === 0 && got[0].to === 1 && got[0].payload.round === 1);
    // Opened, but its handler set up later (a signer preparing its protocol in a worker): what arrives meanwhile is kept for it.
    const openedFirst = muxes[1].transport('run/listening-late', ids);
    muxes[0].transport('run/listening-late', ids).send({ to: 1, payload: { round: 2 } });
    await PeersTest.settle();
    const gotLate = [];
    openedFirst.onMessage((message) => gotLate.push(message));
    this.report('a message arriving before the channel\'s handler is listening is kept for it', gotLate.length === 1 && gotLate[0].payload.round === 2);

    await this.signOverChannels({ ids, muxes });
    this.finish();
  }

  /** Members 0 and 1 cannot link (a firewall); 0's message for 1 goes through 2, which sees only sealed bytes. */
  async relayThroughFirewall() {
    const keys = [0, 1, 2].map(() => Secp256k1Key.generate());
    const ids = keys.map((key) => Bytes.toHex(key.ownerBytes));
    const blocked = (left, right) => [left, right].sort().join() === [ids[0], ids[1]].sort().join();
    const hub = new MemoryMeshHub({ canLink: (left, right) => !blocked(left, right) });
    const raw = ids.map((id) => hub.join(id));
    const meshes = keys.map((identity, index) => new AuthenticatedMesh({ mesh: raw[index], identity, isMember: (memberId) => ids.includes(memberId) }));
    const seenByRelay = [];
    raw[2].onMessage(({ message }) => seenByRelay.push(message.signed));
    const heard = [];
    meshes[1].onMessage((message) => heard.push(message));
    await meshes[0].send(ids[1], { secret: 'only for member 1' });
    await PeersTest.settle();
    this.report('a member behind a firewall is reached through another member', heard.length === 1 && heard[0].from === ids[0] && heard[0].message.secret === 'only for member 1');
    this.report('the relaying member sees only sealed bytes', seenByRelay.length === 1 && !seenByRelay[0].includes('only for member 1') && JSON.parse(seenByRelay[0]).body.sealed);
  }

  /** FallbackMesh: direct links where they exist (one pair blocked), a second mesh (standing in for a relay) for the rest. */
  async fallBackToRelay() {
    const ids = ['a', 'b', 'c'];
    const direct = new MemoryMeshHub({ canLink: (left, right) => [left, right].sort().join() !== 'a,b' });
    const relay = new MemoryMeshHub();
    const meshes = ids.map((id) => new FallbackMesh({ meshes: [direct.join(id), relay.join(id)] }));
    const routes = [];
    for (const [hub, name] of [[direct, 'direct'], [relay, 'relay']]) {
      for (const mesh of hub.meshes.values()) mesh.onMessage(({ from }) => routes.push(`${from}>${mesh.selfId} ${name}`));
    }
    await meshes[0].send('b', { hello: 1 });
    await meshes[0].send('c', { hello: 2 });
    await PeersTest.settle();
    this.report('FallbackMesh goes direct where it can, by relay where it cannot', routes.sort().join() === 'a>b relay,a>c direct', routes.join());
    this.report('and lists every peer either reaches', meshes[0].peerIds().sort().join() === 'b,c');
  }

  /** The group key signs a localnet block, every message signed by its member and carried by ChannelMux. */
  async signOverChannels({ ids, muxes }) {
    const child = ThresholdFixtures.child(process.argv[2] ?? 'localnet_fixtures');
    if (!ThresholdFixtures.buildPresent() || !child) {
      console.log('SKIP  signing over channels: needs the cggmp24 build and localnet fixtures');
      return;
    }
    const engine = await ThresholdFixtures.engine();
    const shares = ThresholdFixtures.read(ThresholdFixtures.SHARES).shares;
    const presigned = ThresholdFixtures.read(ThresholdFixtures.PRESIGNATURES);
    const keyMembers = ids; // key index i is held by member ids[i]
    const parties = shares.map((keyShare, partyIndex) => new ThresholdBlockParty({
      engine, keyShare, partyIndex, problemWith: () => null, timeoutMs: 2000,
      requests: muxes[partyIndex].transport('requests', keyMembers),
      transportFor: muxes[partyIndex].transportFor(keyMembers),
      guard: new DoubleSigningGuard({ storage: new MemoryStorage() }),
      presignatures: new PresignatureStore({ storage: new MemoryStorage(), keyName: `peers.${partyIndex}` }),
    }));
    const { signers, presignatures } = presigned.sets[0];
    signers.forEach((partyIndex, position) => parties[partyIndex].presignatures.add({ id: 'fixture-0', signers, presignature: JSON.stringify(presignatures[position]) }));
    const started = performance.now();
    const signed = await parties[0].sign(child, signers);
    const problem = await BlockVerifier.problem(signed);
    this.report('three members sign a block over authenticated channels, and it passes BlockVerifier', problem === null, problem ?? `${Math.round(performance.now() - started)} ms`);
  }
}

await new PeersTest().run();
