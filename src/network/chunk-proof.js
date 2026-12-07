// src/network/chunk-proof.js — whether a fetched chunk agrees with the Merkle proofs sent with it.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { MerklePath } from '../blocks/merkle-path.js';

export class ChunkProof {
  /**
   * A chunk from GET /chunk comes with `tx_path` (from its block's tx_root to its
   * transaction's data root) and `data_path` (from that data root to the chunk). problem()
   * checks they agree with each other and with the chunk: the data root `data_path` starts
   * from must be the leaf `tx_path` proves, and `data_path`'s leaf must be SHA-256 of the
   * chunk's bytes (as long as the leaf's bounds say), any bytes after them zeros (the padding
   * replica 2.9 packing adds, which unpacking leaves). It answers null, or what disagrees.
   *
   * This catches garbage, truncated data and a wrong unpack (a node's packing undone with
   * the wrong address) from any source. It cannot catch a forged set of proofs: that needs
   * `tx_path` checked against the tx_root of the block holding the chunk
   * (SolutionCheck.provenChunk does, for a block's own chunks), and a fill's 1024 chunks of a
   * footprint sit in about as many blocks, so that waits on a cheap block index.
   *
   * A path with a rebased branch (offset_rebase_support_ruleset, since 2.7, as bundles use)
   * is not followed by MerklePath, so such a chunk passes unchecked rather than being
   * refused: refusing would drop real data.
   */
  /** Whether MerklePath gave up on a path it does not follow (a rebased branch) rather than finding it wrong. */
  static unfollowable(walked) {
    return /not supported here/.test(walked.problem ?? '');
  }

  static problem({ unpacked, txPath, dataPath }) {
    if (!txPath || !dataPath) return 'it came without its proofs (tx_path and data_path)';
    const transaction = MerklePath.walk(Bytes.fromBase64Url(txPath));
    if (ChunkProof.unfollowable(transaction)) return null;
    if (transaction.problem) return `tx_path: ${transaction.problem}`;
    const dataPathBytes = Bytes.fromBase64Url(dataPath);
    if (!Bytes.equal(MerklePath.claimedRoot(dataPathBytes), transaction.leaf)) return 'data_path starts from a data root other than the one tx_path proves';
    const data = MerklePath.walk(dataPathBytes);
    if (ChunkProof.unfollowable(data)) return null;
    if (data.problem) return `data_path: ${data.problem}`;
    const chunkLength = Number(data.end - data.start);
    if (chunkLength > unpacked.length) return `the proofs prove ${chunkLength} bytes, and it has ${unpacked.length}`;
    if (!Bytes.equal(Sha256.hash(unpacked.subarray(0, chunkLength)), data.leaf)) return 'its bytes are not the chunk its proofs prove';
    if (unpacked.subarray(chunkLength).some((byte) => byte !== 0)) return 'the bytes after the chunk are not zeros';
    return null;
  }
}
