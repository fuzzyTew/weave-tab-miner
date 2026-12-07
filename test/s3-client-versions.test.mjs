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
    this.report('a prefix keeps the rest', scoped.deleted.length === 2 && scoped.deleted.every((entry) => entry.startsWith('bench/')));
    this.finish();
  }
}

new S3ClientVersionsTest().run();
