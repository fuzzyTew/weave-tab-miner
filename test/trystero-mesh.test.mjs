// test/trystero-mesh.test.mjs — TrysteroMesh over a stand-in for Trystero's rooms (the real one
// runs in test/trystero-browser.test.mjs): peers count once they say which member they are,
// a lie about another's id cannot speak for it, messages reach their member, a peer leaving
// is gone, and three members sign a localnet block with the group key over the room.
// Run: node test/trystero-mesh.test.mjs [fixtures directory]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { Bytes } from '../src/core/bytes.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { TrysteroMesh } from '../src/peers/trystero-mesh.js';
import { PresignatureStore } from '../src/threshold/presignature-store.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';
import { ThresholdFixtures } from './threshold-fixtures.mjs';

class FakeTrystero {
  /** Rooms in memory with Trystero 0.27's shape: joinRoom(config, roomId) → { makeAction, onPeerJoin, onPeerLeave, leave }. */
  constructor() {
    this.rooms = new Map(); // "appId/roomId" -> Map(peerId -> room end)
    this.configs = [];
    this.nextPeer = 0;
  }

  joinRoom = (config, roomId) => {
    this.configs.push(config);
    const key = `${config.appId}/${roomId}`;
    if (!this.rooms.has(key)) this.rooms.set(key, new Map());
    const members = this.rooms.get(key);
    const peerId = `peer-${this.nextPeer++}`;
    const end = { joinHandlers: [], leaveHandlers: [], actions: new Map() };
    const later = (work) => setTimeout(work, 0);
    const room = {
      makeAction: (name) => {
        const handlers = [];
        end.actions.set(name, handlers);
        return {
          onMessage: (handler) => handlers.push(handler),
          send: async (data, { target }) => {
            const other = members.get(target);
            const copy = JSON.parse(JSON.stringify(data));
            later(() => other?.actions.get(name)?.forEach((handler) => handler(copy, { peerId, userId: peerId, roles: [] })));
          },
        };
      },
      onPeerJoin: (handler) => end.joinHandlers.push(handler),
      onPeerLeave: (handler) => end.leaveHandlers.push(handler),
      leave: () => {
        members.delete(peerId);
        for (const other of members.values()) later(() => other.leaveHandlers.forEach((handler) => handler({ peerId, userId: peerId })));
      },
    };
    for (const [otherId, other] of members) {
      later(() => other.joinHandlers.forEach((handler) => handler({ peerId, userId: peerId, roles: [] })));
      later(() => end.joinHandlers.forEach((handler) => handler({ peerId: otherId, userId: otherId, roles: [] })));
    }
    members.set(peerId, end);
    return room;
  };
}

class TrysteroMeshTest extends TestCase {
  static settle() {
    return new Promise((resolve) => setTimeout(resolve, 30));
  }

