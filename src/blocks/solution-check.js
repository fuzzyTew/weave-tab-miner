// src/blocks/solution-check.js — checks a block's solution before anyone trusts it: a co-signer
// before signing a block it did not mine, and a group checking a member's share (a
// solution against an easier difficulty). The same rules a node applies in ar_block and
// ar_poa, except where noted.
import { Bytes } from '../core/bytes.js';
import { ConsensusConstants } from '../core/constants.js';
import { Sha256 } from '../core/sha256.js';
import { Difficulty } from '../mining/difficulty.js';
import { MiningMath } from '../mining/mining-math.js';
import { Replica29Layout } from '../mining/packing.js';
import { MerklePath } from './merkle-path.js';
import { NetworkRules } from './network-rules.js';
import { BlockSolution } from './solution.js';

export class BlockSolutionCheck {
  /**
   * Checks, in order of cost: the chunk hashes; that each chunk's proofs place it in the
   * weave (tx_path down to the transaction's data root, data_path down to the chunk);
   * that H0 puts the recall byte in range 1 (and range 2) for the nonce; that each
   * packed sub-chunk is its unpacked bytes packed for the miner's address; that H1 (and
   * H2) give the block's hash; and that the hash beats the difficulty.
   *
   * `h0Hasher` and `entropySource` are RandomX's (src/mining/randomx.js): H0 takes one
   * RandomX hash, each sub-chunk's packing one 8 MiB entropy (about a second each).
   * `boundsForByte(byte)` answers the block holding a weave byte, { start, end, txRoot }
   * (WeaveBlockIndex in src/network): the proofs are only as good as that tx_root, since
   * without it an invented chunk with self-consistent proofs could be ground cheaply
   * until its hash passes. Left null, the proofs are reported unchecked, not passed.
   * `rules` (NetworkRules) says whether the network checks recall ranges and difficulty.
   *
   * Approximation: the range bound is the block's zone_upper_bound (as VdfSession does),
   * and the proofs follow the basic Merkle ruleset (MerklePath); the nonce limiter info
   * itself (that the VDF output follows the parent's) is ChainFollower's to check.
   */
  constructor({ h0Hasher, entropySource, boundsForByte = null, rules = NetworkRules.MAINNET }) {
    Object.assign(this, { h0Hasher, entropySource, boundsForByte, rules });
  }

  /**
   * Checks `block` (block JSON) mined on a parent whose VDF seed is `seed` (bytes), against
   * `diff` (BigInt; the block's own by default, a share's easier one for a share).
   * Answers { problem (text, or null if every check run passed), unchecked (checks that
   * could not be run, by name: the proofs without boundsForByte), notRequired (checks
   * this network's rules skip) }. Trust a solution only with no problem and nothing
   * unchecked.
   */
  async check(block, { seed, diff = BigInt(block.diff) }) {
    const [unchecked, notRequired] = [[], []];
    try {
      const problem = await this.firstProblem(block, { seed, diff, unchecked, notRequired });
      return { problem, unchecked, notRequired };
    } catch (error) {
      return { problem: `the solution could not be read: ${error.message}`, unchecked, notRequired };
    }
  }

  /** The chunks a solution names: [{ proof, recallByte, unpacked, packed }], one or two. */
  static chunks(block) {
    const twoChunks = block.recall_byte2 !== undefined && block.recall_byte2 !== null;
    return [['poa', 'recall_byte', 'chunk_hash', 'unpacked_chunk_hash'], ...(twoChunks ? [['poa2', 'recall_byte2', 'chunk2_hash', 'unpacked_chunk2_hash']] : [])]
      .map(([proof, byteField, packedHashField, unpackedHashField]) => ({
        proof: block[proof], recallByte: BigInt(block[byteField]),
        packed: Bytes.fromBase64Url(block[proof].chunk), unpacked: Bytes.fromBase64Url(block[proof].unpacked_chunk ?? ''),
        packedHash: block[packedHashField], unpackedHash: block[unpackedHashField],
      }));
  }

