// test/threshold-cggmp24.test.mjs — threshold signing with the vendored cggmp24 WebAssembly
// build, the 3 test key shares and presignatures made ahead (both fixtures, from
// threshold/cggmp24-wasm's native tests): party 0 asks party 1 to sign a localnet block in
// one round (ThresholdBlockParty), which passes BlockVerifier and uses up the presignature;
// a payout transaction is signed under each party's policy;
// party 1 checks the block's solution first, and refuses a junk one; party 1's guard
// then refuses a competing block; a cheating signer is named, with proof the group
// checks for itself; a bad partial signature is caught with
// its signer named. The slow protocols (presigning, signing every round, one party alone
// stalling) are in threshold-cggmp24-slow.test.mjs.
// Run: node test/threshold-cggmp24.test.mjs [fixtures directory]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { BlockTransactions } from '../src/blocks/block-transactions.js';
import { BlockHash } from '../src/blocks/hash.js';
import { NetworkRules } from '../src/blocks/network-rules.js';
import { BlockSolutionCheck } from '../src/blocks/solution-check.js';
import { Bytes } from '../src/core/bytes.js';
import { GroupMembership } from '../src/group/group-membership.js';
import { MisconductEvidence } from '../src/group/misconduct-evidence.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { MisconductError } from '../src/threshold/cggmp24-engine.js';
import { StoredRandomx } from './file-result-store.mjs';
import { LocalnetProofs } from './localnet-proofs.mjs';
import { DataTransaction } from '../src/wallet/transaction.js';
import { TestCase } from './test-case.mjs';
import { ThresholdFixtures } from './threshold-fixtures.mjs';