  async run() {
    const trystero = new FakeTrystero();
    const keys = [0, 1, 2].map(() => Secp256k1Key.generate());
    const ids = keys.map((key) => Bytes.toHex(key.ownerBytes));
    const meshes = ids.map((selfId) => new TrysteroMesh({ joinRoom: trystero.joinRoom, appId: 'weave-tab-miner test', roomId: 'cloud', password: 'cloud', selfId }));
    await TrysteroMeshTest.settle();
    this.report('each member sees the other two, by member id', meshes.every((mesh, index) => mesh.peerIds().sort().join() === ids.filter((_, other) => other !== index).sort().join()));
    this.report('the room is joined with the password and room size limits set', trystero.configs[0].password === 'cloud' && !('relayConfig' in trystero.configs[0]) && trystero.configs[0].maxReceiveBytes === 8 * 2 ** 20 && trystero.configs[0].identity === 'none');

    const members = keys.map((identity, index) => new AuthenticatedMesh({ mesh: meshes[index], identity, isMember: (memberId) => ids.includes(memberId) }));
    const heard = [];
    members[2].onMessage((message) => heard.push(message));
    await members[0].send(ids[2], { hello: 'over the room' });
    await TrysteroMeshTest.settle();
    this.report('a sealed message reaches its member over the room', heard.length === 1 && heard[0].from === ids[0] && heard[0].message.hello === 'over the room');

    // An impostor claims member 0's id: it is listed, but nothing it says is taken as member 0's.
    const impostorKey = Secp256k1Key.generate();
    const impostor = new TrysteroMesh({ joinRoom: trystero.joinRoom, appId: 'weave-tab-miner test', roomId: 'cloud', selfId: ids[0] });
    await TrysteroMeshTest.settle();
    const impostorMembers = new AuthenticatedMesh({ mesh: { ...impostor, selfId: Bytes.toHex(impostorKey.ownerBytes), peerIds: () => impostor.peerIds(), send: (to, message) => impostor.send(to, message), onMessage: (handler) => impostor.onMessage(handler), onPeers: () => {} }, identity: impostorKey, isMember: () => true });
    await impostorMembers.send(ids[2], { hello: 'I am member 0' }).catch(() => {});
    await TrysteroMeshTest.settle();
    this.report('a peer claiming another member\'s id cannot speak for it', heard.length === 1);
    const before = heard.length;
    await members[0].send(ids[2], { hello: 'still me' });
    await TrysteroMeshTest.settle();
    const toZero = [];
    members[0].onMessage((message) => toZero.push(message));
    await members[2].send(ids[0], { hello: 'back to member 0' });
    await TrysteroMeshTest.settle();
    this.report('nor take its deliveries: the first claim holds', heard.length === before + 1 && toZero.length === 1);
    impostor.close();

    meshes[1].close();
    await TrysteroMeshTest.settle();
    this.report('a member leaving the room is gone from the others', !meshes[0].peerIds().includes(ids[1]));

    await this.signOverRoom();
    this.finish();
  }

  /** The group key signs a block with every message carried by a (stand-in) Trystero room. */
  async signOverRoom() {
    const child = ThresholdFixtures.child(process.argv[2] ?? 'localnet_fixtures');
    if (!ThresholdFixtures.buildPresent() || !child) {
      console.log('SKIP  signing over the room: needs the cggmp24 build and localnet fixtures');
      return;
    }
    const trystero = new FakeTrystero();
    const keys = [0, 1, 2].map(() => Secp256k1Key.generate());
    const ids = keys.map((key) => Bytes.toHex(key.ownerBytes));
    const engine = await ThresholdFixtures.engine();
    const shares = ThresholdFixtures.read(ThresholdFixtures.SHARES).shares;
    const { signers, presignatures } = ThresholdFixtures.read(ThresholdFixtures.PRESIGNATURES).sets[0];
    const parties = keys.map((identity, partyIndex) => {
      const mesh = new TrysteroMesh({ joinRoom: trystero.joinRoom, appId: 'weave-tab-miner test', roomId: 'signing', selfId: ids[partyIndex] });
      const mux = new ChannelMux({ mesh: new AuthenticatedMesh({ mesh, identity, isMember: (memberId) => ids.includes(memberId) }) });
      return new ThresholdBlockParty({
        engine, keyShare: shares[partyIndex], partyIndex, problemWith: () => null, timeoutMs: 5000,
        requests: mux.transport('requests', ids), transportFor: mux.transportFor(ids),
        guard: new DoubleSigningGuard({ storage: new MemoryStorage() }),
        presignatures: new PresignatureStore({ storage: new MemoryStorage(), keyName: `room.${partyIndex}` }),
      });
    });
    await TrysteroMeshTest.settle();
    signers.forEach((partyIndex, position) => parties[partyIndex].presignatures.add({ id: 'fixture-0', signers, presignature: JSON.stringify(presignatures[position]) }));
    const signed = await parties[0].sign(child, signers);
    const problem = await BlockVerifier.problem(signed);
    this.report('three members sign a block with the group key over the room', problem === null, problem ?? '');
  }
}

await new TrysteroMeshTest().run();
