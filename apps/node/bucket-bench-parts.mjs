// apps/node/bucket-bench-parts.mjs — BucketBench, which bucket-bench.mjs runs: measures an S3-compatible bucket as mining would use it: writes
// chunk-sized test objects, reads them back at rising concurrency, and reports each step's read
// time, MiB/s, reads a second, and how often the service said to slow down. Then deletes them.
//
//   node apps/node/bucket-bench.mjs s3://bucket/prefix [--objects 256] [--writes 32,128] [--concurrency 8,32,128|none] [--run 64]
//
// --results <key> also saves the numbers as JSON at that key of the bucket.
// --concurrency none measures writes only (a fill machine's uploads, before its fill). Each
// line gives the rate of all requests together and of one request (bytes over its median
// time): if all together grow with more at once while one stays put, each connection is
// what limits, and more at once help; if all together stay put, the machine's link does.
//
// With --run N, objects hold N chunks each (as S3ChunkStore's runs) and each read is a ranged
// read of 10 consecutive chunks (a recall range): the same data in N, and 10, times fewer requests.
//
// The key, endpoint and region come from the environment, as the Node miner's:
// AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, WEAVE_S3_ENDPOINT, WEAVE_S3_REGION.
import { S3Client } from '../../src/storage/s3-client.js';
import { TransferStats } from '../../src/storage/transfer-stats.js';
import { CommandLine } from './command-line.mjs';

export class BucketBench {
  /**
   * `client` is an S3Client whose fetch is counted (statusCounts: HTTP status -> count, so
   * 503 "slow down" answers show even though the client retries them). `objectCount`
   * objects of `objectBytes` (a packed chunk's size) are written under `prefix`, each read
   * once per entry of `concurrencies`, after being written once per entry of
   * `writeConcurrencies` (the last write is what is read).
   */
  constructor({ client, prefix, statusCounts, objectCount = 256, objectBytes = 256 * 1024, concurrencies = [8, 32, 128], writeConcurrencies = [32], rangeBytes = null, resultsKey = null }) {
    Object.assign(this, { client, prefix, statusCounts, objectCount, objectBytes, concurrencies, writeConcurrencies, rangeBytes, resultsKey });
    this.phases = []; // what each line said, as numbers: saved under `resultsKey` (JSON) when given, for whoever cannot see this output
    this.folder = `${prefix}bench-${Date.now()}/`;
    this.keys = Array.from({ length: objectCount }, (_, index) => `${this.folder}${index}`);
  }