  async firstProblem(block, { seed, diff, unchecked, notRequired }) {
    const chunks = BlockSolutionCheck.chunks(block);
    const nonce = Number(Bytes.toBigInt(Bytes.fromBase64Url(block.nonce)));
    const addressBytes = Bytes.fromBase64Url(block.reward_addr);

    for (const [index, chunk] of chunks.entries()) {
      if (chunk.packed.length !== ConsensusConstants.SUB_CHUNK_SIZE) return `chunk ${index + 1}'s packed sub-chunk is ${chunk.packed.length} bytes, not ${ConsensusConstants.SUB_CHUNK_SIZE}`;
      if (Bytes.toBase64Url(Sha256.hash(chunk.packed)) !== chunk.packedHash) return `chunk ${index + 1}'s packed sub-chunk does not match its hash`;
      if (Bytes.toBase64Url(Sha256.hash(chunk.unpacked)) !== chunk.unpackedHash) return `chunk ${index + 1}'s unpacked chunk does not match its hash`;
    }

    // The proofs: where each chunk lies, and so the end offset its packing used.
    for (const [index, chunk] of chunks.entries()) {
      if (!this.boundsForByte) {
        unchecked.push(`chunk ${index + 1}'s proofs`);
        continue;
      }
      const proven = await this.provenChunk(chunk);
      if (proven.problem) return `chunk ${index + 1}: ${proven.problem}`;
      chunk.absoluteEndOffset = proven.absoluteEndOffset;
    }

    const h0 = await this.h0Hasher.hash(MiningMath.h0Preimage(Bytes.fromBase64Url(block.nonce_limiter_info.output), Number(block.partition_number), seed, addressBytes, Number(block.packing_difficulty)));
    if (this.rules.recallRangeChecked) {
      const rangeStarts = MiningMath.recallRangeStarts(h0, Number(block.partition_number), BigInt(block.nonce_limiter_info.zone_upper_bound));
      for (const [index, chunk] of chunks.entries()) {
        const [expected] = MiningMath.recallByteForNonce(rangeStarts[index], nonce);
        if (Replica29Layout.bucketEndOffsetForByte(expected) !== Replica29Layout.bucketEndOffsetForByte(chunk.recallByte)) return `recall byte ${index + 1} is not where H0 puts nonce ${nonce} in range ${index + 1}`;
      }
    } else {
      notRequired.push('recall ranges');
    }

    for (const [index, chunk] of chunks.entries()) {
      const chunkJson = { chunk: chunk.proof.unpacked_chunk, ...(chunk.absoluteEndOffset !== undefined ? { absolute_end_offset: chunk.absoluteEndOffset.toString() } : {}) };
      const { packedSubChunk } = await BlockSolution.provenSubChunk({ addressBytes, recallByte: chunk.recallByte, chunkJson, nonce, entropySource: this.entropySource });
      if (!Bytes.equal(packedSubChunk, chunk.packed)) return `chunk ${index + 1}'s packed sub-chunk is not its data packed for ${block.reward_addr.slice(0, 8)}…`;
    }

    const h1 = MiningMath.h1(h0, nonce, chunks[0].packed);
    const solution = chunks.length === 2 ? MiningMath.h2(h1.hash, chunks[1].packed, h0) : h1;
    if (Bytes.toBase64Url(solution.hash) !== block.hash) return `the block's hash is not the ${chunks.length === 2 ? 'H2' : 'H1'} of its chunks`;
    if (this.rules.difficultyChecked) {
      if (!Difficulty.passes(solution.hash, chunks.length === 1, diff, Number(block.packing_difficulty))) return 'the hash does not beat the difficulty';
    } else {
      notRequired.push('difficulty');
    }
    return null;
  }

  /**
   * Follows a chunk's tx_path from the tx_root of the block holding its recall byte, then
   * its data_path from that transaction's data root; the leaf must be the chunk's own id
   * (SHA-256 of its bytes, without the padding replica 2.9 adds to small chunks).
   * Answers { absoluteEndOffset } or { problem }.
   */
  async provenChunk(chunk) {
    const bounds = await this.boundsForByte(chunk.recallByte);
    if (!bounds) return { problem: `no block found holding byte ${chunk.recallByte}` };
    const blockOffset = chunk.recallByte - bounds.start;
    const transaction = MerklePath.validate(bounds.txRoot, blockOffset, 0n, bounds.end - bounds.start, Bytes.fromBase64Url(chunk.proof.tx_path));
    if (transaction.problem) return { problem: `tx_path: ${transaction.problem}` };
    const data = MerklePath.validate(transaction.leaf, blockOffset - transaction.start, 0n, transaction.end - transaction.start, Bytes.fromBase64Url(chunk.proof.data_path));
    if (data.problem) return { problem: `data_path: ${data.problem}` };
    const chunkLength = Number(data.end - data.start);
    if (chunkLength > chunk.unpacked.length || !Bytes.equal(Sha256.hash(chunk.unpacked.subarray(0, chunkLength)), data.leaf)) return { problem: 'the proofs prove a different chunk' };
    if (chunk.unpacked.subarray(chunkLength).some((byte) => byte !== 0)) return { problem: 'the padding after the chunk is not zeros' };
    return { absoluteEndOffset: bounds.start + transaction.start + data.end };
  }
}
