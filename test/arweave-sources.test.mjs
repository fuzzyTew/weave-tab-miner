// test/arweave-sources.test.mjs — ArweaveSources with stand-in directories: a request the usual
// gateways answer never widens; one they fail widens once (ar.io's gateways added, answering
// peers preferred, gathered nodes after) and is tried again. Run: node test/arweave-sources.test.mjs
import { ArweaveSources } from '../src/network/arweave-sources.js';
import { TestCase } from './test-case.mjs';

class ArweaveSourcesTest extends TestCase {
  async run() {
    const gateway = { gatewayUrls: ['https://usual.test'], added: [], preferred: [], addGateways(urls) { this.added.push(...urls); this.gatewayUrls.push(...urls); }, preferPeers(urls) { this.preferred = urls; } };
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
    const nodes = await sources.widen();
    this.report('widening runs once, and gives the answering nodes then the gathered ones', discovered === 1 && nodes.join() === 'http://node.test:1984,http://gathered.test:1984');
    this.finish();
  }
}

await new ArweaveSourcesTest().run();
