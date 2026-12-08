// test/peer-directory.test.mjs — PeerDirectory over a stand-in network: with few nodes listed, a
// fill's directory asks answering nodes for their own peer lists and reaches nodes the gateway
// never named; probing stays within its concurrency; the page's small defaults are unchanged;
// peer lists come from several gateways; a node far from the others' height is dropped.
// Run: node test/peer-directory.test.mjs
import { PeerDirectory } from '../src/network/peers.js';
import { TestCase } from './test-case.mjs';

class PeerDirectoryTest extends TestCase {
  /** Nodes 1..20 answer /info; node N lists N+1..N+5 as its peers; the gateway lists nodes 1 and 2. */
  static network() {
    const state = { inFlight: 0, mostInFlight: 0 };
    state.fetchImpl = async (url) => {
      const { hostname, pathname } = new URL(url);
      const node = Number(hostname.split('.').at(-1));
      state.mostInFlight = Math.max(state.mostInFlight, ++state.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      state.inFlight--;
      if (!(node >= 1 && node <= 20)) throw new TypeError('fetch failed');
      if (pathname === '/info') return new Response(JSON.stringify({ height: 1000 + node }));
      if (pathname === '/peers') return new Response(JSON.stringify(Array.from({ length: 5 }, (_, step) => `10.0.0.${node + step + 1}:1984`)));
      return new Response('', { status: 404 });
    };
    state.gateway = { request: async () => ['10.0.0.1:1984', '10.0.0.2:1984'] };
    return state;
  }

  async run() {
    const small = PeerDirectoryTest.network();
    const page = await new PeerDirectory({ gateway: small.gateway, fetchImpl: small.fetchImpl }).discover();
    this.report('the page\'s directory keeps to what the gateway listed', page.length === 2, page.join());

    const wide = PeerDirectoryTest.network();
    const fill = await new PeerDirectory({ gateway: wide.gateway, fetchImpl: wide.fetchImpl, probeCount: 12, keepCount: 12, peerListHops: 2, probeConcurrency: 3 }).discover();
    this.report('a fill\'s directory reaches nodes the gateway never named, through answering nodes\' peer lists', fill.length > 2 && fill.includes('http://10.0.0.7:1984'), fill.join());
    this.report('highest chain first', fill[0] === 'http://10.0.0.7:1984' || Number(fill[0].split('.').at(-1).split(':')[0]) >= Number(fill.at(-1).split('.').at(-1).split(':')[0]));
    this.report('probes stay within their concurrency', wide.mostInFlight <= 3, `at most ${wide.mostInFlight} at once`);

    // Two gateways (nodes 19 and 20 stand in) list different nodes; node 15 claims a height far ahead.
    const several = PeerDirectoryTest.network();
    const fetchImpl = several.fetchImpl;
    several.fetchImpl = async (url) => (new URL(url).hostname === '10.0.0.15' && url.endsWith('/info') ? new Response(JSON.stringify({ height: 9999 })) : fetchImpl(url));
    several.gateway.gatewayUrls = ['http://10.0.0.19:1984', 'http://10.0.0.13:1984'];
    const logged = [];
    const joined = await new PeerDirectory({ gateway: several.gateway, fetchImpl: several.fetchImpl, probeCount: 30, keepCount: 30, heightTolerance: 25, log: (line) => logged.push(line) }).discover();
    this.report('peer lists from several gateways are joined', joined.includes('http://10.0.0.1:1984') && joined.includes('http://10.0.0.14:1984') && joined.includes('http://10.0.0.20:1984'), joined.join(' '));
    this.report('a node far from the median height is dropped, and said', !joined.includes('http://10.0.0.15:1984') && logged.some((line) => /dropped 1 of/.test(line)), logged.join('; '));
    // At the median height, a node naming another current block than most is on a fork of its own.
    const forkLog = [];
    const forkDirectory = new PeerDirectory({ gateway: {}, log: (line) => forkLog.push(line) });
    const kept = forkDirectory.agreeingOnHeight([
      { peerUrl: 'a', height: 100, current: 'X' }, { peerUrl: 'b', height: 100, current: 'X' }, { peerUrl: 'c', height: 100, current: 'Y' }, { peerUrl: 'd', height: 99, current: 'W' },
    ]).map((result) => result.peerUrl);
    this.report('a node at the usual height naming another current block is dropped; one a block behind is kept', kept.join() === 'a,b,d' && /another current block/.test(forkLog.join()), kept.join());
    this.finish();
  }
}

await new PeerDirectoryTest().run();
