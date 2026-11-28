// test/weave-block-index.test.mjs — WeaveBlockIndex over a made-up chain of block sizes, some
// empty: each byte is found in the block holding it, in about log2(height) fetches.
// Run: node test/weave-block-index.test.mjs
import { WeaveBlockIndex } from '../src/network/weave-block-index.js';
import { TestCase } from './test-case.mjs';

class WeaveBlockIndexTest extends TestCase {
  /** Blocks 0..count−1 of pseudo-random sizes (every third one empty), as GET /block/height answers. */
  static chain(count) {
    const blocks = [];
    let weaveSize = 0n;
    for (let height = 0; height < count; height++) {
      const blockSize = height % 3 === 1 ? 0n : BigInt((height * 7919) % 5000 + 1);
      weaveSize += blockSize;
      blocks.push({ height, block_size: String(blockSize), weave_size: String(weaveSize), tx_root: btoa(String.fromCharCode(height % 256)).replace(/=+$/, '') });
    }
    return blocks;
  }

  async run() {
    const blocks = WeaveBlockIndexTest.chain(4096);
    let fetches = 0;
    const index = new WeaveBlockIndex({ blockAtHeight: async (height) => { fetches++; return blocks[height]; }, tipHeight: blocks.length - 1 });
    let allFound = true;
    for (const block of blocks.filter((candidate) => candidate.block_size !== '0').filter((_, position) => position % 97 === 0)) {
      const start = BigInt(block.weave_size) - BigInt(block.block_size);
      for (const byte of [start, BigInt(block.weave_size) - 1n]) allFound &&= (await index.boundsForByte(byte))?.height === block.height;
    }
    this.report('every byte tried is found in the block holding it, empty blocks skipped', allFound);
    const before = fetches;
    await index.boundsForByte(BigInt(blocks.at(-1).weave_size) / 3n);
    this.report('a new byte costs at most log2(height) + 1 fetches', fetches - before <= 13, `${fetches - before} fetches`);
    this.report('a byte past the tip has no block', (await index.boundsForByte(BigInt(blocks.at(-1).weave_size))) === null);
    this.finish();
  }
}

await new WeaveBlockIndexTest().run();
