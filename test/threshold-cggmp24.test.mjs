// test/threshold-cggmp24.test.mjs — threshold signing with the vendored cggmp24 WebAssembly
// build, the 3 test key shares and presignatures made ahead (both fixtures, from
// threshold/cggmp24-wasm's native tests): party 0 asks party 1 to sign a localnet block in
// one round (ThresholdBlockParty), which passes BlockVerifier and uses up the presignature;
// party 1's guard then refuses a competing block; a bad partial signature is caught with
// its signer named; one party alone cannot sign. The slow protocols (presigning, signing
// every round) are in threshold-cggmp24-slow.test.mjs.
// Run: node test/threshold-cggmp24.test.mjs [fixtures directory]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { BlockHash } from '../src/blocks/hash.js';
import { Bytes } from '../src/core/bytes.js';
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

    // One party alone cannot sign: the protocol needs a second one, so it stalls and fails.
    const lone = engine.signer({ keyShare: shares.shares[0], partyIndex: 0, signers: [0, 1], transportFor: () => ({ send() {}, onMessage() {} }), timeoutMs: 100 });
    const alone = await lone.sign(new Uint8Array(32)).then(() => 'signed', (error) => error.message);
    this.report('one party alone cannot sign', alone !== 'signed', alone);

    const child = ThresholdFixtures.child(process.argv[2] ?? 'localnet_fixtures');
    if (!child) {
      console.log('SKIP  signing a block: no localnet fixtures');
      return this.finish();
    }

    // Three devices; each signer pair's presignatures go to the two parties that made them.
    const partials = []; // every partial signature sent in a one-round run, by position
    const parties = ThresholdFixtures.parties({
      engine, shares: shares.shares, timeoutMs: 2000,
      onRun: (runIdHex, position, transport) => {
        const send = transport.send.bind(transport);
        transport.send = (message) => {
          if (message.payload.partial) partials[position] = message.payload.partial;
          send(message);
        };
      },
    });
    for (const { signers, presignatures } of presigned.sets) {
      signers.forEach((partyIndex, position) => parties[partyIndex].presignatures.add({ id: `fixture-${signers.join('-')}`, signers, presignature: JSON.stringify(presignatures[position]) }));
    }

    const started = performance.now();
    const signed = await parties[0].sign(child, [0, 1]);
    const signingMs = performance.now() - started;
    const problem = await BlockVerifier.problem(signed);
    this.report('a block party 0 asks party 1 to sign passes BlockVerifier', problem === null, problem ?? '');
    this.report('signed in one round from a presignature, in well under a second', signingMs < 500, `${Math.round(signingMs)} ms`);
    this.report('both used-up presignatures are gone', parties[0].presignatures.countFor([0, 1]) === 0 && parties[1].presignatures.countFor([0, 1]) === 0);

    // A partial that does not fit its signer's commitment names that signer.
    const preimage = BlockHash.signaturePreimage(signed);
    const forged = [partials[0], partials[0]];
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
    this.finish();
  }
}

await new Cggmp24Test().run();
