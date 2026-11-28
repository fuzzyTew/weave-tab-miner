// test/threshold-cggmp24.test.mjs — real threshold signing: with the vendored cggmp24
// WebAssembly build and the 3 test key shares, party 0 asks party 1 to sign a localnet
// block (ThresholdBlockParty), which passes BlockVerifier; party 1's guard then refuses a
// competing block; one party alone cannot sign. Slow (about 15 s, one signing: both
// parties' work in one thread); presignatures, made ahead, should make signing a found
// block a fraction of that. Key generation is too slow for a fast test (minutes, for the primes), so
// the shares are a fixture made by threshold/cggmp24-wasm's native test.
// Run: node test/threshold-cggmp24.test.mjs [fixtures directory]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { DoubleSigningGuard, MemoryStorage } from '../src/blocks/signing-guard.js';
import { Bytes } from '../src/core/bytes.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { Cggmp24Engine } from '../src/threshold/cggmp24-engine.js';
import { MemoryTransportHub } from '../src/threshold/transports.js';
import { TestCase } from './test-case.mjs';

class Cggmp24Test extends TestCase {
  static BUILD = new URL('../vendor/threshold-cggmp24/', import.meta.url);
  static SHARES = new URL('./fixtures/threshold-shares.json', import.meta.url);

  async run() {
    if (!existsSync(new URL('threshold-cggmp24_bg.wasm', Cggmp24Test.BUILD))) {
      console.log('SKIP  no vendored cggmp24 build in vendor/threshold-cggmp24');
      return this.finish();
    }
    const glue = await import(new URL('threshold-cggmp24.js', Cggmp24Test.BUILD));
    const engine = Cggmp24Engine.fromModule(glue, readFileSync(new URL('threshold-cggmp24_bg.wasm', Cggmp24Test.BUILD)));
    const fixture = JSON.parse(readFileSync(Cggmp24Test.SHARES, 'utf8'));

    // Every share names the same shared key, the one the fixture records.
    const publicKeys = fixture.shares.map((share) => Bytes.toHex(engine.publicKeyOf(share)));
    this.report('each share holds the fixture\'s shared public key', publicKeys.every((key) => key === fixture.publicKey), publicKeys.join(' '));

    // One party alone cannot: the protocol needs a second one, so it stalls and fails.
    const lone = engine.signer({ keyShare: fixture.shares[0], partyIndex: 0, signers: [0, 1], transportFor: () => ({ send() {}, onMessage() {} }), timeoutMs: 100 });
    const alone = await lone.sign(new Uint8Array(32)).then(() => 'signed', (error) => error.message);
    this.report('one party alone cannot sign', alone !== 'signed', alone);

    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    if (!existsSync(fixtures)) {
      console.log(`SKIP  signing a block: no localnet fixtures at ${fixtures}`);
      return this.finish();
    }
    const { child } = JSON.parse(readFileSync(`${fixtures}/${readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0]}`, 'utf8'));
    // Three devices, each with its own guard, asking each other over a request channel.
    const requestHub = new MemoryTransportHub();
    const runHubs = new Map(); // execution id (hex) -> MemoryTransportHub
    const transportFor = (executionIdHex, position) => {
      if (!runHubs.has(executionIdHex)) runHubs.set(executionIdHex, new MemoryTransportHub());
      return runHubs.get(executionIdHex).connect(position);
    };
    const parties = fixture.shares.map((keyShare, partyIndex) => new ThresholdBlockParty({
      engine, keyShare, partyIndex, requests: requestHub.connect(partyIndex), transportFor,
      guard: new DoubleSigningGuard({ storage: new MemoryStorage() }), timeoutMs: 30_000,
    }));
    const started = performance.now();
    const asked = await parties[0].sign(child, [0, 1]);
    const signingMs = Math.round(performance.now() - started);
    const askedProblem = await BlockVerifier.problem(asked);
    this.report('a block party 0 asks party 1 to sign passes BlockVerifier', askedProblem === null, askedProblem ?? `${signingMs} ms`);
    const competing = { ...child, timestamp: child.timestamp + 1 };
    const refused = await parties[2].sign(competing, [2, 1]).then(() => 'signed', (error) => error.message);
    this.report('party 1 refuses a competing block at that height, and party 2 hears why', /party 1 refused.*already signed a competing block/.test(refused), refused);
    this.finish();
  }
}

await new Cggmp24Test().run();
