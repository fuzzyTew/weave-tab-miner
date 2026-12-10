// test/bucket-bench.test.mjs — BucketBench measuring writes only (no reads, as a fill machine
// measures its uploads), and leaving nothing behind in a bucket that keeps every version, as
// B2 does: each write phase's objects become old versions, and all of them must go.
// Run: node test/bucket-bench.test.mjs
import { BucketBench } from '../apps/node/bucket-bench-parts.mjs';
import { S3Client } from '../src/storage/s3-client.js';
import { TestCase } from './test-case.mjs';

class BucketBenchTest extends TestCase {
  /** A stand-in bucket keeping every version of each key: PUT adds one, a DELETE with versionId removes one. */
  static versionedBucket() {
    const versions = []; // { key, versionId, size }
    const methods = {};
    let written = 0;
    const fetchImpl = async (url, { method }) => {
      methods[method] = (methods[method] ?? 0) + 1;
      const { pathname, searchParams } = new URL(url);
      const key = decodeURIComponent(pathname.split('/').slice(2).join('/'));
      if (method === 'PUT') {
        versions.push({ key, versionId: `v${++written}`, size: 1024 });
        return new Response(null, { status: 200 });
      }
      if (method === 'DELETE') {
        const index = versions.findIndex((version) => version.key === key && version.versionId === searchParams.get('versionId'));
        if (index >= 0) versions.splice(index, 1);
        return new Response(null, { status: 204 });
      }
      if (searchParams.has('versions')) {
        methods.listings = (methods.listings ?? 0) + 1;
        const prefix = searchParams.get('prefix') ?? '';
        const entries = versions.filter((version) => version.key.startsWith(prefix))
          .map((version) => `<Version><Key>${version.key}</Key><VersionId>${version.versionId}</VersionId><Size>${version.size}</Size></Version>`).join('');
        return new Response(`<ListVersionsResult><IsTruncated>false</IsTruncated>${entries}</ListVersionsResult>`);
      }
      return new Response('not expected here', { status: 400 });
    };
    return { versions, methods, fetchImpl };
  }

  async run() {
    const bucket = BucketBenchTest.versionedBucket();
    // Another tool's object beside the bench's folder must stay.
    bucket.versions.push({ key: 'test-fills/weave/keep', versionId: 'v0', size: 1 });
    const client = new S3Client({ endpoint: 'https://bucket.test', region: 'us-east-005', bucket: 'b', accessKeyId: 'id', secretAccessKey: 'secret', fetchImpl: bucket.fetchImpl });
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      await new BucketBench({ client, prefix: 'test-fills/', statusCounts: {}, objectCount: 6, objectBytes: 1024, writeConcurrencies: [1, 3], concurrencies: [], resultsKey: 'test-fills/fill-jobs/job1/upload-bench/m.json' }).run();
    } finally {
      console.log = log;
    }

    this.report('writes only: no reads', (bucket.methods.GET ?? 0) === (bucket.methods.listings ?? 0), JSON.stringify(bucket.methods));
    this.report('each write phase measured', lines.filter((line) => line.startsWith('write,')).length === 2, lines.join(' | '));
    this.report('a line gives one request\'s rate', lines.some((line) => /\(one: [\d.]+ MiB\/s\)/.test(line)), lines.find((line) => line.startsWith('write,')));
    this.report('every version of both phases deleted', bucket.versions.filter((version) => version.key.includes('bench-')).length === 0 && bucket.versions.some((version) => version.key === 'test-fills/weave/keep'), JSON.stringify(bucket.versions));
    this.report('says how many versions went', lines.some((line) => line.includes('12 version(s)')), lines.join(' | '));
    this.report('results saved for the launcher', bucket.versions.some((version) => version.key.endsWith('upload-bench/m.json')), JSON.stringify(bucket.versions.map((version) => version.key)));
    this.finish();
  }
}

await new BucketBenchTest().run();
