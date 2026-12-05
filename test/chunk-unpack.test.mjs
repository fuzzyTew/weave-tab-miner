// test/chunk-unpack.test.mjs — a chunk a node sends in its own replica 2.9 packing comes back to
// the chunk itself (padded with zeros, as packing pads it) through ChunkPacker.unpacked, so it
// can be packed for us; unpacked ones pass as they are, other packings come back null; and
// nodes, not gateways, are asked for any packing. Stub entropy: XOR is the same either way.
// Run: node test/chunk-unpack.test.mjs
import { ChunkPacker, StubEntropySource } from '../src/mining/packing.js';
import { MiningIdentity } from '../src/mining/identity.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { ArweaveGateway } from '../src/network/gateway.js';
import { TestCase } from './test-case.mjs';

class ChunkUnpackTest extends TestCase {
  async run() {
    const nodeAddress = 'wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4';
    const entropySource = new StubEntropySource();
    const endOffset = ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD + 5n * BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const original = new Uint8Array(100_000).map((_, index) => index % 251);
    const [packedByNode] = await new ChunkPacker(MiningIdentity.fromAddress(nodeAddress), entropySource).packChunks([{ bytes: original, endOffset }]);
    const [fromNode, plain, other] = await ChunkPacker.unpacked([
      { bytes: packedByNode, endOffset, packing: `replica_2_9_${nodeAddress}` },
      { bytes: original, endOffset, packing: 'unpacked' },
      { bytes: original, endOffset, packing: `spora_2_6_${nodeAddress}` },
    ], entropySource);
    const padded = ChunkPacker.padChunk(original);
    this.report('a chunk in a node\'s own replica 2.9 packing unpacks to the chunk, padded', fromNode.packing === 'unpacked' && Buffer.compare(fromNode.bytes, padded) === 0);
    this.report('an unpacked chunk passes as it is', plain.bytes === original);
    this.report('a packing that cannot be undone here comes back null', other === null);

    const sent = [];
    const gateway = new ArweaveGateway({ gatewayUrls: ['https://gateway.test'], learnHoldings: false, fetchImpl: async (url, { headers }) => {
      sent.push(`${new URL(url).host} ${headers['x-packing'] ?? '-'}`);
      return new Response('', { status: 404 });
    } });
    gateway.preferPeers(['http://node.test:1984']);
    await gateway.chunkJson(endOffset).catch(() => {});
    this.report('nodes are asked for any packing, gateways as before', sent.includes('node.test:1984 any') && sent.includes('gateway.test -'), sent.join(', '));
    this.finish();
  }
}

await new ChunkUnpackTest().run();
