// test/s3-client-versions.test.mjs — S3Client.deleteEverything removes every version of every
// key (a bucket that keeps versions, as B2 does, keeps a plain delete's bytes behind a marker),
// over a listing split into pages, and counts the bytes freed. A stand-in bucket answers
// ListObjectVersions and versioned DELETEs.
// Run: node test/s3-client-versions.test.mjs
import { S3Client } from '../src/storage/s3-client.js';
import { TestCase } from './test-case.mjs';

class S3ClientVersionsTest extends TestCase {
  /** A bucket holding `versions` ([{ key, versionId, size, marker }]), listing `pageSize` at a time. */
  static bucket(versions, pageSize) {
    const deleted = [];
    const fetchImpl = async (url, { method }) => {
      const { pathname, searchParams } = new URL(url);
      if (method === 'DELETE') {
        deleted.push(`${decodeURIComponent(pathname.split('/').slice(2).join('/'))}@${searchParams.get('versionId')}`);
        return new Response(null, { status: 204 });
      }
      if (!searchParams.has('versions')) return new Response('expected a version listing', { status: 400 });
      const prefix = searchParams.get('prefix') ?? '';
      const matching = versions.filter((version) => version.key.startsWith(prefix));
      const after = searchParams.get('key-marker');
      const start = after ? matching.findIndex((version) => version.key === after && version.versionId === searchParams.get('version-id-marker')) + 1 : 0;
      const page = matching.slice(start, start + pageSize);
      const truncated = start + pageSize < matching.length;
      const entries = page.map((version) => (version.marker
        ? `<DeleteMarker><Key>${version.key}</Key><VersionId>${version.versionId}</VersionId></DeleteMarker>`
        : `<Version><Key>${version.key}</Key><VersionId>${version.versionId}</VersionId><Size>${version.size}</Size></Version>`)).join('');
      const next = truncated ? `<NextKeyMarker>${page.at(-1).key}</NextKeyMarker><NextVersionIdMarker>${page.at(-1).versionId}</NextVersionIdMarker>` : '';
      return new Response(`<ListVersionsResult><IsTruncated>${truncated}</IsTruncated>${next}${entries}</ListVersionsResult>`);
    };
    return { deleted, client: new S3Client({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'r', accessKeyId: 'id', secretAccessKey: 'secret', fetchImpl, retryDelayMs: 1 }) };
  }

  async run() {
    const versions = [
      { key: 'bench/a', versionId: '1', size: 100 },
      { key: 'bench/a', versionId: '2', size: 0, marker: true },
      { key: 'weave/x &amp; y', versionId: '3', size: 250 },
      { key: 'weave/z', versionId: '4', size: 50 },
      { key: 'weave/z', versionId: '5', size: 60 },
    ];
    const { deleted, client } = S3ClientVersionsTest.bucket(versions, 2);
    const progress = [];
    const removed = await client.deleteEverything({ concurrency: 2, onProgress: (done, total) => progress.push(`${done}/${total}`) });
    const expected = ['bench/a@1', 'bench/a@2', 'weave/x & y@3', 'weave/z@4', 'weave/z@5'];
    this.report('every version and delete marker is deleted by its version id, across pages', deleted.sort().join() === expected.join(), deleted.join(' '));
    this.report('and the bytes freed are counted', removed.objects === 5 && removed.bytes === 460 && progress.at(-1) === '5/5', JSON.stringify(removed));

    const scoped = S3ClientVersionsTest.bucket(versions, 10);
    await scoped.client.deleteEverything({ prefix: 'bench/' });
    // Plain listing (ListObjectsV2), which the fill's claims and reports use, over two pages.
    const pages = ['<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken><Contents><Key>weave/a</Key></Contents></ListBucketResult>', '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>weave/b</Key></Contents></ListBucketResult>'];
    const listing = new S3Client({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'r', accessKeyId: 'id', secretAccessKey: 'secret', fetchImpl: async (url) => new Response(pages[new URL(url).searchParams.has('continuation-token') ? 1 : 0]) });
    const listed = await listing.list({ prefix: 'weave/' });
    this.report('a plain listing still reads every page', listed.keys.join() === 'weave/a,weave/b', listed.keys.join());
    this.report('a prefix keeps the rest', scoped.deleted.length === 2 && scoped.deleted.every((entry) => entry.startsWith('bench/')));

    // A service that says slow down to the first 20 delete tries (more than S3Client's own three tries each): all still go, after waiting.
    let deletes = 0;
    const waits = [];
    const busy = S3ClientVersionsTest.bucket(versions, 10);
    const fetchImpl = busy.client.fetchImpl;
    busy.client.fetchImpl = async (url, init) => (init.method === 'DELETE' && ++deletes <= 20 ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 }) : fetchImpl(url, init));
    busy.client.pace.sleep = async (ms) => { waits.push(ms); };
    await busy.client.deleteEverything({ concurrency: 4 });
    this.report('asked to slow down, it waits and goes on until every version is deleted', busy.deleted.length === 5 && waits.length > 0, `waits ${waits.join(' ')} ms`);

    const refusing = S3ClientVersionsTest.bucket(versions, 10);
    refusing.client.fetchImpl = async (url, init) => (init.method === 'DELETE' ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 }) : fetchImpl(url, init));
    Object.assign(refusing.client.pace, { slowDownsInARow: 3, sleep: async () => {} });
    const gaveUp = await refusing.client.deleteEverything({ concurrency: 2 }).then(() => 'finished', (error) => error.message);
    this.report('and gives up, with the reason, when it is asked again and again with nothing going', /SlowDown/.test(gaveUp), gaveUp.split('\n')[0].slice(0, 80));

    // keep(key) leaves those keys: clearing test fills keeps their fill-job reports, which teach the offer ranking.
    const kept = S3ClientVersionsTest.bucket([{ key: 't/packs/a', versionId: '1', size: 9 }, { key: 't/fill-jobs/j/reports/slice-0.json', versionId: '2', size: 1 }], 10);
    const keptResult = await kept.client.deleteEverything({ prefix: 't/', keep: (key) => key.startsWith('t/fill-jobs/') });
    this.report('keep leaves the keys it names and deletes the rest', kept.deleted.join() === 't/packs/a@1' && keptResult.objects === 1, kept.deleted.join());

    // The pace is every request's, not only deletes': an upload asked to slow down waits and goes, and fewer go at once.
    let puts = 0;
    let mostAtOnce = 0;
    let atOnce = 0;
    const uploads = S3ClientVersionsTest.bucket([], 10);
    uploads.client.pace.sleep = async () => {};
    uploads.client.fetchImpl = async (url, init) => {
      atOnce++;
      mostAtOnce = Math.max(mostAtOnce, atOnce);
      await new Promise((resolve) => setTimeout(resolve, 2));
      atOnce--;
      return ++puts <= 8 ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 503, headers: { 'retry-after': '0' } }) : new Response(null, { status: 200 });
    };
    const putsDone = await Promise.allSettled(Array.from({ length: 16 }, (_, index) => uploads.client.put(`k${index}`, new Uint8Array(4))));
    this.report('uploads asked to slow down all go through after waiting, beyond the three plain tries', putsDone.every((result) => result.status === 'fulfilled'), putsDone.filter((result) => result.status === 'rejected').map((result) => result.reason.message.slice(0, 60)).join(' | '));
    this.report('and the pace let fewer go at once afterwards', uploads.client.pace.allowed < 16 && uploads.client.pace.slowDowns === 8, `allowed ${uploads.client.pace.allowed}, at most ${mostAtOnce} at once`);
    this.finish();
  }
}

new S3ClientVersionsTest().run();
