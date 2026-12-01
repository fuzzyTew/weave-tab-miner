// test/pool-signing.test.mjs — a member that found a block for the pool key, holding no share
// of it, has it signed by the key's holders: it asks one holder, who signs with another
// (the fixture key: 2 of 3, real engine, presigned so it takes one round), and the block
// verifies. A holder signs its own finds directly; with too few holders online, the
// finder hears why. Needs the cggmp24 build and the localnet fixtures, else it skips.
// Run: node test/pool-signing.test.mjs [fixtures directory]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { BlockSigner } from '../src/blocks/signer.js';
import { DoubleSigningGuard, MemoryStorage } from '../src/blocks/signing-guard.js';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { PoolSigningService, RemoteBlockKey } from '../src/group/pool-signing.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { AuthenticatedMesh } from '../src/peers/authenticated-mesh.js';
import { ChannelMux } from '../src/peers/channel-mux.js';
import { MemoryMeshHub } from '../src/peers/memory-mesh.js';
import { PresignatureStore } from '../src/threshold/presignature-store.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';
import { ThresholdFixtures } from './threshold-fixtures.mjs';

class PoolSigningTest extends TestCase {
  async run() {
    const child = ThresholdFixtures.child(process.argv[2] ?? 'localnet_fixtures');
    if (!ThresholdFixtures.buildPresent() || !child) {
      console.log('SKIP  pool signing: needs the cggmp24 build and localnet fixtures');
      return;
    }
    const engine = await ThresholdFixtures.engine();
    const { shares, publicKey, threshold } = ThresholdFixtures.read(ThresholdFixtures.SHARES);
    const { signers: presigners, presignatures } = ThresholdFixtures.read(ThresholdFixtures.PRESIGNATURES).sets[0];
    const hub = new MemoryMeshHub();
    const identities = [0, 1, 2, 3].map(() => Secp256k1Key.generate());
    const ids = identities.map((identity) => Bytes.toHex(identity.ownerBytes));
    const holderIds = ids.slice(0, 3);
    const finderId = ids[3];
    const muxes = identities.map((identity, index) => new ChannelMux({ mesh: new AuthenticatedMesh({ mesh: hub.join(ids[index]), identity, isMember: () => true }) }));
    let online = new Set(holderIds);

    const services = holderIds.map((selfId, partyIndex) => {
      const party = new ThresholdBlockParty({
        engine, keyShare: shares[partyIndex], partyIndex, problemWith: () => null, timeoutMs: 20_000,
        requests: muxes[partyIndex].transport('pool/requests', holderIds), transportFor: muxes[partyIndex].transportFor(holderIds),
        guard: new DoubleSigningGuard({ storage: new MemoryStorage() }),
        presignatures: new PresignatureStore({ storage: new MemoryStorage(), keyName: `pool.${partyIndex}` }),
      });
      const position = presigners.indexOf(partyIndex);
      if (position >= 0) party.presignatures.add({ id: 'fixture-0', signers: presigners, presignature: JSON.stringify(presignatures[position]) });
      const service = new PoolSigningService({ party, selfId, members: holderIds, threshold, channels: muxes[partyIndex], isOnline: (member) => online.has(member) });
      service.listen(finderId);
      return service;
    });

    const poolPublicKey = Bytes.fromHex(publicKey);
    const finderKey = new RemoteBlockKey({
      publicKey: poolPublicKey, addressBytes: Sha256.hash(poolPublicKey), selfId: finderId, channels: muxes[3], timeoutMs: 20_000,
      holderOrder: () => holderIds.filter((member) => online.has(member)),
    });
    const started = performance.now();
    const signed = await new BlockSigner({ key: finderKey, guard: new DoubleSigningGuard({ storage: new MemoryStorage() }) }).sign(child);
    const problem = await BlockVerifier.problem(signed);
    this.report('a finder holding no share has its block signed by the holders, and it verifies', problem === null, problem ?? `${Math.round(performance.now() - started)} ms`);

    online = new Set([holderIds[0]]);
    const lonely = new RemoteBlockKey({ publicKey: poolPublicKey, addressBytes: Sha256.hash(poolPublicKey), selfId: finderId, channels: muxes[3], timeoutMs: 5000, holderOrder: () => [holderIds[0]] });
    let refusal = null;
    await lonely.signBlock(child).catch((error) => { refusal = error.message; });
    this.report('with too few holders online, the finder hears why', /fewer than 2 holders/.test(refusal ?? ''), refusal);
    this.report('the service picks itself first among the signers', services[0].signers() === null && (online = new Set(holderIds), services[2].signers().join() === '0,2'));
    this.finish();
  }
}

await new PoolSigningTest().run();
