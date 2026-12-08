// test/network-log.test.mjs — NetworkLog records each request through the fetch it wraps (kind,
// host, status or error, timing), keeps nodes' /info and /footprints answers while the caller
// still reads its own body, sums time by kind, and the launcher copies a slice's log beside it.
// Run: node test/network-log.test.mjs
import { gunzipSync } from 'node:zlib';
import { FillLauncherCommand } from '../apps/node/fill-launch.mjs';
import { NetworkLog } from '../apps/node/network-log.mjs';
import { S3Client } from '../src/storage/s3-client.js';
import { TestCase } from './test-case.mjs';

class NetworkLogTest extends TestCase {
  async run() {
    let clock = 0;
    const log = new NetworkLog({ now: () => clock });
    const fetchImpl = async (url) => {
      clock += 40;
      const { hostname, pathname } = new URL(url);
      if (hostname === 'down.test') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      if (pathname === '/info') return new Response(JSON.stringify({ network: 'arweave.N.1', release: 89, height: 2058000, peers: 300 }));
      if (pathname.startsWith('/footprints/')) return new Response(JSON.stringify({ packing: 'replica_2_9_x', intervals: [[0, 1023]] }));
      if (pathname.startsWith('/chunk/')) return new Response('missing', { status: 404 });
      return new Response('', { status: 200, headers: { 'content-length': '262144' } });
    };
    const logged = log.wrap(fetchImpl);
    const info = await (await logged('http://10.0.0.1:1984/info')).json();
    await logged('http://10.0.0.1:1984/footprints/46/12');
    await logged('http://10.0.0.1:1984/chunk/123');
    await logged(new URL('https://s3.us-east-005.backblazeb2.com/weave/x'), { method: 'PUT' }); // S3Client passes a URL object
    const refused = await logged('http://down.test:1984/chunk/1').then(() => 'answered', (error) => error.message);
    await new Promise((resolve) => setImmediate(resolve)); // clones are read in the background

    this.report('the caller still reads its own answer', info.release === 89 && refused === 'fetch failed');
    this.report('each request is recorded with its kind, host, outcome and timing', log.entries.map((entry) => `${entry.kind}:${entry.status ?? entry.error}`).join() === 'info:200,footprints:200,chunk:404,bucket:200,chunk:ECONNREFUSED' && log.entries[2].end - log.entries[2].start === 40, JSON.stringify(log.entries[3]));
    this.report('a node\'s identity and its footprint answer are kept', log.identities.get('10.0.0.1:1984')?.release === 89 && log.holdings.get('10.0.0.1:1984 46/12')?.packing === 'replica_2_9_x');
    const { byKind } = log.summary();
    this.report('time waiting is summed by kind', byKind.chunk.requests === 2 && byKind.chunk.failed === 2 && byKind.chunk.waitMs === 80 && byKind.bucket.bytes === 262144);

    // The real S3Client through the log (a fill's bucket writes go this way).
    const client = new S3Client({ endpoint: 'https://s3.us-east-005.backblazeb2.com', bucket: 'b', region: 'us-east-005', accessKeyId: 'id', secretAccessKey: 'secret', fetchImpl: log.wrap(async () => new Response(null, { status: 200 })) });
    const put = await client.put('weave/x', new Uint8Array(4)).then(() => 'stored', (error) => error.message);
    this.report('the bucket client works through the log', put === 'stored' && log.entries.at(-1).kind === 'bucket', put);

    const written = new Map();
    const said = [];
    const bucket = { get: async (key) => (key === 'weave/fill-jobs/j/logs/slice-0.network.json.gz' ? log.toGzip() : null) };
    await FillLauncherCommand.fetchNetworkLogs(bucket, [{ slice: 0, networkLogKey: 'weave/fill-jobs/j/logs/slice-0.network.json.gz' }, { slice: 1 }], { log: (line) => said.push(line), write: async (path, bytes) => written.set(path, bytes) });
    const copied = JSON.parse(gunzipSync(written.get('fill-network-slice-0.json.gz')));
    this.report('the launcher copies each slice\'s network log and says where the time went', written.size === 1 && copied.entries.length === 6 && /chunk 2 \(0 s, 2 failed\)/.test(said[0]), said[0]);
    this.finish();
  }
}

await new NetworkLogTest().run();
