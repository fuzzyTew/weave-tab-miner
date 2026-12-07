// test/chunk-proof.test.mjs — ChunkProof: a chunk agreeing with its tx_path and data_path passes,
// padded with zeros or not; changed bytes, nonzero padding, a data_path from another data root,
// a broken path and missing proofs are each refused with a reason. Proofs built here as
// ar_merkle builds them: a leaf is hash ‖ end offset, its id SHA-256 over each part's SHA-256.
// Run: node test/chunk-proof.test.mjs
import { ChunkProof } from '../src/network/chunk-proof.js';
import { MerklePath } from '../src/blocks/merkle-path.js';
import { DataMerkle } from '../src/wallet/transaction.js';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { TestCase } from './test-case.mjs';

class ChunkProofTest extends TestCase {
  /** A one-chunk transaction in a one-transaction block: its data_path, tx_path, and the chunk. */
  static proofsFor(chunk) {
    const dataLeaf = Bytes.concat(Sha256.hash(chunk), DataMerkle.offsetBytes(chunk.length));
    const dataRoot = MerklePath.nodeId(dataLeaf.subarray(0, 32), dataLeaf.subarray(32));
    const txLeaf = Bytes.concat(dataRoot, DataMerkle.offsetBytes(chunk.length));
    return { dataPath: Bytes.toBase64Url(dataLeaf), txPath: Bytes.toBase64Url(txLeaf) };
  }

  async run() {
    const chunk = new Uint8Array(100_000).map((_, index) => (index * 7) % 256);
    const proofs = ChunkProofTest.proofsFor(chunk);
    const padded = new Uint8Array(262_144);
    padded.set(chunk);
    this.report('a chunk that agrees with its proofs passes', ChunkProof.problem({ unpacked: chunk, ...proofs }) === null);
    this.report('and passes padded with zeros, as unpacking leaves it', ChunkProof.problem({ unpacked: padded, ...proofs }) === null);

    const changed = padded.slice();
    changed[5] ^= 1;
    this.report('changed bytes are refused', /not the chunk its proofs prove/.test(ChunkProof.problem({ unpacked: changed, ...proofs })));
    const dirty = padded.slice();
    dirty[200_000] = 1;
    this.report('nonzero padding is refused', /not zeros/.test(ChunkProof.problem({ unpacked: dirty, ...proofs })));
    const other = ChunkProofTest.proofsFor(new Uint8Array(500).fill(3));
    this.report('a data_path from another data root is refused', /another data root|other than/.test(ChunkProof.problem({ unpacked: chunk, txPath: proofs.txPath, dataPath: other.dataPath })));
    this.report('a broken path is refused', /tx_path/.test(ChunkProof.problem({ unpacked: chunk, txPath: Bytes.toBase64Url(new Uint8Array(70)), dataPath: proofs.dataPath })));
    this.report('a chunk without proofs is refused', /without its proofs/.test(ChunkProof.problem({ unpacked: chunk })));
    this.finish();
  }
}

await new ChunkProofTest().run();
