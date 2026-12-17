// test/chunk-proof.test.mjs — ChunkProof: a chunk agreeing with its tx_path and data_path passes,
// padded with zeros or not; changed bytes, nonzero padding, a data_path from another data root,
// a broken path and missing proofs are each refused with a reason. Proofs built here as
// ar_merkle builds them: a leaf is hash ‖ end offset, its id SHA-256 over each part's SHA-256.
// With a mainnet capture (scripts/mainnet-capture.mjs; the mainnet-fixtures branch), every
// captured block's proof chunks are checked too, and a changed byte must fail on them.
// Run: node test/chunk-proof.test.mjs [fixtures directory]   (default: ./mainnet_fixtures, if there)
import { ChunkProof } from '../src/blocks/chunk-proof.js';
import { MerklePath } from '../src/blocks/merkle-path.js';
import { DataMerkle } from '../src/wallet/transaction.js';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { TestCase } from './test-case.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';

class ChunkProofTest extends TestCase {
  /** A one-chunk transaction in a one-transaction block: its data_path, tx_path, and the chunk. */
  static proofsFor(chunk) {
    const dataLeaf = Bytes.concat(Sha256.hash(chunk), DataMerkle.offsetBytes(chunk.length));
    const dataRoot = MerklePath.nodeId(dataLeaf.subarray(0, 32), dataLeaf.subarray(32));
    const txLeaf = Bytes.concat(dataRoot, DataMerkle.offsetBytes(chunk.length));
    return { dataPath: dataLeaf, txPath: txLeaf };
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
    this.checkMainnet(process.argv[2] ?? 'mainnet_fixtures');
    this.finish();
  }

  /** Real proofs: each captured block's poa and poa2 must pass, and fail with one byte changed. */
  checkMainnet(directory) {
    const file = join(directory, 'blocks.json.gz');
    if (!existsSync(file)) return console.log(`(no mainnet capture at ${file}: real proofs not checked)`);
    const proofs = JSON.parse(gunzipSync(readFileSync(file))).flatMap(({ block }) => [block.poa, block.poa2].filter((poa) => poa?.unpacked_chunk && poa.tx_path));
    const problems = proofs.map((poa) => ChunkProof.problem({ unpacked: Bytes.fromBase64Url(poa.unpacked_chunk), txPath: Bytes.fromBase64Url(poa.tx_path), dataPath: Bytes.fromBase64Url(poa.data_path) })).filter(Boolean);
    this.report(`every captured mainnet proof chunk agrees with its proofs (${proofs.length})`, proofs.length > 0 && problems.length === 0, problems[0]);
    const changed = Bytes.fromBase64Url(proofs[0].unpacked_chunk);
    changed[100] ^= 1;
    this.report('a mainnet chunk with one byte changed is refused', /not the chunk/.test(ChunkProof.problem({ unpacked: changed, txPath: Bytes.fromBase64Url(proofs[0].tx_path), dataPath: Bytes.fromBase64Url(proofs[0].data_path) }) ?? ''));
  }
}

await new ChunkProofTest().run();
