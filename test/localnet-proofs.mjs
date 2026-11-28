// test/localnet-proofs.mjs — a stand-in block index for the localnet fixtures, whose
// containing blocks are not saved: shared by the solution and threshold tests.
import { MerklePath } from '../src/blocks/merkle-path.js';
import { Bytes } from '../src/core/bytes.js';

export class LocalnetProofs {
  /**
   * Stands in for the block index: places each of `block`'s chunks where its own proofs
   * put it (MerklePath.walk), with the recall byte its last byte, so the chunk ends just
   * past it, as the localnet's packing has it (block-solution.test.mjs packs with that
   * end). The proofs are checked for consistency, not against the real chain;
   * WeaveBlockIndex is tested on its own.
   */
  static boundsFor(block) {
    const bounds = new Map(); // recall byte (text) -> { start, end, txRoot }
    for (const [proof, byteField] of [['poa', 'recall_byte'], ['poa2', 'recall_byte2']]) {
      if (block[byteField] === undefined || block[byteField] === null) continue;
      const transaction = MerklePath.walk(Bytes.fromBase64Url(block[proof].tx_path));
      const data = MerklePath.walk(Bytes.fromBase64Url(block[proof].data_path));
      const start = BigInt(block[byteField]) + 1n - transaction.start - data.end;
      bounds.set(String(block[byteField]), { start, end: start + transaction.end, txRoot: transaction.rootId });
    }
    return async (byte) => bounds.get(String(byte)) ?? null;
  }
}
