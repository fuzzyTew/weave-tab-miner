// test/gateway-order.test.mjs — ArweaveGateway's source order with a stand-in fetch: peers
// found go first for most requests, and chunk requests rank sources by what they have
// served, so a source that serves rises and one that fails drops back, node or gateway.
// Run: node test/gateway-order.test.mjs
import { ArweaveGateway } from '../src/network/gateway.js';
import { SourceRecord } from '../src/network/source-record.js';
import { TestCase } from './test-case.mjs';

class GatewayOrderTest extends TestCase {
  async run() {
    const asked = [];
    // Only node-2 has chunks; everything else answers 404.
    globalThis.fetch = async (url) => {
      asked.push(new URL(url).origin);
      const serves = url.startsWith('http://node-2.example:1984/chunk/');
      return new Response(serves ? '{"chunk":""}' : '', { status: serves ? 200 : 404, statusText: serves ? 'OK' : 'Not Found' });
    };
    // Holdings off: this stand-in answers 404 to everything, /footprints included, which would rule the nodes out (test/source-holdings.test.mjs covers that).
    const gateway = new ArweaveGateway({ gatewayUrls: ['https://gateway-a.example', 'https://gateway-b.example'], learnHoldings: false });
    gateway.preferPeers(['http://node-1.example:1984', 'http://node-2.example:1984']);
    gateway.preferFirst(['http://node-3.example:1984']);

    await gateway.request('/info').catch(() => {});
    this.report('ordinary requests try chosen sources, then peers, then gateways',
      asked.join() === 'http://node-3.example:1984,http://node-1.example:1984,http://node-2.example:1984,https://gateway-a.example,https://gateway-b.example');

    asked.length = 0;
    await gateway.chunkJson(262144n);
    this.report('the first chunk walks the order until node-2 serves', asked.join() === 'http://node-3.example:1984,http://node-1.example:1984,http://node-2.example:1984', asked.join());

    asked.length = 0;
    await gateway.chunkJson(524288n);
    this.report('the next chunk asks node-2 first', asked.join() === 'http://node-2.example:1984', asked.join());

    // Untried sources rank above failed ones, so ones not yet asked still get a turn.
    const ranked = gateway.chunkSources.ranked(gateway.gatewayUrls);
    this.report('untried gateways rank above failed nodes', ranked.indexOf('https://gateway-a.example') < ranked.indexOf('http://node-3.example:1984'), ranked.join());
    this.report('the summary names each source tried', gateway.chunkSources.summary() === 'node-2.example:1984 2 of 2, node-3.example:1984 0 of 1, node-1.example:1984 0 of 1', gateway.chunkSources.summary());

    const record = new SourceRecord();
    this.report('equal scores keep their given order', record.ranked(['b', 'a', 'c']).join() === 'b,a,c');

    // Many requests at once spread over good sources instead of queueing on the best.
    const loaded = new SourceRecord();
    for (let served = 0; served < 9; served++) loaded.record('https://best.example', true);
    for (let served = 0; served < 3; served++) loaded.record('https://good.example', true);
    const firstPicks = [];
    for (let request = 0; request < 6; request++) {
      const pick = loaded.ranked(['https://best.example', 'https://good.example'])[0];
      loaded.started(pick);
      firstPicks.push(new URL(pick).host.split('.')[0]);
    }
    const bestCount = firstPicks.filter((host) => host === 'best').length;
    this.report('requests in flight spread over good sources, the best first and never fewer', firstPicks[0] === 'best' && bestCount >= 6 - bestCount && firstPicks.includes('good'), firstPicks.join());
    const before = loaded.countsFor('https://best.example').inFlight;
    loaded.record('https://best.example', true);
    this.report('a recorded answer ends its request in flight', loaded.countsFor('https://best.example').inFlight === before - 1);
    const holes = new SourceRecord();
    for (let request = 0; request < 5; request++) holes.record('https://prompt.example', true);
    for (let request = 0; request < 20; request++) holes.record('https://prompt.example', null);
    holes.record('https://slow.example', false);
    this.report('answers that a chunk is missing (holes in the weave) do not lower a source', holes.ranked(['https://slow.example', 'https://prompt.example'])[0] === 'https://prompt.example' && holes.score('https://prompt.example') > 0.8);
    // An ar.io error page comes down to its one line of text.
    const page = '<!DOCTYPE html>\n<html>\n<head>\n<title>Error</title>\n</head>\n<body>\n<pre>verified chunk retrieval failed: Upstream request timed out\nChunk offset: 5</pre>\n</body>\n</html>\n';
    this.report('an HTML error page is told in one line of its text', ArweaveGateway.briefBody(page) === 'verified chunk retrieval failed: Upstream request timed out Chunk offset: 5', ArweaveGateway.briefBody(page));
    // However busy a good source is, failing or untried ones are not asked ahead of it (a fill asked twenty failing gateways ~15 times each).
    const busy = new SourceRecord();
    for (let request = 0; request < 50; request++) busy.record('https://good.test', true);
    for (let request = 0; request < 3; request++) busy.record('https://failing.test', false);
    for (let request = 0; request < 40; request++) busy.started('https://good.test');
    const busyOrder = busy.ranked(['https://failing.test', 'https://good.test']);
    this.report('a busy good source stays ahead of a failing idle one', busyOrder[0] === 'https://good.test', busyOrder.join());
    const fresh = new SourceRecord();
    for (let request = 0; request < 50; request++) fresh.record('https://good.test', true);
    for (let request = 0; request < 40; request++) fresh.started('https://good.test');
    this.report('an untried source still gets its turn among the good ones when they are busy', fresh.ranked(['https://good.test', 'https://new.test'])[0] === 'https://new.test');

    // A node that lists a chunk but never serves it (seen live: 0 of 4001) loses its place at the front.
    const holderAsked = [];
    const holderGateway = new ArweaveGateway({ gatewayUrls: ['https://gateway.test'], learnHoldings: false, fetchImpl: async (url) => {
      holderAsked.push(new URL(url).host);
      return new URL(url).host === 'gateway.test' ? new Response(JSON.stringify({ chunk: '' })) : new Response('', { status: 404 });
    } });
    holderGateway.preferPeers(['http://node.test:1984']);
    const holderRecord = new SourceRecord();
    for (let request = 0; request < 5; request++) holderRecord.record('http://node.test:1984', false);
    await holderGateway.request('/chunk/1', { sourceRecord: holderRecord, holders: new Set(['http://node.test:1984']) });
    this.report('a holder that keeps failing is no longer asked first', holderAsked[0] === 'gateway.test', holderAsked.join());

    // A gateway that has served almost none of its chunk asks goes after every node, as Dec 19's gateways did (5 of 795).
    const poorAsked = [];
    const poorly = new ArweaveGateway({ gatewayUrls: ['https://poor.example', 'https://fine.example'], learnHoldings: false, fetchImpl: async (url) => {
      poorAsked.push(new URL(url).origin);
      return new Response(null, { status: 404 });
    } });
    poorly.preferPeers(['http://node-9.example:1984']);
    for (let ask = 0; ask < 30; ask++) { poorly.chunkSources.started('https://poor.example'); poorly.chunkSources.record('https://poor.example', ask === 0); }
    await poorly.chunk(262144n).catch(() => {});
    this.report('a gateway that rarely serves chunks is asked after the nodes, and still asked', poorly.isPoorChunkSource('https://poor.example') && !poorly.isPoorChunkSource('https://fine.example') && poorAsked.at(-1) === 'https://poor.example' && poorAsked.indexOf('http://node-9.example:1984') < poorAsked.indexOf('https://poor.example'), poorAsked.join());
    this.finish();
  }
}

await new GatewayOrderTest().run();
