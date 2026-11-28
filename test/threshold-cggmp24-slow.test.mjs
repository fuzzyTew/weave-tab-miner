// test/threshold-cggmp24-slow.test.mjs — the slow threshold protocols, for real, in
// WebAssembly: parties 0 and 2 make a presignature with keepPresigned (seconds) and sign a
// localnet block with it, and a block with no presignature ready is signed every round
// (about 15 s), and one party alone stalls and fails. Run in CI, not on every change: node test/threshold-cggmp24-slow.test.mjs [fixtures]
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { TestCase } from './test-case.mjs';
import { ThresholdFixtures } from './threshold-fixtures.mjs';

class Cggmp24SlowTest extends TestCase {
  async run() {
    const child = ThresholdFixtures.child(process.argv[2] ?? 'localnet_fixtures');
    if (!ThresholdFixtures.buildPresent() || !child) {
      console.log('SKIP  needs the vendored cggmp24 build and localnet fixtures');
      return this.finish();
    }
    const engine = await ThresholdFixtures.engine();
    const shares = ThresholdFixtures.read(ThresholdFixtures.SHARES).shares;
    const parties = ThresholdFixtures.parties({ engine, shares, timeoutMs: 60_000 });

    // One party alone cannot sign: the protocol needs a second one, so it stalls and fails.
    const lone = engine.signer({ keyShare: shares[0], partyIndex: 0, signers: [0, 1], transportFor: () => ({ send() {}, onMessage() {} }), timeoutMs: 100 });
    const alone = await lone.sign(new Uint8Array(32)).then(() => 'signed', (error) => error.message);
    this.report('one party alone cannot sign', alone !== 'signed', alone);

    let started = performance.now();
    await parties[0].keepPresigned([[0, 2]]);
    const presignMs = performance.now() - started;
    this.report('parties 0 and 2 each hold a presignature after keepPresigned', parties[0].presignatures.countFor([0, 2]) === 1 && parties[2].presignatures.countFor([0, 2]) === 1, `${Math.round(presignMs)} ms`);
    started = performance.now();
    const presigned = await parties[0].sign(child, [0, 2]);
    const presignedProblem = await BlockVerifier.problem(presigned);
    this.report('the block signed with it passes BlockVerifier', presignedProblem === null, presignedProblem ?? `${Math.round(performance.now() - started)} ms`);

    // No presignature for parties 1 and 2: every round, the slow way. One block, one key:
    // the same block again, which the guards allow.
    started = performance.now();
    const slow = await parties[1].sign(child, [1, 2]);
    const slowProblem = await BlockVerifier.problem(slow);
    this.report('with none ready, the block is signed every round and passes', slowProblem === null, slowProblem ?? `${Math.round(performance.now() - started)} ms`);
    this.finish();
  }
}

await new Cggmp24SlowTest().run();
