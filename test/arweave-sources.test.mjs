// test/arweave-sources.test.mjs — ArweaveSources with stand-in directories: a request the usual
// gateways answer never widens; one they fail widens once (ar.io's gateways added, answering
// peers preferred, gathered nodes after) and is tried again. Run: node test/arweave-sources.test.mjs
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
    this.finish();
  }
}

await new ArweaveSourcesTest().run();
