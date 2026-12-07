// test/gateway-tagged-ids.test.mjs — ArweaveGateway.taggedIds asks several gateways' GraphQL and
// joins what they find, so one gateway whose index is down or partial does not hide an item;
// it fails only when none answers, and gateways that refuse are passed over for the next. fetch is a stand-in. Run: node test/gateway-tagged-ids.test.mjs
import { ArweaveGateway } from '../src/network/gateway.js';
import { TestCase } from './test-case.mjs';

class GatewayTaggedIdsTest extends TestCase {
  /** A fetch answering GraphQL by host: an error, a list of ids, or a refused connection. */
  static fetchFor(answers) {
    return async (url) => {
      const answer = answers[new URL(url).host];
      if (answer === 'refused') throw new TypeError('fetch failed');
      const reply = answer === 'down' ? { errors: [{ message: 'Tag filtering is temporarily unavailable' }] } : { data: { transactions: { edges: answer.map((id) => ({ node: { id } })) } } };
      return new Response(JSON.stringify(reply));
    };
  }

  async run() {
    const realFetch = globalThis.fetch;
    try {
      const gateway = new ArweaveGateway({ gatewayUrls: ['https://down.test', 'https://partial.test', 'https://full.test'] });
      globalThis.fetch = GatewayTaggedIdsTest.fetchFor({ 'down.test': 'down', 'partial.test': ['b'], 'full.test': ['a', 'b'] });
      const ids = await gateway.taggedIds('Weave-Account', 'x');
      this.report('ids found by any gateway are joined, past one whose index is down', ids.sort().join() === 'a,b' && gateway.lastTaggedSearch.answered === 2, ids.join());
      gateway.preferPeers(['http://node.test:1984']); // a node has no GraphQL: asking it would only spend a try
      globalThis.fetch = GatewayTaggedIdsTest.fetchFor({ 'down.test': 'down', 'partial.test': ['b'], 'full.test': ['a'], 'node.test:1984': 'refused' });
      const pastPeers = await gateway.taggedIds('Weave-Account', 'x');
      this.report('nodes preferred for other requests are not asked for GraphQL', pastPeers.sort().join() === 'a,b' && !gateway.lastTaggedSearch.failures.some((failure) => /node\.test/.test(failure)), JSON.stringify(gateway.lastTaggedSearch.failures));
      globalThis.fetch = GatewayTaggedIdsTest.fetchFor({ 'down.test': 'down', 'partial.test': 'refused', 'full.test': 'down', 'node.test:1984': 'refused' });
      const failed = await gateway.taggedIds('Weave-Account', 'x').then(() => 'answered', (error) => error.message);
      this.report('with none answering, it fails with each one\'s reason', /temporarily unavailable/.test(failed) && /fetch failed/.test(failed), failed.split('\n')[0]);
      // A network refusing the first gateways (a library's firewall) still gets answers from the next ones.
      const behindFirewall = new ArweaveGateway({ gatewayUrls: ['https://a.test', 'https://b.test', 'https://c.test', 'https://d.test', 'https://e.test', 'https://f.test'] });
      globalThis.fetch = GatewayTaggedIdsTest.fetchFor({ 'a.test': 'refused', 'b.test': 'refused', 'c.test': ['x'], 'd.test': [], 'e.test': ['y'], 'f.test': [] });
      const past = await behindFirewall.taggedIds('Weave-Account', 'x');
      this.report('refused gateways are passed over until four answer', past.sort().join() === 'x,y' && behindFirewall.lastTaggedSearch.answered === 4 && behindFirewall.lastTaggedSearch.asked === 6, JSON.stringify(behindFirewall.lastTaggedSearch));
      // Four that answer with nothing are not the end: more are asked until one finds it.
      const partial = new ArweaveGateway({ gatewayUrls: ['https://a.test', 'https://b.test', 'https://c.test', 'https://d.test', 'https://e.test', 'https://f.test', 'https://g.test'] });
      globalThis.fetch = GatewayTaggedIdsTest.fetchFor({ 'a.test': [], 'b.test': [], 'c.test': [], 'd.test': [], 'e.test': [], 'f.test': ['found'], 'g.test': [] });
      const found = await partial.taggedIds('Weave-Account', 'x');
      this.report('while those that answered found nothing, more gateways are asked', found.join() === 'found', `${found.join()} after ${JSON.stringify(partial.lastTaggedSearch)}`);
    } finally {
      globalThis.fetch = realFetch;
    }
    this.finish();
  }
}

await new GatewayTaggedIdsTest().run();
