// test/solution-check.test.mjs — BlockSolutionCheck with real RandomX (results cached, as in
// block-solution.test.mjs): the localnet blocks pass with their proofs, packing and hashes
// checked (a localnet skips ranges and difficulty), the mainnet sample block passes its
// recall ranges and difficulty (it carries no proofs), and tampered blocks fail.
// Run: node test/solution-check.test.mjs [fixtures directory]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { NetworkRules } from '../src/blocks/network-rules.js';
import { BlockSolutionCheck } from '../src/blocks/solution-check.js';
import { Bytes } from '../src/core/bytes.js';
import { StoredRandomx } from './file-result-store.mjs';
import { LocalnetProofs } from './localnet-proofs.mjs';
import { TestCase } from './test-case.mjs';

class SolutionCheckTest extends TestCase {
  async run() {
    const { h0Hasher, entropySource } = StoredRandomx.create();
    const sample = JSON.parse(readFileSync(new URL('../data/sample-block.json', import.meta.url), 'utf8'));
    const mainnet = new BlockSolutionCheck({ h0Hasher, entropySource });
    const sampleSeed = Bytes.fromBase64Url(sample.nonce_limiter_info.seed);
    const sampleResult = await mainnet.check(sample, { seed: sampleSeed });
    this.report('the mainnet sample block passes ranges, packing, H2 and difficulty', sampleResult.problem === null && sampleResult.notRequired.length === 0 && sampleResult.unchecked.every((name) => /proofs/.test(name)), sampleResult.problem ?? `unchecked: ${sampleResult.unchecked.join('; ')}`);
    const easier = await mainnet.check(sample, { seed: sampleSeed, diff: BigInt(sample.diff) * 2n });
    this.report('against a harder difficulty it fails', easier.problem === 'the hash does not beat the difficulty', easier.problem ?? 'passed');
    const otherNonce = await mainnet.check({ ...sample, nonce: Bytes.toBase64Url(new Uint8Array([2])) }, { seed: sampleSeed });
    this.report('with another nonce, the recall byte is out of range', /not where H0 puts/.test(otherNonce.problem ?? ''), otherNonce.problem ?? 'passed');

    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    if (!existsSync(fixtures)) {
      console.log(`SKIP  localnet blocks: no fixtures at ${fixtures}`);
      return this.finish();
    }
    for (const name of readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()) {
      const { parent, child } = JSON.parse(readFileSync(`${fixtures}/${name}`, 'utf8'));
      const seed = Bytes.fromBase64Url(parent.block.nonce_limiter_info.seed);
      const localnet = new BlockSolutionCheck({ h0Hasher, entropySource, boundsForByte: LocalnetProofs.boundsFor(child), rules: NetworkRules.LOCALNET });
      const result = await localnet.check(child, { seed });
      this.report(`block ${child.height} passes its proofs, packing and hash`, result.problem === null && result.unchecked.length === 0 && result.notRequired.join() === 'recall ranges,difficulty', result.problem ?? `not required here: ${result.notRequired.join(', ')}`);
    }

    // Tampering, on the first localnet block.
    const { parent, child } = JSON.parse(readFileSync(`${fixtures}/${readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0]}`, 'utf8'));
    const seed = Bytes.fromBase64Url(parent.block.nonce_limiter_info.seed);
    const localnet = new BlockSolutionCheck({ h0Hasher, entropySource, boundsForByte: LocalnetProofs.boundsFor(child), rules: NetworkRules.LOCALNET });
    const unpacked = Bytes.fromBase64Url(child.poa.unpacked_chunk);
    unpacked[0] ^= 1;
    const changedData = await localnet.check({ ...child, poa: { ...child.poa, unpacked_chunk: Bytes.toBase64Url(unpacked) } }, { seed });
    this.report('a changed chunk fails', Boolean(changedData.problem), changedData.problem);
    const wrongRoot = new BlockSolutionCheck({ h0Hasher, entropySource, boundsForByte: async (byte) => ({ ...(await LocalnetProofs.boundsFor(child)(byte)), txRoot: new Uint8Array(32) }), rules: NetworkRules.LOCALNET });
    const unproven = await wrongRoot.check(child, { seed });
    this.report('a chunk the block index does not vouch for fails', /tx_path/.test(unproven.problem ?? ''), unproven.problem ?? 'passed');
    const localnetNonce = await localnet.check({ ...child, nonce: Bytes.toBase64Url(new Uint8Array([7])) }, { seed });
    this.report('another nonce picks another sub-chunk, and fails', /packed sub-chunk|hash is not/.test(localnetNonce.problem ?? ''), localnetNonce.problem ?? 'passed');
    this.finish();
  }
}

await new SolutionCheckTest().run();