class Cggmp24Test extends TestCase {
  async run() {
    if (!ThresholdFixtures.buildPresent()) {
      console.log('SKIP  no vendored cggmp24 build in vendor/threshold-cggmp24');
      return this.finish();
    }
    const engine = await ThresholdFixtures.engine();
    const shares = ThresholdFixtures.read(ThresholdFixtures.SHARES);
    const presigned = ThresholdFixtures.read(ThresholdFixtures.PRESIGNATURES);

    // Every share names the same shared key, the one the fixture records.
    const publicKeys = shares.shares.map((share) => Bytes.toHex(engine.publicKeyOf(share)));
    this.report('each share holds the fixture\'s shared public key', publicKeys.every((key) => key === shares.publicKey));

    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    const child = ThresholdFixtures.child(fixtures);
    const parent = ThresholdFixtures.parentOfChild(fixtures);
    if (!child) {
      console.log('SKIP  signing a block: no localnet fixtures');
      return this.finish();
    }

    // Three devices; each signer pair's presignatures go to the two parties that made them.
    const partials = []; // every partial signature sent in a one-round run, by position
    let cheatingPosition = null; // the signer position that alters its partial, when set
    const parties = ThresholdFixtures.parties({
      engine, shares: shares.shares, timeoutMs: 2000,
      onRun: (runIdHex, position, transport) => {
        const send = transport.send.bind(transport);
        transport.send = (message) => {
          if (message.payload.partial) partials[position] = message.payload.partial;
          if (message.payload.partial && position === cheatingPosition) {
            const scalar = message.payload.partial.sigma.scalar;
            message = { ...message, payload: { partial: { sigma: { ...message.payload.partial.sigma, scalar: scalar.slice(0, -1) + (scalar.at(-1) === '0' ? '1' : '0') } } } };
          }
          send(message);
        };
      },
    });
    for (const [set, { signers, presignatures }] of presigned.sets.entries()) {
      signers.forEach((partyIndex, position) => parties[partyIndex].presignatures.add({ id: `fixture-${set}`, signers, presignature: JSON.stringify(presignatures[position]) }));
    }

    // Party 1 checks each block's solution for real before signing (RandomX results cached).
    const { h0Hasher, entropySource } = StoredRandomx.create();
    const seedFor = async () => Bytes.fromBase64Url(parent.block.nonce_limiter_info.seed);
    const solutionCheck = new BlockSolutionCheck({ h0Hasher, entropySource, boundsForByte: LocalnetProofs.boundsFor(child), rules: NetworkRules.LOCALNET });
    parties[1].problemWith = ThresholdBlockParty.checkingSolutions({ solutionCheck, seedFor });
    const junk = await parties[1].problemWith({ ...child, hash: child.previous_solution_hash });
    this.report('a co-signer checking solutions refuses a junk block', /solution fails/.test(junk ?? ''), junk ?? 'accepted');
    const unindexed = await ThresholdBlockParty.checkingSolutions({ solutionCheck: new BlockSolutionCheck({ h0Hasher, entropySource, rules: NetworkRules.LOCALNET }), seedFor })(child);
    this.report('and refuses one whose proofs it has no block index to check', /could not be fully checked/.test(unindexed ?? ''), unindexed ?? 'accepted');

    const started = performance.now();
    const signed = await parties[0].sign(child, [0, 1]);
    const signingMs = performance.now() - started;
    const problem = await BlockVerifier.problem(signed);
    this.report('a block party 0 asks party 1 to sign passes BlockVerifier', problem === null, problem ?? '');
    this.report('signed in one round from a presignature (with party 1 checking the solution), in well under a second', signingMs < 500, `${Math.round(signingMs)} ms`);
    const blockPartials = [...partials]; // this run's, before later runs overwrite them
    this.report('both used-up presignatures are gone, the other pair\'s kept', parties[0].presignatures.countFor([0, 1]) === 1 && parties[1].presignatures.countFor([0, 1]) === 1);

    // A payout: parties 0 and 1 sign a transfer from the group key, each under its own policy.
    const payoutPolicy = (transaction) => (BigInt(transaction.quantity) <= 1_000_000n ? null : 'more than this party\'s ledger owes');
    parties.forEach((party) => { party.transactionProblemWith = payoutPolicy; });
    const transfer = new DataTransaction({ data: new Uint8Array(0), anchor: Bytes.toBase64Url(new Uint8Array(48)), rewardWinston: 1000n, target: Bytes.toBase64Url(new Uint8Array(32).fill(5)), quantityWinston: 1000n });
    const payout = await parties[0].signTransaction({ ...transfer.fieldsJson(), data: '' }, [0, 1]);
    const fromGroup = await BlockTransactions.accountChange(payout);
    this.report('a payout the group signs reads back as from the group\'s address', payout.owner === '' && Bytes.toBase64Url(fromGroup.ownerAddressBytes) === signed.reward_addr && fromGroup.quantity === 1000n);
    const tooMuch = await parties[1].signTransaction({ ...transfer.fieldsJson(), quantity: '5000000', data: '' }, [1, 2]).then(() => 'signed', (error) => error.message);
    this.report('a payout a party\'s policy refuses is not signed', /more than this party/.test(tooMuch), tooMuch);

    // A partial that does not fit its signer's commitment names that signer.
    const preimage = BlockHash.signaturePreimage(signed);
    const forged = [blockPartials[0], blockPartials[0]];
    let caught = 'combined';
    try {
      engine.bindings.combinePartialSignatures(JSON.stringify(presigned.sets[0].presignatures[0]), JSON.stringify(forged), preimage);
    } catch (error) {
      caught = String(error.message ?? error);
    }
    this.report('a bad partial signature is caught, and its signer named', /signer position 1/.test(caught), caught);

    const competing = { ...child, timestamp: child.timestamp + 1 };
    const refused = await parties[2].sign(competing, [1, 2]).then(() => 'signed', (error) => error.message);
    this.report('party 1 refuses a competing block at that height, and party 2 hears why', /party 1 refused.*already signed a competing block/.test(refused), refused);

    // Party 2 cheats while signing with party 0 (a block at the next height, which neither
    // has signed): party 0 names it, with proof the group checks.
    const heard = [];
    parties.forEach((party) => { party.onEvidence = (evidence) => heard.push({ by: party.partyIndex, evidence }); });
    cheatingPosition = 1;
    const cheated = await parties[0].sign(ThresholdFixtures.child(fixtures, 1), [0, 2]).then(() => 'signed', (error) => error);
    cheatingPosition = null;
    this.report('a cheating signer is named, and the signing fails', cheated instanceof MisconductError && cheated.evidence.accused === 2, cheated.message ?? cheated);
    const membership = new GroupMembership({ checkEvidence: (evidence) => MisconductEvidence.problem(evidence, engine), keyMembers: ['zero', 'one', 'two'] });
    this.report('the group checks the evidence for itself, and puts party 2 out', membership.recordEvidence(cheated.evidence) === null && membership.excluded.has('two') && membership.reformNeeded);
    this.report('evidence blaming an honest signer is refused', MisconductEvidence.problem({ ...cheated.evidence, accused: 0 }, engine) !== null);
    this.report('every party hears the evidence', [0, 1, 2].every((index) => heard.some(({ by }) => by === index)), heard.map(({ by }) => by).join());

    this.finish();
  }
}

await new Cggmp24Test().run();
