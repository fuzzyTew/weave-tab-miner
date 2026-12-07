// test/node-packing.test.mjs — against real nodes, as the mainnet capture keeps them
// (node_holdings.json.gz): a chunk a node sent in its own replica 2.9 packing unpacks, with real
// RandomX entropy, to the bytes its block's proof carries unpacked (sub-chunk 0 only: one entropy,
// seconds rather than half a minute); and the nodes that listed the chunk in GET /footprints are
// read as holding it. Without a capture holding these, it says so and passes.
// Run: node test/node-packing.test.mjs [fixtures directory]   (default: ./mainnet_fixtures)
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { ChunkPacker, Replica29Layout } from '../src/mining/packing.js';
import { RandomxBundle, RandomxDirectHost } from '../src/mining/randomx.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { Bytes } from '../src/core/bytes.js';
import { TestCase } from './test-case.mjs';

class NodePackingTest extends TestCase {
  async run() {
    const directory = process.argv[2] ?? 'mainnet_fixtures';
    const holdingsFile = join(directory, 'node_holdings.json.gz');
    if (!existsSync(holdingsFile)) {
      console.log(`(no ${holdingsFile}: run scripts/dev-data.mjs after a capture that has it)`);
      return this.finish();
    }
    const holdings = JSON.parse(gunzipSync(readFileSync(holdingsFile)));
    const blocks = JSON.parse(gunzipSync(readFileSync(join(directory, 'blocks.json.gz'))));
    const blockAt = new Map(blocks.map(({ block }) => [block.height, block]));
    this.report(`nodes' footprint answers were captured (${holdings.length} chunks)`, holdings.length > 0);
    const listed = holdings.filter((entry) => entry.holders.length);
    console.log(`${listed.length} of ${holdings.length} chunks listed by some node; ${holdings.filter((entry) => entry.packed).length} fetched in a node's packing`);

    const packed = holdings.find((entry) => entry.packed?.reply?.packing?.startsWith('replica_2_9_'));
    if (!packed) return this.finish();
    const { reply, node } = packed.packed;
    const block = blockAt.get(packed.height);
    const expected = ChunkPacker.padChunk(Bytes.fromBase64Url(block[packed.proof].unpacked_chunk));
    const weaveByte = BigInt(packed.endOffset) - 1n;
    const endOffset = Replica29Layout.storedEndOffset(reply, weaveByte);

    // Real entropy for sub-chunk 0 of the node's address; the rest left zero, and only sub-chunk 0 compared.
    const host = new RandomxDirectHost(RandomxBundle.fromText(readFileSync(new URL('../vendor/randomx-arweave/randomx-arweave.iife.js', import.meta.url), 'utf8')));
    const address = reply.packing.slice('replica_2_9_'.length);
    const firstKey = Bytes.toHex(Replica29Layout.entropyKey(Bytes.fromBase64Url(address), endOffset, 0));
    const zeros = new Uint8Array(ConsensusConstants.REPLICA_2_9_ENTROPY_SIZE);
    const source = { entropy: async (key) => (Bytes.toHex(key) === firstKey ? host.entropy(key) : zeros) };
    const [unpacked] = await ChunkPacker.unpacked([{ bytes: Bytes.fromBase64Url(reply.chunk), endOffset, packing: reply.packing }], source);
    const subChunk = ConsensusConstants.SUB_CHUNK_SIZE;
    this.report(`a chunk ${node} sent in its own packing unpacks to what its block carries (sub-chunk 0, real RandomX)`, Buffer.compare(unpacked.bytes.subarray(0, subChunk), expected.subarray(0, subChunk)) === 0);
    this.finish();
  }
}

await new NodePackingTest().run();
