// test/secp256k1-key.test.mjs — Secp256k1Key signs as nodes expect: our own key recovery
// (Secp256k1.recoverPublicKey, which matches the localnet's secp256k1-signed blocks) gets
// its key back, and a localnet block re-signed with it passes BlockVerifier.
// Run: node test/secp256k1-key.test.mjs [fixtures directory]   (default: ./localnet_fixtures)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { Bytes } from '../src/core/bytes.js';
import { Secp256k1 } from '../src/core/secp256k1.js';
import { Sha256 } from '../src/core/sha256.js';
import { BlockSigner } from '../src/blocks/signer.js';
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { DoubleSigningGuard, MemoryStorage } from '../src/blocks/signing-guard.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';

class Secp256k1KeyTest extends TestCase {
  async run() {
    const key = Secp256k1Key.generate();
    this.report('the owner is a 33-byte compressed key and the address its SHA-256',
      key.ownerBytes.length === 33 && Bytes.equal(key.addressBytes, Sha256.hash(key.ownerBytes)));

    let recoveredAll = true;
    for (let round = 0; round < 3; round++) {
      const message = crypto.getRandomValues(new Uint8Array(100 + round));
      const signature = await key.sign(message);
      recoveredAll &&= signature.length === 65 && Bytes.equal(Secp256k1.recoverPublicKey(message, signature), key.ownerBytes);
    }
    this.report('signatures recover to the key (r ‖ s ‖ recovery id over SHA-256)', recoveredAll);

    // A whole block JSON, as the localnet sent it (fixtures as in test/account-tree.test.mjs).
    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    if (!existsSync(fixtures)) {
      console.log(`SKIP  signing a block: no localnet fixtures at ${fixtures}`);
      return this.finish();
    }
    const { child: block } = JSON.parse(readFileSync(`${fixtures}/${readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0]}`, 'utf8'));
    const signed = await new BlockSigner({ key, guard: new DoubleSigningGuard({ storage: new MemoryStorage() }) }).sign(block);
    this.report('a block signed with it carries its key and address', signed.reward_key === key.owner && signed.reward_addr === key.address);
    const problem = await BlockVerifier.problem(signed);
    this.report('and passes BlockVerifier (signature and id)', problem === null, problem ?? '');
    this.finish();
  }
}

await new Secp256k1KeyTest().run();
