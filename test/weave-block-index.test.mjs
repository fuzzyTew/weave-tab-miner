// test/weave-block-index.test.mjs — WeaveBlockIndex over a made-up chain of block sizes, some
// empty: each byte is found in the block holding it, in about log2(height) fetches; and over
// GET /block_index2's binary entries, where a footprint's many nearby bytes cost a few requests.
// With a mainnet capture holding block_index_<from>_<to>.bin, the real answer is read and
// checked against the captured blocks' weave sizes and tx_roots.
// Run: node test/weave-block-index.test.mjs [fixtures directory]   (default: ./mainnet_fixtures, if there)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Bytes } from '../src/core/bytes.js';
import { ArweaveGateway } from '../src/network/gateway.js';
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

  /** GET /block_index2/{from}/{to}'s answer for `blocks`, as ar_serialize:block_index_to_binary writes it. */
  static indexBinary(blocks, from, to) {
    const parts = [];
    for (const block of blocks.slice(from, to + 1)) {
      let size = BigInt(block.weave_size);
      const sizeBytes = [];
      while (size > 0n) { sizeBytes.unshift(Number(size & 255n)); size >>= 8n; }
      const txRoot = block.block_size === '0' ? [] : [...Bytes.fromBase64Url(block.tx_root)];
      parts.push(...new Uint8Array(48).fill(block.height % 256), sizeBytes.length >> 8, sizeBytes.length & 255, ...sizeBytes, txRoot.length, ...txRoot);
    }
    return new Uint8Array(parts);
  }

  async rangeSource(blocks) {
    const requests = [];
    const index = new WeaveBlockIndex({
      tipHeight: blocks.length - 1, rangeSize: 1000,
      indexRange: async (from, to) => {
        if (to - from + 1 > 1000) throw new Error('range too big');
        requests.push(to - from + 1);
        return WeaveBlockIndex.entriesFromBinary(WeaveBlockIndexTest.indexBinary(blocks, from, to));
      },
    });
    const decoded = WeaveBlockIndex.entriesFromBinary(WeaveBlockIndexTest.indexBinary(blocks, 5, 7));
    this.report('binary entries decode to each block\'s weave size, oldest first', decoded.map((entry) => String(entry.weaveSize)).join() === blocks.slice(5, 8).map((block) => block.weave_size).join());
    this.report('a block without transactions has an empty tx_root', decoded[2].txRoot.length === 0 && decoded[0].txRoot.length === 1);
    this.report('an answer cut inside an entry is an error, not a short index', (() => { try { WeaveBlockIndex.entriesFromBinary(WeaveBlockIndexTest.indexBinary(blocks, 5, 7).subarray(0, 60)); return false; } catch { return true; } })());

    // A footprint's bytes: 64 spread through a stretch of blocks, as a fill checks them.
    const stretch = blocks.slice(2000, 2600).filter((block) => block.block_size !== '0');
    let allFound = true;
    for (const block of stretch.filter((_, position) => position % 6 === 0)) {
      const found = await index.boundsForByte(BigInt(block.weave_size) - 1n);
      allFound &&= found?.height === block.height && Bytes.equal(found.txRoot, Bytes.fromBase64Url(block.tx_root));
    }
    this.report('over the index, every byte tried is found in its block with its tx_root', allFound);
    const entriesFetched = requests.reduce((sum, count) => sum + count, 0);
    this.report('a stretch of nearby bytes costs one search and a range or two', requests.length <= 16 && entriesFetched <= 2100, `${requests.length} requests, ${entriesFetched} entries`);
    this.report('over the index, a byte past the tip has no block', (await index.boundsForByte(BigInt(blocks.at(-1).weave_size))) === null);
  }

  /** A gateway's weaveBlockIndex reads /info and /block_index2 through its own requests, made once. */
  async throughGateway(blocks) {
    const paths = [];
    const gateway = new ArweaveGateway({
      gatewayUrls: ['https://example.test'], learnHoldings: false,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === '/info') return new Response(JSON.stringify({ height: blocks.length - 1 }));
        const [from, to] = path.match(/^\/block_index2\/(\d+)\/(\d+)$/).slice(1).map(Number);
        return new Response(WeaveBlockIndexTest.indexBinary(blocks, from, to));
      },
    });
    const block = blocks[3002]; // not an empty one (every third is)
    const [first, second] = await Promise.all([gateway.weaveBlockIndex(), gateway.weaveBlockIndex()]);
    const found = await first.boundsForByte(BigInt(block.weave_size) - 1n);
    this.report('a gateway\'s block index is made once, from /info and /block_index2', first === second && found?.height === 3002 && paths.filter((path) => path === '/info').length === 1, paths.slice(0, 3).join(' '));
  }

  /** The captured /block_index2 answer agrees with the captured blocks, height by height. */
  checkMainnet(directory) {
    const name = existsSync(directory) && readdirSync(directory).find((file) => /^block_index_\d+_\d+\.bin$/.test(file));
    if (!name) return console.log(`(no block index in ${directory}: the real answer not read)`);
    const [from] = name.match(/\d+/g).map(Number);
    const entries = WeaveBlockIndex.entriesFromBinary(new Uint8Array(readFileSync(`${directory}/${name}`)));
    const blocks = new Map(JSON.parse(gunzipSync(readFileSync(`${directory}/blocks.json.gz`))).map(({ block }) => [Number(block.height), block]));
    const compared = entries.map((entry, position) => [entry, blocks.get(from + position)]).filter(([, block]) => block);
    const agree = compared.every(([entry, block]) => String(entry.weaveSize) === block.weave_size && Bytes.toBase64Url(entry.txRoot) === (block.tx_root ?? '') && Bytes.toBase64Url(entry.hash) === block.indep_hash);
    this.report('mainnet: each /block_index2 entry, oldest first, is its block\'s hash, weave size and tx_root', compared.length > 0 && agree, `${compared.length} blocks`);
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
    await this.rangeSource(blocks);
    await this.throughGateway(blocks);
    this.checkMainnet(process.argv[2] ?? 'mainnet_fixtures');
    this.finish();
  }
}

await new WeaveBlockIndexTest().run();
