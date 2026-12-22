// test/packing-affinity.test.mjs — PackingAffinity keeps a footprint's chunks to few node packings:
// holders whose address is warm come first, nodes sharing an address come before lone ones, and
// once the warm addresses are full other holders wait behind the gateways; over a gateway, a
// footprint's chunks from eight nodes of eight addresses then come in at most three packings.
// Run: node test/packing-affinity.test.mjs
import { PackingAffinity } from '../src/network/packing-affinity.js';
import { ArweaveGateway } from '../src/network/gateway.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { Replica29Layout } from '../src/mining/packing.js';
import { TestCase } from './test-case.mjs';

class PackingAffinityTest extends TestCase {
  static address(index) {
    return String.fromCharCode(65 + index).repeat(43);
  }

  async run() {
    const affinity = new PackingAffinity({ addressesPerFootprint: 2 });
    affinity.served('http://a1', 'f', `replica_2_9_${PackingAffinityTest.address(0)}`);
    affinity.addressOf.set('http://b1', PackingAffinityTest.address(1));
    affinity.addressOf.set('http://b2', PackingAffinityTest.address(1));
    affinity.addressOf.set('http://c1', PackingAffinityTest.address(2));
    const room = affinity.order(['http://c1', 'http://x', 'http://b1', 'http://a1', 'http://b2'], 'f');
    // Room for one more address (2 allowed, 1 warm): the one most holders share; the others wait behind the gateways.
    this.report('warm address first, then as many new ones as there is room for, the most shared first', room.first.join() === 'http://a1,http://b1,http://b2' && room.deferred.join() === 'http://c1,http://x', JSON.stringify(room));
    affinity.served('http://b1', 'f', `replica_2_9_${PackingAffinityTest.address(1)}`);
    const full = affinity.order(['http://c1', 'http://b2', 'http://a1'], 'f');
    this.report('once the warm addresses are full, other holders wait behind the gateways', full.first.join() === 'http://b2,http://a1' && full.deferred.join() === 'http://c1', JSON.stringify(full));
    this.report('another footprint starts cold', affinity.order(['http://c1'], 'g').deferred.length === 0);
    affinity.served('http://g1', 'f', 'unpacked');
    this.report('an unpacked reply warms nothing', !affinity.addressOf.has('http://g1'));

    // Over a gateway: eight nodes with eight addresses all hold a footprint; its chunks come in few packings.
    const nodes = Array.from({ length: 8 }, (_, index) => `http://10.0.0.${index}:1984`);
    const packingsUsed = new Set();
    const gateway = new ArweaveGateway({ gatewayUrls: ['https://gateway.test'], fetchImpl: async (url, { headers } = {}) => {
      const { origin, pathname } = new URL(url);
      if (pathname.startsWith('/footprints/')) return new Response(JSON.stringify({ intervals: [['0', String(2 ** 40)]] }));
      const index = nodes.indexOf(origin);
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (index < 0) return new Response(JSON.stringify({ chunk: '', packing: 'unpacked' }));
      const packing = `replica_2_9_${PackingAffinityTest.address(index)}`;
      return new Response(JSON.stringify({ chunk: '', packing, headersSeen: headers }));
    } });
    gateway.preferPeers(nodes);
    const sectorChunks = ConsensusConstants.REPLICA_2_9_ENTROPY_COUNT / BigInt(ConsensusConstants.SUB_CHUNK_COUNT);
    const partitionStart = 65n * ConsensusConstants.PARTITION_SIZE;
    // Chunks of one footprint: the same bucket in successive sectors.
    const ends = Array.from({ length: 40 }, (_, sector) => Replica29Layout.paddedEndOffset(partitionStart + (BigInt(sector + 2) * sectorChunks + 5n) * BigInt(ConsensusConstants.DATA_CHUNK_SIZE)));
    // Counted from the chunks returned: side probes that only learn a node's packing are not used for packing.
    for (let start = 0; start < ends.length; start += 4) for (const reply of await Promise.all(ends.slice(start, start + 4).map((end) => gateway.chunkJson(end)))) packingsUsed.add(reply.packing);
    this.report('a footprint\'s chunks from eight nodes of eight addresses come in at most three packings', packingsUsed.size <= 3, [...packingsUsed].map((packing) => packing.slice(12, 13)).join());
    // A node whose holdings are unknown (it answers /footprints 400, as one older than release 89 does) waits behind the gateways.
    const chunkAsks = [];
    const mixed = new ArweaveGateway({ gatewayUrls: ['https://gateway.test'], fetchImpl: async (url) => {
      const { host, pathname } = new URL(url);
      if (pathname.startsWith('/footprints/')) return new Response('Request type not found.', { status: 400 });
      chunkAsks.push(host);
      return new Response(JSON.stringify({ chunk: '', packing: 'unpacked' }));
    } });
    mixed.preferPeers(['http://old.test:1984']);
    await mixed.chunkJson(ends[0]);
    this.report('a node whose holdings are unknown is asked after the gateways', chunkAsks[0] === 'gateway.test', chunkAsks.join());

    // Footprints worked side by side each pick a node not already busy with another: with one packing a footprint,
    // the first footprint warms the best node, and the second goes to the next rather than piling onto it.
    const spread = new PackingAffinity({ addressesPerFootprint: 1 });
    const urls = ['http://a.test', 'http://b.test', 'http://c.test'];
    urls.forEach((url, index) => spread.served(url, 'warmup', `replica_2_9_${'abc'[index]}`));
    spread.warm.delete('warmup');
    const firstPick = spread.order(urls, 'f1').first[0];
    spread.served(firstPick, 'f1', `replica_2_9_${spread.addressOf.get(firstPick)}`);
    const secondPick = spread.order(urls, 'f2').first[0];
    this.report('a second footprint is served by another node than the first', firstPick !== secondPick, `${firstPick}, ${secondPick}`);

    // A holder whose packing is unknown is deferred once a footprint is full; probed once, one sharing the warm address joins the first.
    const cluster = new PackingAffinity({ addressesPerFootprint: 1 });
    cluster.served('http://n1.test', 'f', 'replica_2_9_op');
    const before = cluster.order(['http://n1.test', 'http://n2.test'], 'f');
    const probes = cluster.toProbe(before.deferred);
    cluster.learned('http://n2.test', 'replica_2_9_op');
    const after = cluster.order(['http://n1.test', 'http://n2.test'], 'f');
    this.report('an unknown holder is probed once, and sharing the warm address it is asked first', before.deferred.includes('http://n2.test') && probes.join() === 'http://n2.test' && cluster.toProbe(['http://n2.test']).length === 0 && after.first.includes('http://n2.test') && cluster.warm.get('f').size === 1);

    // Positions walking four footprints at once: each four in a row are four consecutive buckets of one sector,
    // every position is still walked once, and the first 1,024 × 4 cover exactly four footprints.
    const walkStart = 65n * ConsensusConstants.PARTITION_SIZE;
    const chunk = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const side = [];
    for (const byte of Replica29Layout.entropySharingPositions(walkStart, walkStart + ConsensusConstants.PARTITION_SIZE, { footprintsAtOnce: 4 })) {
      side.push(byte);
      if (side.length >= 4 * 1100) break;
    }
    const plain = [...(function* () { let n = 0; for (const byte of Replica29Layout.entropySharingPositions(walkStart, walkStart + ConsensusConstants.PARTITION_SIZE)) { if (n++ >= 8 * 1100) break; yield byte; } })()];
    this.report('four at once walks four consecutive buckets per sector', side[1] - side[0] === chunk && side[3] - side[0] === 3n * chunk && side[4] - side[0] === ConsensusConstants.entropySectorSize);
    const sectors = Number(ConsensusConstants.PARTITION_SIZE / ConsensusConstants.entropySectorSize) + 1;
    const groupLength = side.findIndex((byte) => byte === walkStart + 4n * chunk);
    const firstGroup = new Set(side.slice(0, groupLength).map(String));
    const plainFour = new Set(plain.filter((byte) => (byte - walkStart) % ConsensusConstants.entropySectorSize < 4n * chunk).map(String));
    this.report('its first group is exactly the four footprints one at a time would walk first', groupLength > 0 && groupLength <= 4 * sectors && [...plainFour].every((byte) => firstGroup.has(byte)) && firstGroup.size === groupLength, `${groupLength} positions`);
    this.finish();
  }
}

await new PackingAffinityTest().run();
