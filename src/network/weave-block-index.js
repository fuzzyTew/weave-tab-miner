// src/network/weave-block-index.js — which block holds a weave byte, and its tx_root: what a
// chunk's proofs are checked against (BlockSolutionCheck's boundsForByte).
import { Bytes } from '../core/bytes.js';

export class WeaveBlockIndex {
  /**
   * Finds the block holding a byte by binary search over heights: block h holds the bytes
   * from its parent's weave size up to its own (weave_size − block_size to weave_size).
   * `blockAtHeight(h)` resolves block JSON (GET /block/height/{h}: weave_size, block_size,
   * tx_root); `tipHeight` is the highest height to search. About log2(height) fetches
   * (21 on mainnet) for a byte not seen before, each kept, so later bytes in nearby
   * blocks cost a few. A node keeps the whole index (ar_block_index); this light client
   * asks for what it needs, and trusts the blocks it fetches as far as it trusts their
   * source: blocks checked against the chain it follows (by indep_hash) would remove that.
   */
  constructor({ blockAtHeight, tipHeight }) {
    Object.assign(this, { blockAtHeight, tipHeight });
    this.bounds = new Map(); // height -> { height, start, end, txRoot }
  }

  async boundsAt(height) {
    if (!this.bounds.has(height)) {
      const block = await this.blockAtHeight(height);
      const end = BigInt(block.weave_size);
      const txRoot = block.tx_root ? Bytes.fromBase64Url(block.tx_root) : new Uint8Array(0);
      this.bounds.set(height, { height, start: end - BigInt(block.block_size), end, txRoot });
    }
    return this.bounds.get(height);
  }

  /** The block holding weave byte `byte` (BigInt): { height, start, end, txRoot }, or null past the tip. */
  async boundsForByte(byte) {
    let [low, high] = [0, this.tipHeight];
    if ((await this.boundsAt(high)).end <= byte) return null;
    // The lowest height whose weave size passes the byte; empty blocks share their parent's.
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((await this.boundsAt(middle)).end > byte) high = middle;
      else low = middle + 1;
    }
    return this.boundsAt(low);
  }
}
