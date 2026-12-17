// src/blocks/chunk-proof.js — whether a fetched chunk agrees with the Merkle proofs sent with it.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { MerklePath } from './merkle-path.js';

export class ChunkProof {
  /**
   * A chunk from GET /chunk or /chunk2 comes with `tx_path` (from its block's tx_root to its
   * transaction's data root) and `data_path` (from that data root to the chunk), given to
   * check() as bytes (`txPath`, `dataPath`; ChunkAnswer decodes them once). check()
   * follows both: the data root `data_path` starts from must be the leaf `tx_path` proves,
   * and `data_path`'s leaf must be SHA-256 of the chunk's bytes (as long as the leaf's
   * bounds say), any bytes after them zeros (the padding replica 2.9 packing adds, which
   * unpacking leaves). It answers { problem } (null, or what disagrees) and, when placed,
   * the chunk's absoluteEndOffset.
   *
   * Without `bounds` this catches garbage, truncated data and a wrong unpack (a node's
   * packing undone with the wrong address) from any source, but not a forged set of
   * proofs. With `bounds` ({ start, end, txRoot }: the block holding weave byte `byte`,
   * from WeaveBlockIndex) `tx_path` is followed from that block's tx_root toward `byte`,
   * so the chunk is proven to be the weave's own bytes there, as far as that tx_root is
   * trusted (SolutionCheck does this for a block's own chunks).
   *
   * A path with a rebased branch (offset_rebase_support_ruleset, since 2.7, as bundles use)
   * is not followed by MerklePath, so such a chunk passes unchecked rather than being
   * refused: refusing would drop real data.
   */
  /** Whether MerklePath gave up on a path it does not follow (a rebased branch) rather than finding it wrong. */
  static unfollowable(walked) {
    return /not supported here/.test(walked.problem ?? '');
  }

  /** check()'s problem alone: null, or what disagrees. */
  static problem(proofs) {
    return ChunkProof.check(proofs).problem;
  }

  static check({ unpacked, txPath, dataPath, bounds = null, byte = null }) {
    if (!txPath || !dataPath) return { problem: 'it came without its proofs (tx_path and data_path)' };
    const txPathBytes = txPath; // bytes (ChunkAnswer's): the proofs as served, decoded once
    const dataPathBytes = dataPath;
    const blockOffset = bounds ? byte - bounds.start : null;

    const transaction = bounds ? MerklePath.validate(bounds.txRoot, blockOffset, 0n, bounds.end - bounds.start, txPathBytes) : MerklePath.walk(txPathBytes);
    if (ChunkProof.unfollowable(transaction)) return { problem: null };
    if (transaction.problem) return { problem: `tx_path: ${transaction.problem}` };
    if (!bounds && !Bytes.equal(MerklePath.claimedRoot(dataPathBytes), transaction.leaf)) return { problem: 'data_path starts from a data root other than the one tx_path proves' };

    const data = bounds ? MerklePath.validate(transaction.leaf, blockOffset - transaction.start, 0n, transaction.end - transaction.start, dataPathBytes) : MerklePath.walk(dataPathBytes);
    if (ChunkProof.unfollowable(data)) return { problem: null };
    if (data.problem) return { problem: `data_path: ${data.problem}` };

    const chunkLength = Number(data.end - data.start);
    if (chunkLength > unpacked.length) return { problem: `the proofs prove ${chunkLength} bytes, and it has ${unpacked.length}` };
    if (!Bytes.equal(Sha256.hash(unpacked.subarray(0, chunkLength)), data.leaf)) return { problem: 'its bytes are not the chunk its proofs prove' };
    if (unpacked.subarray(chunkLength).some((value) => value !== 0)) return { problem: 'the bytes after the chunk are not zeros' };
    return { problem: null, ...(bounds ? { absoluteEndOffset: bounds.start + transaction.start + data.end } : {}) };
  }
}
