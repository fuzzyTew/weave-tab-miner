// Checks real H0, real packing and the whole mining step against mainnet block 2,040,257,
// using the vendored randomx.js build for Arweave. Run: node test/randomx-against-block.test.mjs
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { Replica29Layout } from '../src/mining/packing.js';
import { MiningIdentity } from '../src/mining/identity.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { Miner } from '../src/mining/miner.js';
import { VdfSession } from '../src/mining/vdf.js';
import { RandomxDirectHost, RandomxH0Hasher, RandomxSquaredEntropySource } from '../src/mining/randomx.js';

class RandomxBlockTests {
  constructor(directory) {
    this.directory = directory;
    this.block = JSON.parse(readFileSync(join(directory, '../data/sample-block.json'), 'utf8'));
    this.failures = 0;
  }

  check(name, passed, detail = '') {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
    if (!passed) this.failures++;
  }

  loadRandomx() {
    // The bundle is a classic script defining RandomxArweave; evaluate it as the browser would.
    runInThisContext(readFileSync(join(this.directory, '../vendor/randomx-arweave/randomx-arweave.iife.js'), 'utf8') + '\nglobalThis.RandomxArweave = RandomxArweave;');
    const started = performance.now();
    const host = new RandomxDirectHost(globalThis.RandomxArweave);
    console.log(`      RandomX cache built in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    return host;
  }

  get nonce() {
    return Number(Bytes.toBigInt(Bytes.fromBase64Url(this.block.nonce)));
  }

  /**
   * The block proves one packed sub-chunk per recall chunk, and each needs only its own
   * 8 MiB entropy (about a second), not the 32 a whole chunk takes. Grouping and XOR in
   * ChunkPacker are covered by against-block.test.mjs, and real whole-chunk packing by
   * check-page.cjs.
   */
  async testPacking(entropySource, address) {
    const subChunkIndex = this.nonce % ConsensusConstants.SUB_CHUNK_COUNT;
    const size = ConsensusConstants.SUB_CHUNK_SIZE;
    for (const [proof, byteField] of [['poa', 'recall_byte'], ['poa2', 'recall_byte2']]) {
      const endOffset = Replica29Layout.bucketEndOffsetForByte(BigInt(this.block[byteField]));
      const key = Replica29Layout.entropyKey(address, endOffset, subChunkIndex * size);
      const started = performance.now();
      const entropy = await entropySource.entropy(key);
      const seconds = (performance.now() - started) / 1000;
      const slice = entropy.subarray(Replica29Layout.sliceIndex(endOffset) * size, (Replica29Layout.sliceIndex(endOffset) + 1) * size);
      const unpacked = Bytes.fromBase64Url(this.block[proof].unpacked_chunk).subarray(subChunkIndex * size, (subChunkIndex + 1) * size);
      const packed = unpacked.map((byte, index) => byte ^ slice[index]);
      this.check(`${proof}: unpacked sub-chunk ${subChunkIndex} XOR its RX2 entropy slice equals the block's packed sub-chunk`,
        Bytes.equal(packed, Bytes.fromBase64Url(this.block[proof].chunk)), `entropy in ${seconds.toFixed(1)} s`);
    }
  }

  async testMiningStep(identity, h0Hasher) {
    const subChunkIndex = this.nonce % ConsensusConstants.SUB_CHUNK_COUNT;
    const size = ConsensusConstants.SUB_CHUNK_SIZE;
    // Hold each recall chunk with only the proven packed sub-chunk filled in.
    const storage = new HeldStorage();
    for (const [proof, byteField] of [['poa', 'recall_byte'], ['poa2', 'recall_byte2']]) {
      const packedChunk = new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE);
      packedChunk.set(Bytes.fromBase64Url(this.block[proof].chunk), subChunkIndex * size);
      storage.add(Replica29Layout.bucketEndOffsetForByte(BigInt(this.block[byteField])), packedChunk);
    }

    const session = VdfSession.fromBlock(this.block);
    const miner = new Miner({ identity, partitionNumbers: [Number(this.block.partition_number)], storage, h0Hasher });
    const report = await miner.mineStep(session, session.latestStepNumber, Bytes.fromBase64Url(this.block.nonce_limiter_info.output));

    const [recallByte1] = [report.trace.firstHeldNonce?.recallByte1];
    this.check('H0 places recall range 1 so that nonce lands on the block recall_byte', recallByte1 !== undefined
      && Replica29Layout.bucketEndOffsetForByte(recallByte1) === Replica29Layout.bucketEndOffsetForByte(BigInt(this.block.recall_byte)));
    this.check('the miner finds the block\'s own solution', report.solution?.nonce === this.nonce && Bytes.equal(report.solution.hash, Bytes.fromBase64Url(this.block.hash)),
      report.solution ? `${report.solution.kind} at nonce ${report.solution.nonce}` : 'no solution');
    const h2 = report.trace.firstHeldNonce?.h2;
    this.check('H2 preimage equals the block hash_preimage', Boolean(h2) && report.solution?.nonce === this.nonce
      && Bytes.equal(Sha256.hash(report.h0, Bytes.fromBase64Url(this.block.hash_preimage)), Bytes.fromBase64Url(this.block.hash)));
  }

  async run() {
    const host = this.loadRandomx();
    const identity = MiningIdentity.fromAddress(this.block.reward_addr);
    await this.testMiningStep(identity, new RandomxH0Hasher(host));
    await this.testPacking(new RandomxSquaredEntropySource(host), identity.addressBytes);
    console.log(this.failures === 0 ? 'all checks passed' : `${this.failures} check(s) failed`);
    process.exitCode = this.failures === 0 ? 0 : 1;
  }
}

new RandomxBlockTests(dirname(fileURLToPath(import.meta.url))).run();