  /** Runs `task(key)` for every key, `concurrency` at a time; resolves the seconds taken. */
  async forEachKey(concurrency, task) {
    const queue = [...this.keys];
    const startedAt = performance.now();
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      // A request that still fails after the client's retries is counted (TransferStats), not fatal: the run goes on, as mining would.
      for (let key = queue.shift(); key; key = queue.shift()) await task(key).catch((error) => { this.lastError = error.message.split('\n')[0].slice(0, 160); });
    }));
    return (performance.now() - startedAt) / 1000;
  }

  /** One line per phase: requests a second, MiB/s, one request's MiB/s, the median request time, and statuses other than 200. */
  report(label, seconds, stats, direction) {
    const summary = stats.summary(direction);
    const requestBytes = direction === 'down' && this.rangeBytes ? this.rangeBytes : this.objectBytes;
    const mebibytes = (this.objectCount * requestBytes) / 2 ** 20;
    const perRequest = requestBytes / 2 ** 20 / Math.max(summary.msPerRequest / 1000, 0.001);
    const others = Object.entries(this.statusCounts).filter(([status]) => status !== '200').map(([status, count]) => `${status}×${count}`).join(' ') || 'none';
    if (this.lastError) console.log(`  last failure: ${this.lastError}`);
    this.lastError = null;
    this.phases.push({ label, requestsPerSecond: this.objectCount / seconds, mebibytesPerSecond: mebibytes / seconds, oneRequestMebibytesPerSecond: perRequest, medianMs: summary.msPerRequest, failures: summary.failures, otherStatuses: others });
    console.log(`${label.padEnd(22)} ${(this.objectCount / seconds).toFixed(1).padStart(7)} req/s ${(mebibytes / seconds).toFixed(1).padStart(7)} MiB/s (one: ${perRequest.toFixed(1)} MiB/s)  median ${String(Math.round(summary.msPerRequest)).padStart(5)} ms  failures ${summary.failures}  other statuses: ${others}`);
    for (const status of Object.keys(this.statusCounts)) delete this.statusCounts[status];
  }

  async run() {
    const body = crypto.getRandomValues(new Uint8Array(this.objectBytes > 65536 ? 65536 : this.objectBytes));
    const object = new Uint8Array(this.objectBytes);
    for (let offset = 0; offset < object.length; offset += body.length) object.set(body.subarray(0, Math.min(body.length, object.length - offset)), offset);
    console.log(`${this.objectCount} objects of ${this.objectBytes / 1024} KiB under ${this.prefix || '(top)'} at ${this.client.endpoint}`);
    try {
      for (const concurrency of this.writeConcurrencies) {
        this.client.transfers = new TransferStats({ windowMs: 3_600_000 });
        this.report(`write, ${concurrency} at a time`, await this.forEachKey(concurrency, (key) => this.client.put(key, object)), this.client.transfers, 'up');
      }
      for (const concurrency of this.concurrencies) {
        this.client.transfers = new TransferStats({ windowMs: 3_600_000 });
        // A ranged read (a recall range of a run) at a random place in the object, or the whole object.
        const read = (key) => {
          if (!this.rangeBytes) return this.client.get(key);
          const first = Math.floor(Math.random() * (this.objectBytes - this.rangeBytes) / (256 * 1024)) * 256 * 1024;
          return this.client.get(key, { first, last: first + this.rangeBytes - 1 });
        };
        this.report(`read, ${concurrency} at a time${this.rangeBytes ? ' (ranged)' : ''}`, await this.forEachKey(concurrency, read), this.client.transfers, 'down');
      }
    } finally {
      // Every version, not just the newest: a bucket keeping old versions (B2's default) would
      // otherwise go on storing each write phase's objects, hidden, against its storage cap.
      const removed = await this.client.deleteEverything({ prefix: this.folder }).catch((error) => {
        console.error(`could not delete the test objects under ${this.folder}: ${error.message}`);
        return null;
      });
      if (removed) console.log(`test objects deleted: ${removed.objects} version(s), ${(removed.bytes / 2 ** 20).toFixed(0)} MiB`);
    }
    if (this.resultsKey) {
      const results = { at: new Date().toISOString(), objectBytes: this.objectBytes, objectCount: this.objectCount, endpoint: this.client.endpoint, phases: this.phases };
      await this.client.put(this.resultsKey, new TextEncoder().encode(JSON.stringify(results)))
        .then(() => console.log(`results saved as ${this.resultsKey}`), (error) => console.error(`could not save the results as ${this.resultsKey}: ${error.message}`));
    }
    // Mining a whole partition reads about 20 chunks a second (SolutionOdds; storage-places-panel.js).
    if (this.concurrencies.length) console.log('For scale: mining one whole partition reads about 20 chunks a second; N partitions, about 20×N.');
  }

  /** The command's options and their defaults (CommandLine). */
  static OPTIONS = { objects: '256', concurrency: '8,32,128', writes: '32', run: '1', results: null };

  static async main(argv) {
    try {
      const options = CommandLine.parse(argv, BucketBench.OPTIONS);
      const target = /^s3:\/\/([^/]+)\/?(.*)$/.exec(options.positionals[0] ?? '');
      if (!target) throw new Error('usage: bucket-bench.mjs s3://bucket/prefix [--objects N] [--concurrency 8,32,128] [--writes 32] [--run 1]');
      const missing = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'WEAVE_S3_ENDPOINT', 'WEAVE_S3_REGION'].filter((name) => !process.env[name]);
      if (missing.length) throw new Error(`needs ${missing.join(', ')} in the environment`);
      const statusCounts = {};
      const fetchImpl = async (url, init) => {
        const response = await fetch(url, init);
        statusCounts[response.status] = (statusCounts[response.status] ?? 0) + 1;
        return response;
      };
      const client = new S3Client({ endpoint: process.env.WEAVE_S3_ENDPOINT, region: process.env.WEAVE_S3_REGION, bucket: target[1], accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, fetchImpl });
      const prefix = target[2] && !target[2].endsWith('/') ? `${target[2]}/` : target[2];
      const runChunks = Number(options.run);
      await new BucketBench({ client, prefix, statusCounts, objectCount: Number(options.objects), objectBytes: runChunks * 256 * 1024, rangeBytes: runChunks > 1 ? Math.min(10, runChunks) * 256 * 1024 : null, writeConcurrencies: options.writes.split(',').map(Number), resultsKey: options.results, concurrencies: options.concurrency === 'none' ? [] : options.concurrency.split(',').map(Number) }).run();
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

