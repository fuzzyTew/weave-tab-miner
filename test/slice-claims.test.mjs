// test/slice-claims.test.mjs — SliceClaims over a stand-in bucket with an instant clock: machines
// started together claim different slices, done and freshly held slices are skipped, a slice
// whose machine died is claimed again, and two machines writing one claim at once agree on one
// winner. Run: node test/slice-claims.test.mjs
import { SliceClaims } from '../src/storage/slice-claims.js';
import { FillJob } from '../src/storage/fill-job.js';
import { TestCase } from './test-case.mjs';

class SliceClaimsTest extends TestCase {
  /** A bucket in memory; `onPut` may interleave another machine's write. */
  static bucket() {
    const objects = new Map();
    return { objects, get: async (key) => objects.get(key) ?? null, put: async (key, bytes) => { objects.set(key, bytes); } };
  }

  async run() {
    const bucket = SliceClaimsTest.bucket();
    let clock = 0;
    const claims = (random) => new SliceClaims({ bucket, job: new FillJob({ prefix: 'weave/', jobId: 'j1' }), sliceCount: 4, now: () => clock, sleep: async () => {}, random });
    const taken = [];
    for (let machine = 0; machine < 4; machine++) taken.push(await claims(() => 0.1).claim(`m${machine}`));
    this.report('four machines take four different slices', new Set(taken).size === 4 && !taken.includes(null), taken.join());
    this.report('a fifth finds none free', (await claims(() => 0.1).claim('m4')) === null);

    bucket.objects.set('weave/fill-jobs/j1/reports/slice-2.json', new TextEncoder().encode('{}'));
    clock += 4 * 3_600_000; // every claim is now stale
    const again = await claims(() => 0.5).claim('late');
    this.report('a stale claim is taken again, but never a done slice', again === 3, `${again}`);

    // Two machines claim at once: the second writes between the first's write and its read-back.
    const race = SliceClaimsTest.bucket();
    let second = null;
    const first = new SliceClaims({ bucket: race, job: new FillJob({ jobId: 'race' }), sliceCount: 1, sleep: async () => { if (!second) second = new SliceClaims({ bucket: race, job: new FillJob({ jobId: 'race' }), sliceCount: 1, sleep: async () => {} }).claim('b'); await second; } });
    const firstGot = await first.claim('a');
    this.report('of two machines claiming at once, exactly one gets the slice', [firstGot, await second].filter((slice) => slice === 0).length === 1, `${firstGot}, ${await second}`);

    // A later job's claims and reports are its own: an earlier job's report does not finish it.
    const later = new SliceClaims({ bucket, job: new FillJob({ prefix: 'weave/', jobId: 'j2' }), sliceCount: 4, now: () => clock, sleep: async () => {}, random: () => 0.6 });
    this.report('a new job claims slices an earlier job finished', (await later.claim('next')) === 2);
    const legacy = FillJob.legacy('weave/');
    this.report('a machine given no job by an older launcher reports where that launcher looks', legacy.reportKey(0) === 'weave/fill-reports/fill-0.json' && legacy.claimKey(0) === 'weave/claims/slice-0.json' && legacy.writerFor(0) === 'fill-0' && legacy.logKey(0) === 'weave/fill-reports/fill-0.log');
    this.report('a job keeps each machine\'s whole log in its folder', new FillJob({ prefix: 'weave/', jobId: 'j1' }).logKey(2) === 'weave/fill-jobs/j1/logs/slice-2.log');
    this.finish();
  }
}

await new SliceClaimsTest().run();
