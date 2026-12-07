// test/arweave-sources.test.mjs — ArweaveSources with stand-in directories: a request the usual
// gateways answer never widens; one they fail widens once (ar.io's gateways added, answering
// peers preferred, gathered nodes after) and is tried again; a fill whose chunks have few holders
// looks for more nodes, at most once a while, and adds only new ones; PeerDirectory.discoverMore
// probes only nodes it has not probed. Run: node test/arweave-sources.test.mjs
import { PeerDirectory } from '../src/network/peers.js';
import { ArweaveSources } from '../src/network/arweave-sources.js';
import { TestCase } from './test-case.mjs';

class ArweaveSourcesTest extends TestCase {
  async run() {
    const gateway = { gatewayUrls: ['https://usual.test'], fallbackUrls: ['https://usual.test'], added: [], preferred: [], addGateways(urls) { this.added.push(...urls); this.gatewayUrls.push(...urls); this.fallbackUrls.push(...urls); }, preferPeers(urls) { this.preferred = urls; } };
    let discovered = 0;
    const sources = new ArweaveSources({
      gateway, gatheredNodeUrls: ['http://gathered.test:1984'],
      directory: { discover: async () => { discovered++; return { gatewayUrls: ['https://listed.test'], nodeUrls: ['http://node.test:1984'] }; } },
      peers: { discover: async (urls) => urls },
    });
    const easy = await sources.request(async () => 'answered');
    this.report('a request the usual gateways answer does not widen', easy === 'answered' && discovered === 0);

    let tries = 0;
    const hard = await sources.request(async (used) => {
      tries++;
      if (!used.added.length) throw new Error('no gateway succeeded for GET /block/current:\nGET https://usual.test/block/current: TypeError: fetch failed');
      return 'answered after widening';
    });
    this.report('a request they fail widens and is tried again', hard === 'answered after widening' && tries === 2 && gateway.added.join() === 'https://listed.test' && gateway.preferred.join() === 'http://node.test:1984');
    const found = await sources.widen();
    this.report('widening runs once, and gives the answering nodes then the gathered ones', discovered === 1 && found.nodeUrls.join() === 'http://node.test:1984,http://gathered.test:1984' && found.listedGateways === 1 && found.blocked === null);
    const blockedGateway = { gatewayUrls: [], fallbackUrls: [], addGateways(urls) { this.fallbackUrls.push(...urls); }, preferPeers() { throw new Error('nodes must not be tried'); } };
    const pageSources = new ArweaveSources({ gateway: blockedGateway, peersBlocked: () => 'a secure page may not ask plain-http nodes', directory: { discover: async () => ({ gatewayUrls: ['https://listed.test'], nodeUrls: ['http://node.test:1984'] }) }, peers: { discover: async () => { throw new Error('nodes must not be probed'); } } });
    const pageFound = await pageSources.widen();
    this.report('where nodes are blocked (a secure page), only gateways are added, with the reason', pageFound.blocked !== null && pageFound.peerUrls.length === 0 && pageFound.gatewayCount === 1);

    // Sparse holdings: a fraction above one half looks once, adds the new nodes, then waits its interval.
    const fillGateway = { peerUrls: ['http://a.test:1984'], sparse: 0.8, fewHoldersFraction() { return this.sparse; }, preferPeers(urls) { this.peerUrls = urls; } };
    let searches = 0;
    const fillSources = new ArweaveSources({ gateway: fillGateway, directory: {}, peers: { discoverMore: async (known) => { searches++; return [...known, 'http://b.test:1984']; } } });
    const added = await fillSources.findMoreIfSparse({ now: 1_000_000 });
    const soon = await fillSources.findMoreIfSparse({ now: 1_000_000 + 1000 });
    fillGateway.sparse = 0.2;
    const notSparse = await fillSources.findMoreIfSparse({ now: 1_000_000 + 10 ** 6 });
    this.report('few holders: more nodes are looked for, at most once a while, and only new ones added', added === 1 && soon === 0 && notSparse === 0 && searches === 1 && fillGateway.peerUrls.join() === 'http://a.test:1984,http://b.test:1984');

    // discoverMore: node N lists N+1 and N+2; only nodes never probed are probed.
    const probed = [];
    const fetchImpl = async (url) => {
      const { hostname, pathname } = new URL(url);
      const node = Number(hostname.split('.').at(-1));
      if (pathname === '/info') { probed.push(node); return new Response(JSON.stringify({ height: 1000 })); }
      return new Response(JSON.stringify([`10.0.0.${node + 1}:1984`, `10.0.0.${node + 2}:1984`]));
    };
    const directory = new PeerDirectory({ gateway: { request: async () => ['10.0.0.1:1984'] }, fetchImpl, probeCount: 10, keepCount: 10 });
    await directory.discover();
    const more = await directory.discoverMore(['http://10.0.0.1:1984']);
    this.report('discoverMore probes only nodes not probed before', [...more].sort().join() === 'http://10.0.0.2:1984,http://10.0.0.3:1984' && probed.filter((node) => node === 1).length === 1, `probed ${probed.join(' ')}`);
    this.finish();
  }
}

await new ArweaveSourcesTest().run();
