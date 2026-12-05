// test/cloud.test.mjs — a mining cloud through a CloudServer on a local port: members on
// RelayMeshes (no direct links at all, as behind strict firewalls) exchange sealed messages
// the server cannot read; nobody can listen as someone else; the cloud's log refuses
// forgeries, survives the server restarting, and shows a returning member what happened;
// and three members sign a localnet block with the group key through the relay.
// Run: node test/cloud.test.mjs [fixtures directory]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CloudServer } from '../apps/node/cloud-server.mjs';
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { Bytes } from '../src/core/bytes.js';
import { CloudLog } from '../src/group/cloud-log.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { RelayMesh } from '../src/peers/relay-mesh.js';
import { PresignatureStore } from '../src/threshold/presignature-store.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';
import { ThresholdFixtures } from './threshold-fixtures.mjs';

class CloudTest extends TestCase {
  static async until(condition, timeoutMs = 3000) {
    const until = Date.now() + timeoutMs;
    while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
    return condition();
  }

  async run() {
    const directory = mkdtempSync(path.join(tmpdir(), 'cloud-test-'));
    const dataFile = path.join(directory, 'log.jsonl');
    let server = new CloudServer({ dataFile });
    const url = `http://127.0.0.1:${await server.listen()}`;
    const keys = [0, 1, 2].map(() => Secp256k1Key.generate());
    const ids = keys.map((key) => Bytes.toHex(key.ownerBytes));
    const relays = keys.map((identity) => new RelayMesh({ serverUrl: url, identity, retryMs: 50 }));
    try {
      await Promise.all(relays.map((relay) => relay.connected));
      this.report('three members listen on the relay and see one another', await CloudTest.until(() => relays.every((relay) => relay.peerIds().length === 2)));

      const members = keys.map((identity, index) => new AuthenticatedMesh({ mesh: relays[index], identity, isMember: (memberId) => ids.includes(memberId) }));
      const heard = [];
      members[1].onMessage((message) => heard.push(message));
      const relayed = [];
      const push = server.push.bind(server);
      server.push = (stream, event) => { if (event.message) relayed.push(event.message.signed); push(stream, event); };
      await members[0].send(ids[1], { secret: 'between 0 and 1' });
      this.report('a sealed message goes through the relay', await CloudTest.until(() => heard.length === 1) && heard[0].message.secret === 'between 0 and 1');
      this.report('the server passed it on without being able to read it', relayed.length === 1 && !relayed[0].includes('between 0 and 1'));

      const impostor = await fetch(`${url}/relay/listen?member=${ids[1]}&at=${Date.now()}&signature=${Bytes.toBase64Url(await keys[0].sign(new TextEncoder().encode(`listen ${ids[1]} ${Date.now()}`)))}`);
      this.report('nobody can listen as another member', impostor.status === 403);

      // The log: events signed by their authors, refused when forged, kept across a restart.
      const post = (event) => fetch(`${url}/cloud/log`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) });
      await post(await CloudLog.sign(keys[0], { seq: 1, kind: 'joined', data: { name: 'first' } }));
      await post(await CloudLog.sign(keys[0], { seq: 2, kind: 'status', data: { stepsPerSecond: 1, chunksHeld: 4000, partitions: 1 } }));
      const forged = await CloudLog.sign(keys[1], { seq: 1, kind: 'joined', data: { name: 'not really' } });
      const changed = { ...forged, signed: forged.signed.replace(ids[1], ids[2]) };
      this.report('a forged log event is refused', (await post(changed)).status === 400);

      await server.close();
      relays.forEach((relay) => relay.close());
      server = new CloudServer({ dataFile });
      const read = await server.load();
      const restartedUrl = `http://127.0.0.1:${await server.listen()}`;
      const returning = new CloudLog();
      for (const event of (await (await fetch(`${restartedUrl}/cloud/log`)).json()).events) await returning.add(event);
      const view = returning.view();
      this.report('after a restart, a returning member reads the cloud\'s log and checks it', read === 2 && view.members.length === 1 && view.members[0].name === 'first' && view.members[0].status.chunksHeld === 4000);

      await this.signThroughRelay({ url: restartedUrl, keys, ids });
    } finally {
      relays.forEach((relay) => relay.close());
      await server.close();
      rmSync(directory, { recursive: true, force: true });
    }
    this.finish();
  }

  /** The group key signs a block with every message through the relay: the members never link directly. */
  async signThroughRelay({ url, keys, ids }) {
    const child = ThresholdFixtures.child(process.argv[2] ?? 'localnet_fixtures');
    if (!ThresholdFixtures.buildPresent() || !child) {
      console.log('SKIP  signing through the relay: needs the cggmp24 build and localnet fixtures');
      return;
    }
    const engine = await ThresholdFixtures.engine();
    const shares = ThresholdFixtures.read(ThresholdFixtures.SHARES).shares;
    const { signers, presignatures } = ThresholdFixtures.read(ThresholdFixtures.PRESIGNATURES).sets[0];
    const relays = keys.map((identity) => new RelayMesh({ serverUrl: url, identity, retryMs: 50 }));
    try {
      await Promise.all(relays.map((relay) => relay.connected));
      await CloudTest.until(() => relays.every((relay) => relay.peerIds().length === 2));
      const parties = keys.map((identity, partyIndex) => {
        const mux = new ChannelMux({ mesh: new AuthenticatedMesh({ mesh: relays[partyIndex], identity, isMember: (memberId) => ids.includes(memberId) }) });
        return new ThresholdBlockParty({
          engine, keyShare: shares[partyIndex], partyIndex, problemWith: () => null, timeoutMs: 5000,
          requests: mux.transport('requests', ids), transportFor: mux.transportFor(ids),
          guard: new DoubleSigningGuard({ storage: new MemoryStorage() }),
          presignatures: new PresignatureStore({ storage: new MemoryStorage(), keyName: `cloud.${partyIndex}` }),
        });
      });
      signers.forEach((partyIndex, position) => parties[partyIndex].presignatures.add({ id: 'fixture-0', signers, presignature: JSON.stringify(presignatures[position]) }));
      const started = performance.now();
      const signed = await parties[0].sign(child, signers);
      const problem = await BlockVerifier.problem(signed);
      this.report('three members sign a block with the group key through the relay alone', problem === null, problem ?? `${Math.round(performance.now() - started)} ms`);
    } finally {
      relays.forEach((relay) => relay.close());
    }
  }
}

await new CloudTest().run();
