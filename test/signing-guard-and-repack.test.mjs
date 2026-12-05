// test/signing-guard-and-repack.test.mjs — DoubleSigningGuard against the node's rule, and
// ChunkPacker.repackChunks against packing the plain data directly (stand-in entropy, which
// exercises the same XOR logic quickly). Run: node test/signing-guard-and-repack.test.mjs
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { Bytes } from '../src/core/bytes.js';
import { ChunkPacker } from '../src/mining/packing.js';
import { MiningIdentity } from '../src/mining/identity.js';
import { RepeatedHashEntropySource } from './repeated-hash-entropy.mjs';
import { TestCase } from './test-case.mjs';

class GuardAndRepackTest extends TestCase {

  async checkGuard() {
    const guard = new DoubleSigningGuard({ storage: new MemoryStorage() });
    const address = 'shared-key-address';
    const first = { height: 10, cumulativeDiff: 1000n, previousCumulativeDiff: 900n, blockHash: 'a' };
    this.report('first block is allowed', (await guard.conflictFor(address, first)) === null);
    await guard.record(address, first);
    this.report('the same block again is allowed', (await guard.conflictFor(address, first)) === null);
    this.report('a rival at the same cumulative difficulty is refused', (await guard.conflictFor(address, { height: 10, cumulativeDiff: 1000n, previousCumulativeDiff: 900n, blockHash: 'b' })) !== null);
    this.report('a rival overlapping it is refused', (await guard.conflictFor(address, { height: 10, cumulativeDiff: 1050n, previousCumulativeDiff: 950n, blockHash: 'c' })) !== null);
    this.report('the next block, built on it, is allowed', (await guard.conflictFor(address, { height: 11, cumulativeDiff: 1100n, previousCumulativeDiff: 1000n, blockHash: 'd' })) === null);
    this.report('another address is unaffected', (await guard.conflictFor('other', { height: 10, cumulativeDiff: 1000n, previousCumulativeDiff: 900n, blockHash: 'b' })) === null);

    // Two rivals claimed at once, over a storage that answers slowly: exactly one may sign.
    const slowStorage = new MemoryStorage();
    const plainGet = slowStorage.getItem.bind(slowStorage);
    slowStorage.getItem = async (key) => { await new Promise((resolve) => setTimeout(resolve, 2)); return plainGet(key); };
    const racing = new DoubleSigningGuard({ storage: slowStorage });
    const claims = await Promise.all(['x', 'y'].map((blockHash) => racing.claim(address, { height: 10, cumulativeDiff: 1000n, previousCumulativeDiff: 900n, blockHash })));
    this.report('of two rivals claimed at once, exactly one is allowed', claims.filter((conflict) => conflict === null).length === 1);
  }

  async checkRepack() {
    const entropySource = new RepeatedHashEntropySource();
    const from = MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4');
    const to = MiningIdentity.fromAddress('pFgmLdTSvnNplpTQDalbOpxWv9Wntk-swLLJK0U684M');
    const plain = [0, 1].map((index) => ({ endOffset: 40_000_000_000_000n + BigInt(index) * 262144n, bytes: new Uint8Array(262144).map((_, byte) => (byte * 7 + index) & 255) }));
    const packedForFrom = await new ChunkPacker(from, entropySource).packChunks(plain);
    const direct = await new ChunkPacker(to, entropySource).packChunks(plain);
    const repacked = await ChunkPacker.repackChunks({ entries: plain.map(({ endOffset }, index) => [endOffset, packedForFrom[index]]), fromIdentity: from, toIdentity: to, entropySource });
    this.report('repacking equals packing the plain data for the new address', repacked.every(([, bytes], index) => Bytes.equal(bytes, direct[index])));
    this.report('and differs from the old packing', !Bytes.equal(repacked[0][1], packedForFrom[0]));
  }

  async run() {
    await this.checkGuard();
    await this.checkRepack();
    this.finish();
  }
}

new GuardAndRepackTest().run();
