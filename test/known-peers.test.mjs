// test/known-peers.test.mjs — KnownPeers keeps its documented form through JSON, says when it
// is stale, refuses other formats and newer versions; a fill launcher leaves one beside its
// job; and ArweaveSources started from one does not probe for nodes again.
// Run: node test/known-peers.test.mjs
import { FillLauncherCommand } from '../apps/node/fill-launch.mjs';
import { ArweaveSources } from '../src/network/arweave-sources.js';
import { KnownPeers } from '../src/network/known-peers.js';
import { FillJob } from '../src/storage/fill-job.js';
import { TestCase } from './test-case.mjs';

class KnownPeersTest extends TestCase {
  async run() {
    const known = new KnownPeers({ nodes: [{ url: 'http://1.2.3.4:1984', height: 2062121 }, { url: 'http://5.6.7.8:1984' }], checkedAt: 1_000_000, checkedBy: 'fill launcher' });
    const json = known.toJson();
    const back = KnownPeers.fromJson(JSON.parse(JSON.stringify(json)));
    this.report('the documented form round-trips', json.format === 'weave-tab-miner known peers' && json.version === 1 && back.urls.join() === 'http://1.2.3.4:1984,http://5.6.7.8:1984' && back.nodes[0].height === 2062121 && back.nodes[1].height === null && back.checkedBy === 'fill launcher');
    this.report('fresh within the hour, stale after', known.isFresh({ now: 1_000_000 + 59 * 60_000 }) && !known.isFresh({ now: 1_000_000 + 61 * 60_000 }));
    const refused = [{ format: 'something else' }, { ...json, version: 2 }].map((other) => { try { KnownPeers.fromJson(other); return 'read'; } catch (error) { return error.message; } });
    this.report('another format, or a newer version, is refused with the reason', /not a known-peers list/.test(refused[0]) && /version 2 is newer/.test(refused[1]), refused.join(' | '));
    this.report('entries that are not node addresses are dropped', KnownPeers.fromJson({ ...json, nodes: [{ url: 'javascript:alert(1)' }, { url: 'http://9.9.9.9:1984' }, { nope: 1 }] }).urls.join() === 'http://9.9.9.9:1984');

    // The launcher leaves its nodes beside the job.
    const put = new Map();
    const bucket = { put: async (key, bytes) => put.set(key, JSON.parse(new TextDecoder().decode(bytes))) };
    const job = new FillJob({ prefix: 'test-fills/weave/', jobId: 'job7' });
    const logged = [];
    await FillLauncherCommand.leavePeers(bucket, job, ['http://1.2.3.4:1984', 'http://5.6.7.8:1984'], { log: (line) => logged.push(line), now: 42 });
    const left = put.get('test-fills/weave/fill-jobs/job7/peers.json');
    this.report('the launcher leaves them at the job\'s peers key', KnownPeers.fromJson(left).urls.length === 2 && left.checkedAt === 42 && /left 2 nodes/.test(logged[0]), JSON.stringify(left));

    // Sources started from them prefer them, and never probe.
    let probed = 0;
    const preferred = [];
    const gateway = { preferPeers: (urls) => preferred.push(...urls), addGateways: () => {}, fallbackUrls: [], peerUrls: [] };
    const sources = new ArweaveSources({ gateway, peers: { discover: async () => { probed++; return []; } }, directory: { discover: async () => ({ gatewayUrls: [], nodeUrls: [] }) } });
    sources.useKnownPeers(back);
    const found = await sources.widen();
    this.report('sources started from known peers use them and do not probe', probed === 0 && found.peerUrls.length === 2 && preferred.length === 2, `${probed} probe(s)`);
    this.finish();
  }
}

await new KnownPeersTest().run();
