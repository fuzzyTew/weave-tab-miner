// src/network/weave-block-index.js — which block holds a weave byte, and its tx_root: what a
// chunk's proofs are checked against (ChunkProof, BlockSolutionCheck's boundsForByte).
import { Bytes } from '../core/bytes.js';

export class WeaveBlockIndex {
  /**
   * Finds the block holding a byte by binary search over heights: block h holds the bytes
   * from its parent's weave size up to its own (weave_size − block_size to weave_size).
   * A node keeps the whole index (ar_block_index); this light client asks for what it
   * needs, and trusts the entries it fetches as far as it trusts their source: entries
   * checked against the chain it follows (by indep_hash) would remove that.
   *
   * Two sources, either or both:
   * - `indexRange(from, to)` resolves block index entries for heights from..to inclusive,
   *   oldest first: [{ hash, weaveSize (BigInt), txRoot (bytes) }] (GET
   *   /block_index2/{from}/{to}, read by entriesFromBinary; a node answers at most
   *   `rangeSize` (MAX_BLOCK_INDEX_RANGE_SIZE, 10,000) at once). The search asks for two
   *   entries at a time (a block and its parent: about 100 bytes), and once a byte is
   *   found the whole range around it is loaded, so a fill's footprint (1024 chunks in
   *   about as many nearby blocks) costs a few requests rather than thousands.
   * - `blockAtHeight(h)` resolves block JSON (GET /block/height/{h}: weave_size,
   *   block_size, tx_root), a few kilobytes each.
   * `tipHeight` is the highest height to search.
   */
  constructor({ blockAtHeight = null, indexRange = null, tipHeight, rangeSize = 10_000 }) {
    Object.assign(this, { blockAtHeight, indexRange, tipHeight, rangeSize });
    this.bounds = new Map(); // height -> { height, start, end, txRoot }
    this.loadedRanges = []; // { from, to }: heights whose bounds are all known
  }

  /**
   * Block index entries from GET /block_index2's binary answer: each is the block hash
   * (48 bytes), its weave size (a 2-byte length, then that many big-endian bytes) and its
   * tx_root (a 1-byte length, then that many bytes; empty for a block without
   * transactions), as ar_serialize:block_index_to_binary writes them. Oldest first.
   */
  static entriesFromBinary(bytes) {
    const entries = [];
    let position = 0;
    const take = (count) => {
      if (position + count > bytes.length) throw new Error(`block index answer ends inside an entry (byte ${position} of ${bytes.length})`);
      const part = bytes.subarray(position, position + count);
      position += count;
      return part;
    };
    while (position < bytes.length) {
      const hash = take(48);
      const weaveSizeLength = (bytes[position] << 8) | bytes[position + 1];
      take(2);
      const weaveSize = Bytes.toBigInt(take(weaveSizeLength));
      const txRoot = take(take(1)[0]);
      entries.push({ hash, weaveSize, txRoot });
    }
    return entries;
  }

  /** Bounds of heights from..to (inclusive) from the index, keeping each; from > 0 also needs from − 1's size. */
  async loadRange(from, to) {
    const first = Math.max(0, from - 1);
    const entries = await this.indexRange(first, to);
    if (entries.length !== to - first + 1) throw new Error(`asked for block index entries ${first} to ${to}, and got ${entries.length}`);
    let start = from === 0 ? 0n : entries[0].weaveSize;
    for (let height = from; height <= to; height++) {
      const entry = entries[height - first];
      this.bounds.set(height, { height, start, end: entry.weaveSize, txRoot: entry.txRoot });
      start = entry.weaveSize;
    }
    return this.bounds.get(to);
  }

  async boundsAt(height) {
    if (this.bounds.has(height)) return this.bounds.get(height);
    if (this.indexRange) return this.loadRange(height, height);
    const block = await this.blockAtHeight(height);
    const end = BigInt(block.weave_size);
    const txRoot = block.tx_root ? Bytes.fromBase64Url(block.tx_root) : new Uint8Array(0);
    this.bounds.set(height, { height, start: end - BigInt(block.block_size), end, txRoot });
    return this.bounds.get(height);
  }

  /** The loaded range holding `byte`, if one does: { from, to }. */
  loadedRangeFor(byte) {
    return this.loadedRanges.find(({ from, to }) => this.bounds.get(from).start <= byte && byte < this.bounds.get(to).end);
  }

  /** The block holding weave byte `byte` (BigInt): { height, start, end, txRoot }, or null past the tip. */
  async boundsForByte(byte) {
    const loaded = this.loadedRangeFor(byte);
    let [low, high] = loaded ? [loaded.from, loaded.to] : [0, this.tipHeight];
    if (!loaded && (await this.boundsAt(high)).end <= byte) return null;
    // The lowest height whose weave size passes the byte; empty blocks share their parent's.
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((await this.boundsAt(middle)).end > byte) high = middle;
      else low = middle + 1;
    }
    if (this.indexRange && !loaded) await this.loadRangeAround(low);
    return this.boundsAt(low);
  }

  /** Loads the whole range of `rangeSize` heights around `height`, so nearby bytes are found without asking. */
  async loadRangeAround(height) {
    const span = this.rangeSize - 1; // one entry of each answer is the parent of its first block
    const from = Math.floor(height / span) * span;
    const to = Math.min(this.tipHeight, from + span - 1);
    await this.loadRange(from, to);
    this.loadedRanges.push({ from, to });
  }
}
