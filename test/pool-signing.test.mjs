// test/pool-signing.test.mjs — a member that found a block for the pool key, holding no share
// of it, has it signed by the key's holders: it asks one holder, who signs with another
// (the fixture key: 2 of 3, real engine, presigned so it takes one round), and the block
// verifies. A holder signs its own finds directly; with too few holders online, the
// finder hears why. A member withdraws what each signing holder's own ledger says it may,
// to its registered wallet, and the holders record it paid: signed without a presignature
// (each fixture presignature is kept to one fixed message), so it takes about 17 s. Needs the cggmp24 build and the localnet fixtures, else it skips.
// Run: node test/pool-signing.test.mjs [fixtures directory]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { BlockSigner } from '../src/blocks/signer.js';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { PoolLedger } from '../src/group/pool-ledger.js';
import { PoolSigningService, RemoteBlockKey } from '../src/group/pool-signing.js';
import { WithdrawalPolicy } from '../src/group/withdrawal-policy.js';
import { BlockTransactions } from '../src/blocks/block-transactions.js';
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

    // Each holder's own ledger: the finder earned 5000 winston for the pool and registered a wallet; the pool holds plenty.
    const wallet = Bytes.toBase64Url(new Uint8Array(32).fill(9));
    const paid = [];
    const ledgers = holderIds.map(() => {
      const ledger = new PoolLedger({ balanceWinston: 10n ** 15n });
      ledger.earned.set(finderId, 5000);
      ledger.wallets.set(finderId, wallet);
      return ledger;
    });
    const poolAddress = Bytes.toBase64Url(Sha256.hash(Bytes.fromHex(publicKey)));
    const services = holderIds.map((selfId, partyIndex) => {
      const policy = new WithdrawalPolicy({ ledger: ledgers[partyIndex], walletOf: (member) => ledgers[partyIndex].walletOf(member), minimumWinston: 100n });
      const party = new ThresholdBlockParty({
        transactionProblemWith: policy.check,
        engine, keyShare: shares[partyIndex], partyIndex, problemWith: () => null, timeoutMs: 60_000,
        requests: muxes[partyIndex].transport('pool/requests', holderIds), transportFor: muxes[partyIndex].transportFor(holderIds),
        guard: new DoubleSigningGuard({ storage: new MemoryStorage() }),
        presignatures: new PresignatureStore({ storage: new MemoryStorage(), keyName: `pool.${partyIndex}` }),
      });
      const position = presigners.indexOf(partyIndex);
      if (position >= 0) party.presignatures.add({ id: 'fixture-0', signers: presigners, presignature: JSON.stringify(presignatures[position]) });
      // Every holder learns of a payment from the log (here: at once), whoever signed it.
      const onPaid = async (record) => { paid.push(record); for (const ledger of ledgers) ledger.recordPaid(record); };
      const service = new PoolSigningService({ party, keyAddress: poolAddress, selfId, members: holderIds, threshold, channels: muxes[partyIndex], isOnline: (member) => online.has(member), onPaid });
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
    online = new Set(holderIds);
    // Without a presignature a signing takes about 17 s here and longer on CI's machines,
    // so withdrawals wait as long as the page does (RemoteBlockKey's default).
    const payerKey = new RemoteBlockKey({ publicKey: poolPublicKey, addressBytes: Sha256.hash(poolPublicKey), selfId: finderId, channels: muxes[3], holderOrder: () => holderIds.filter((member) => online.has(member)) });
    const withdrawal = (winston, to = wallet) => PoolLedger.withdrawalTransaction({ memberId: finderId, wallet: to, winston, anchor: Bytes.toBase64Url(new Uint8Array(48)), rewardWinston: 1000n });
    const withdrawn = await payerKey.signTransaction(withdrawal(3000n));
    const change = await BlockTransactions.accountChange(withdrawn);
    this.report('a member withdraws what the holders\' ledgers allow, to its registered wallet, from the pool key', change.quantity === 3000n && withdrawn.target === wallet && Bytes.toBase64Url(change.ownerAddressBytes) === payerKey.address, `${change.quantity} winston`);
    this.report('the signing holder records it paid, once', paid.length === 1 && paid[0].memberId === finderId && paid[0].winston === '3000' && paid[0].transactionId === withdrawn.id);
    const again = await payerKey.signTransaction(withdrawal(3000n)).then(() => 'signed', (error) => error.message);
    this.report('withdrawing more than is left is refused', /more than this party's ledger/.test(again), again);
    const elsewhere = await payerKey.signTransaction(withdrawal(1000n, Bytes.toBase64Url(new Uint8Array(32).fill(1)))).then(() => 'signed', (error) => error.message);
    this.report('a withdrawal to another wallet is refused', /registered wallet/.test(elsewhere), elsewhere);
    online = new Set([holderIds[0]]);
    const alone = services[0].signers();
    online = new Set(holderIds);
    this.report('the service picks itself first among the signers, and none with too few online', alone === null && services[2].signers().join() === '0,2');
    this.finish();
  }
}

await new PoolSigningTest().run();
