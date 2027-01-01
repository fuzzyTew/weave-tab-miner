// test/fill-launcher.test.mjs — FillLauncher with VastHosts over a stand-in Vast.ai and bucket, on a
// scaled clock: it refuses a plan over the money cap, rents the cheapest offers, counts slices by
// their reports, destroys a machine Vast.ai says will never run and the rest at the time cap; the
// script keeps keys out of the command line; AkashHosts writes one deployment for every machine. Run: node test/fill-launcher.test.mjs
import { FillThroughputModel } from '../apps/node/fill-throughput.mjs';
import { RunWatch } from '../apps/node/run-watch.mjs';
import { AkashHosts, FillLauncher, FillLauncherCommand, FillMachineScript, FillPlan, LauncherAccount, VastHosts } from '../apps/node/fill-launch.mjs';
import { AccountBackup } from '../src/group/account-backup.js';
import { FillJob } from '../src/storage/fill-job.js';
import { S3Client } from '../src/storage/s3-client.js';
import { TestCase } from './test-case.mjs';

class StandInVast {
  /** Vast.ai's calls in memory: offers at `prices`; each instance as `behaviour(index)` says: 'report' (writes its slice's report, then destroys itself), 'crash', or 'hang'. */
  constructor({ prices, behaviour, bucket }) {
    Object.assign(this, { behaviour, bucket });
    this.offers = prices.map((price, index) => ({ id: 100 + index, host_id: 700 + index, dph_total: price, cpu_cores_effective: 16, inet_up: 1000, inet_down: 1000 }));
    this.instances = new Map();
    this.destroyed = [];
  }

  async searchOffers() {
    return this.offers;
  }

  async createInstance(offerId, { onstart }) {
    this.created = (this.created ?? 0) + 1; // ids and indexes never reused, as Vast's are not
    const id = 8999 + this.created;
    this.instances.set(id, { onstart, looks: 0, index: this.created - 1 });
    return id;
  }

  async instance(id) {
    const machine = this.instances.get(id);
    if (!machine) return null;
    machine.looks++;
    const kind = this.behaviour(machine.index);
    if (kind === 'crash') return { actual_status: 'exited' };
    if (kind === 'fail') {
      // It writes why it stopped where progress goes, then destroys itself.
      this.bucket.objects.set(`weave/fill-jobs/job1/reports/slice-${machine.index}.progress.json`, new TextEncoder().encode(JSON.stringify({ chunks: 0, failed: '--fill-slices needs --fill-job' })));
      this.instances.delete(id);
      return null;
    }
    if (kind === 'report' && machine.looks >= 2) {
      // Its slice: its index, or the first slice whose claim was removed (a replacement claims the freed slice).
      const slice = this.freedSlices?.length ? this.freedSlices.shift() : machine.index;
      this.bucket.objects.set(`weave/fill-jobs/job1/reports/slice-${slice}.json`, new TextEncoder().encode(JSON.stringify({ chunks: 4000, seconds: 600, packSeconds: 400, mebibytesPerSecond: 1.7 })));
      this.instances.delete(id); // it destroys itself after its report
      return null;
    }
    if (kind === 'slow') {
      // It writes progress each look (20 chunks a second at the test's minute polls) with ask and bucket counts, and never finishes.
      const chunks = machine.looks * 20 * 60;
      this.bucket.objects.set(`weave/fill-jobs/job1/reports/slice-${machine.index}.progress.json`, new TextEncoder().encode(JSON.stringify({ instance: id, chunks, at: this.now(), asks: { served: chunks, failed: 0 }, bucket: { requests: machine.looks, slowDowns: 0, droppedPacks: 0 } })));
    }
    return { actual_status: 'running' };
  }

  async instanceLogs() {
    return 'stand-in log';
  }

  async destroy(id) {
    this.destroyed.push(id);
    this.instances.delete(id);
  }
}

class FillLauncherTest extends TestCase {
  static launcher({ prices, behaviour, machines, maxDollars = 5, maxHours = 1 }) {
    const bucket = { objects: new Map(), get: async (key) => bucket.objects.get(key) ?? null, put: async (key, bytes) => bucket.objects.set(key, bytes), delete: async (key) => {
      bucket.objects.delete(key);
      const freed = /claims\/slice-(\d+)\.json$/.exec(key);
      if (freed) (client.freedSlices ??= []).push(Number(freed[1]));
    } };
    const client = new StandInVast({ prices, behaviour, bucket });
    let clock = 0;
    const hosts = new VastHosts({ client, offerFilter: {}, log: () => {} });
    client.now = () => clock;
    const launcher = new FillLauncher({
      hosts, bucket, job: new FillJob({ prefix: 'weave/', jobId: 'job1' }), plan: new FillPlan({ machines, chunksPerMachine: 4000, partition: 62 }), script: 'fill', maxDollars, maxHours, pollMs: 60_000,
      now: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {},
    });
    return { launcher, hosts, client, bucket };
  }

  async run() {
    const tooDear = FillLauncherTest.launcher({ prices: [0.5, 0.6], behaviour: () => 'report', machines: 2, maxDollars: 1 });
    const offered = await tooDear.hosts.offer(tooDear.launcher.plan, 1);
    const refused = await tooDear.launcher.run(offered).then(() => 'ran', (error) => error.message);
    this.report('a plan whose worst case passes the money cap starts nothing', /passes the cap/.test(refused) && tooDear.client.instances.size === 0, refused);

    const mixed = FillLauncherTest.launcher({ prices: [0.3, 0.1, 0.2, 0.9], behaviour: (index) => ['report', 'crash', 'hang'][index], machines: 3, maxDollars: 2 });
    const mixedOffer = await mixed.hosts.offer(mixed.launcher.plan, 1);
    const reports = await mixed.launcher.run(mixedOffer);
    this.report('the cheapest offers are rented, one per machine', mixed.hosts.machines.map((machine) => machine.offer.id).join() === '101,102,100');
    // --explore: a host already measured is left out, so a test fill learns a new one.
    const exploring = FillLauncherTest.launcher({ prices: [0.03, 0.04], behaviour: () => 'report', machines: 1 });
    exploring.hosts.client.offers.forEach((offer, index) => { offer.host_id = 500 + index; });
    exploring.hosts.model = new FillThroughputModel();
    exploring.hosts.model.observe({ offer: exploring.hosts.client.offers[0], chunks: 4000, seconds: 100 });
    exploring.hosts.exploreOnly = true;
    await exploring.hosts.offer(new FillPlan({ machines: 1, chunksPerMachine: 4000, partition: 62 }), 1);
    this.report('exploring leaves out hosts already measured, even the cheapest', exploring.hosts.chosen[0].host_id === 501, `${exploring.hosts.chosen[0].host_id}`);

    const capped = FillLauncherTest.launcher({ prices: [0.054, 0.03, 0.2], behaviour: () => 'report', machines: 1, maxDollars: 0.05 });
    const cappedOffer = await capped.hosts.offer(new FillPlan({ machines: 1, chunksPerMachine: 4000, partition: 62 }), 1, { maxDollars: 0.05 });
    this.report('offers whose hour passes the cap are left out before ranking', cappedOffer.dollarsCap <= 0.05 && capped.hosts.chosen[0].dph_total === 0.03, `${cappedOffer.dollarsCap}`);
    const recorded = JSON.parse(new TextDecoder().decode(mixed.bucket.objects.get('weave/fill-jobs/job1/machines.json')));
    this.report('the job records which offer each machine is', recorded.machines.length === 3 && recorded.machines.map((machine) => machine.offer.id).join() === '101,102,100' && recorded.machines.every((machine) => machine.instanceId !== undefined), JSON.stringify(recorded.machines[0]));
    this.report('a report in the bucket counts its slice; the time cap ends the wait for the rest', reports.length === 1 && reports[0].slice === 0 && reports[0].chunks === 4000);
    // A machine that fails says why, and with every machine ended the launcher stops waiting.
    // With a RunWatch, a machine under 30 chunks/s after its grace is replaced: destroyed, its claim removed, the next
    // offer on another host rented; the replacement (here one that finishes) completes the slice.
    const replacing = FillLauncherTest.launcher({ prices: [0.04, 0.045], behaviour: (index) => (index === 0 ? 'slow' : 'report'), machines: 1, maxDollars: 5, maxHours: 3 });
    const replaceLines = [];
    replacing.launcher.print = (line) => replaceLines.push(line);
    replacing.launcher.watch = new RunWatch({ plan: { chunksPerSecond: 100, dollars: 5 }, now: () => replacing.launcher.now() });
    await replacing.launcher.run(await replacing.hosts.offer(new FillPlan({ machines: 1, chunksPerMachine: 4000, partition: 62 }), 3, { maxDollars: 5 }));
    this.report('a slow machine is replaced by the next offer on another host, which finishes the slice', replaceLines.some((line) => /replaced slice 0's machine 9000/.test(line)) && replaceLines.some((line) => /rented offer 101 as instance 9001, replacing 9000/.test(line)) && replacing.client.destroyed.includes(9000) && replacing.launcher.reports.has(0), replaceLines.slice(-4).join(' | '));
    this.report('it shows the ask and bucket counts once', replaceLines.filter((line) => /slice 0 counts: asks/.test(line)).length === 1);

    // With no spare offer, the slow machine fills on, and the together check stops the run well before its hour limit.
    const watched = FillLauncherTest.launcher({ prices: [0.04], behaviour: () => 'slow', machines: 1, maxDollars: 5, maxHours: 3 });
    const watchLines = [];
    watched.launcher.print = (line) => watchLines.push(line);
    watched.launcher.watch = new RunWatch({ plan: { chunksPerSecond: 100, dollars: 5 }, now: () => watched.launcher.now() });
    await watched.launcher.run(await watched.hosts.offer(new FillPlan({ machines: 1, chunksPerMachine: 4000, partition: 62 }), 3));
    const watchStopLine = watchLines.find((line) => /stop check: all machines together/.test(line));
    this.report('with no spare, the run stops on the together check before its hour limit', watchLines.some((line) => /no spare offer is left/.test(line)) && Boolean(watchStopLine) && watched.launcher.clock.elapsedMs < 3 * 3_600_000 && watched.client.destroyed.length >= 1, watchStopLine ?? watchLines.slice(-3).join(' | '));

    const failing = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'fail', machines: 1, maxDollars: 2, maxHours: 1 });
    const failLines = [];
    failing.launcher.print = (line) => failLines.push(line);
    await failing.launcher.run(await failing.hosts.offer(failing.launcher.plan, 1));
    const ending = failLines.find((line) => /every machine has ended/.test(line)) ?? '';
    this.report('when every machine has ended without its report, the launcher stops at once and says why', /\(up 1m 00s,/.test(ending) && /stopped with an error: --fill-slices needs --fill-job/.test(ending), ending);

    // A machine that never saves progress (stuck before its first batch) is stopped, not left billing.
    const stuck = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'hang', machines: 1, maxDollars: 5, maxHours: 2 });
    const stuckLines = [];
    stuck.launcher.print = (line) => stuckLines.push(line);
    await stuck.launcher.run(await stuck.hosts.offer(stuck.launcher.plan, 2));
    this.report('a machine with no progress 20 minutes in is stopped, long before the time cap', stuckLines.some((line) => /\(up 21m 00s,.*no machine has saved any progress/.test(line)) && stuck.client.instances.size === 0, stuckLines.find((line) => /no machine has saved/.test(line)));

    // A machine that wrote progress and then went silent (its bucket refusing writes) is stopped after ten minutes, its log printed.
    const silent = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'hang', machines: 1, maxDollars: 5, maxHours: 2 });
    const silentLines = [];
    silent.launcher.print = (line) => silentLines.push(line);
    silent.client.instanceLogs = async () => 'warn: could not save 128 chunk(s): storage cap exceeded';
    silent.launcher.bucket.objects.set('weave/fill-jobs/job1/reports/slice-0.progress.json', new TextEncoder().encode(JSON.stringify({ chunks: 1000, at: 60_000 })));
    await silent.launcher.run(await silent.hosts.offer(silent.launcher.plan, 2));
    const stopLine = silentLines.find((line) => /no machine has written progress/.test(line)) ?? '';
    this.report('a machine silent for over ten minutes after writing progress is stopped, its log printed', /\(up 1[12]m/.test(stopLine) && silentLines.some((line) => /storage cap exceeded/.test(line)) && silent.client.instances.size === 0, stopLine);

    // A machine's log tail, carried in its progress, is shown once per line as it grows.
    const streaming = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'hang', machines: 1, maxDollars: 5, maxHours: 1 });
    const streamed = [];
    streaming.launcher.print = (line) => streamed.push(line);
    const progressKey = 'weave/fill-jobs/job1/reports/slice-0.progress.json';
    const setTail = (tail) => streaming.launcher.bucket.objects.set(progressKey, new TextEncoder().encode(JSON.stringify({ chunks: 0, logTail: tail })));
    setTail(['17:31:48 claimed slice 0 of 1']);
    await streaming.launcher.showNewLogLines();
    setTail(['17:31:48 claimed slice 0 of 1', '17:32:10 packed and held 256 chunks in 40 s']);
    await streaming.launcher.showNewLogLines();
    this.report('the machine\'s log is streamed, each line once', streamed.join('|') === '  [slice 0] 17:31:48 claimed slice 0 of 1|  [slice 0] 17:32:10 packed and held 256 chunks in 40 s', streamed.join('|'));
    // Its first lines arrive even when a busy log has pushed them out of the newest before the launcher looks.
    const busy = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'hang', machines: 1, maxDollars: 5, maxHours: 1 });
    const busyLines = [];
    busy.launcher.print = (line) => busyLines.push(line);
    busy.launcher.bucket.objects.set(progressKey, new TextEncoder().encode(JSON.stringify({ chunks: 0, firstLines: ['18:22:50 code at abc', '18:22:51 packing in 7 RandomX thread(s)'], logTail: ['18:23:49 chunk at 1 failed'] })));
    await busy.launcher.showNewLogLines();
    this.report('a machine\'s first lines are shown though its newest have moved on', busyLines.join('|') === '  [slice 0] 18:22:50 code at abc|  [slice 0] 18:22:51 packing in 7 RandomX thread(s)|  [slice 0] 18:23:49 chunk at 1 failed', busyLines.join('|'));

    // A report an earlier launch left in the bucket does not end this one.
    const earlier = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'hang', machines: 1, maxDollars: 2, maxHours: 0.5 });
    earlier.launcher.bucket.objects.set('weave/fill-jobs/job0/reports/slice-0.json', new TextEncoder().encode(JSON.stringify({ chunks: 4000, seconds: 776, packSeconds: 139, mebibytesPerSecond: 1.3 })));
    earlier.launcher.bucket.objects.set('weave/fill-reports/fill-0.json', new TextEncoder().encode(JSON.stringify({ chunks: 4000, seconds: 776, packSeconds: 139, mebibytesPerSecond: 1.3 })));
    const notMine = await earlier.launcher.run(await earlier.hosts.offer(earlier.launcher.plan, 0.5));
    this.report('reports from an earlier launch do not count as this one\'s', notMine.length === 0);

    const lines = [];
    const stamped = FillLauncherTest.launcher({ prices: [0.6], behaviour: () => 'hang', machines: 1, maxDollars: 2, maxHours: 0.5 });
    stamped.launcher.print = (line) => lines.push(line);
    stamped.launcher.bucket.objects.set('weave/fill-jobs/job1/reports/slice-0.progress.json', new TextEncoder().encode(JSON.stringify({ chunks: 1280, skipped: 3, lastSkipReason: 'HTTP 404' })));
    await stamped.launcher.run(await stamped.hosts.offer(stamped.launcher.plan, 0.5));
    this.report('lines carry the time up and the cost so far, and a status line comes every few minutes', lines.some((line) => /\(up 5m 00s, about \$0\.05\) still filling: 0 of 1 slices reported; 1,280 of 4,000 chunks so far, 3 not found \(last: HTTP 404\)/.test(line)) && /\(up 31m 00s, about \$0\.31\) every machine stopped/.test(lines.at(-1)), lines.at(-1));
    this.report('a crashed machine is destroyed at once, and the hanging one at the end', mixed.client.destroyed.length === 2 && mixed.client.instances.size === 0, mixed.client.destroyed.join());

    const plan = new FillPlan({ machines: 4, chunksPerMachine: 1000, partition: 62 });
    const script = FillMachineScript.build({ repoUrl: 'https://example.test/repo', ref: 'abc123', store: 's3://bucket/weave', address: 'A'.repeat(43), plan, job: new FillJob({ prefix: 'weave/', jobId: 'job9' }), maxHours: 2, env: { AWS_SECRET_ACCESS_KEY: "se'cret" }, runBufferGib: 2, afterwards: 'sleep infinity' });
    this.report('the script passes keys by environment, quoted, never as arguments', script.includes("export AWS_SECRET_ACCESS_KEY='se'\\''cret'") && !/miner\.mjs[^\n]*cret/.test(script));
    this.report('every machine runs the same script, claiming one of the slices, under a time limit, then the hosts\' last step', /timeout 7200 node apps\/node\/miner\.mjs .*--fill-slices 4 --fill-job job9 /.test(script) && script.endsWith('sleep infinity'));
    this.report('the machine passes the revision it checked out to the miner', script.includes('export WEAVE_CODE_REVISION=$(git rev-parse HEAD)'));
    this.report('it fits Vast.ai\'s 4048-character limit', script.length < 4048, `${script.length} characters`);
    // Earlier reports carry the offer their machine was, from the job's machines record, for learning per host.
    const stored = new Map([
      ['b/fill-jobs/j1/machines.json', { machines: [{ instanceId: 501, offer: { id: 9, host_id: 77, geolocation: 'Seoul, KR' } }] }],
      ['b/fill-jobs/j1/reports/slice-0.json', { instance: '501', chunks: 4000, seconds: 80 }],
      ['b/fill-jobs/j1/reports/slice-1.json', { instance: '999', chunks: 4000, seconds: 90 }],
      ['b/fill-jobs/j0/reports/slice-0.json', { chunks: 4000, seconds: 100 }],
    ]);
    const reportsBucket = { list: async () => ({ keys: [...stored.keys()] }), get: async (key) => new TextEncoder().encode(JSON.stringify(stored.get(key))) };
    const withOffers = await FillLauncherCommand.earlierReports(reportsBucket, 'b/');
    const matched = withOffers.filter((earlier) => earlier.offer);
    this.report('earlier reports get the offer their machine was, where the job recorded it', withOffers.length === 3 && matched.length === 1 && matched[0].offer.host_id === 77 && matched[0].seconds === 80, JSON.stringify(withOffers));
    this.report('an offer\'s learning facts are kept, nothing else', JSON.stringify(Object.keys(FillLauncher.offerFacts({ id: 1, host_id: 2, geolocation: 'x', extra: 'secret', dph_total: 0.1 })).filter((key) => key !== undefined)) === JSON.stringify(['id', 'machine_id', 'host_id', 'geolocation', 'dph_total', 'cpu_cores_effective', 'cpu_ram', 'inet_down', 'inet_up']));
    const native = FillMachineScript.nativeStep('https://github.com/owner/repo.git');
    this.report('the native packer comes from the release for its code\'s tree, checked, else is built', native.includes('U=https://github.com/owner/repo/releases/download/weave-entropy-$T') && native.includes('git rev-parse HEAD:native/weave-entropy') && native.includes('sha256sum -c weave-entropy.sha256') && /else .*cmake --build/.test(native) && script.includes('releases/download/weave-entropy-'));
    const benchJob = new FillJob({ prefix: 'weave/', jobId: 'job9' });
    const benched = FillMachineScript.build({ repoUrl: 'https://example.test/repo', ref: 'abc123', store: 's3://bucket/weave', address: 'A'.repeat(43), plan, job: benchJob, maxHours: 2, env: {}, runBufferGib: 2, afterwards: 'sleep infinity', saveConcurrency: '64', uploadBench: '8,32,96' });
    const benchAt = benched.indexOf('bucket-bench.mjs');
    this.report('an upload measurement runs before the fill, writes only, saving its numbers in the job', benchAt > 0 && benchAt < benched.indexOf('miner.mjs') && /--objects 96 --run 32 --writes 8,32,96 --concurrency none --results "weave\/fill-jobs\/job9\/upload-bench\/\$\(hostname\)\.json" \|\| echo/.test(benched), benched.slice(benchAt, benchAt + 200));
    this.report('the saves at once reach the miner', /miner\.mjs .*--save-concurrency '64'/.test(benched) && /--save-concurrency 'auto'/.test(script));
    this.report('with the measurement it still fits Vast.ai\'s limit', benched.length < 4048, `${benched.length} characters`);
    const badBench = (() => { try { FillMachineScript.uploadBench('s3://b/w', '8;rm', 'x/'); return 'accepted'; } catch (error) { return error.message; } })();
    this.report('concurrencies other than numbers are refused, never put in the script', /--upload-bench is write concurrencies/.test(badBench), badBench);
    const printed = [];
    const results = { objectBytes: 8 * 2 ** 20, phases: [{ label: 'write, 8 at a time', mebibytesPerSecond: 9.5, oneRequestMebibytesPerSecond: 1.2, medianMs: 6600, failures: 0, otherStatuses: 'none' }] };
    const benchBucket = { list: async ({ prefix }) => ({ keys: prefix === 'weave/fill-jobs/job9/upload-bench/' ? ['weave/fill-jobs/job9/upload-bench/C.12345.json'] : [] }), get: async () => new TextEncoder().encode(JSON.stringify(results)) };
    await FillLauncherCommand.printUploadBenches(benchBucket, benchJob, { log: (line) => printed.push(line) });
    this.report('the launcher prints each machine\'s measurement', printed[0] === 'uploads from C.12345, objects of 8 MiB:' && printed[1] === '  write, 8 at a time: 9.5 MiB/s in all, 1.2 MiB/s each, median 6600 ms, 0 failed, other statuses: none', printed.join(' | '));

    const written = new Map();
    const akash = new AkashHosts({ path: '/tmp/deploy.yaml', cpu: 8, maxUaktPerBlock: 1000, log: () => {}, writeFile: async (path, text) => written.set(path, text) });
    const akashOffer = await akash.offer(plan, 2);
    await akash.start(plan, script);
    const sdl = written.get('/tmp/deploy.yaml') ?? '';
    this.report('for Akash, one deployment asks for a copy per machine, running the script as one quoted argument', /count: 4/.test(sdl) && sdl.includes(JSON.stringify(script)) && /cpu: \{ units: 8 \}/.test(sdl));
    this.report('its cap is in AKT, not dollars, and the escrow deposit bounds it', akashOffer.dollarsCap === null && /2\.40 AKT\/h, 4\.80 AKT over 2 h/.test(akashOffer.lines[0]), akashOffer.lines[0]);

    // What is missing is asked for, secrets unseen; given options and environment are not asked again.
    const asked = [];
    const prompt = { interactive: true, ask: async (question, { fallback, secret }) => { asked.push(`${question}${secret ? ' (unseen)' : ''}`); return fallback || 'answer'; } };
    const options = FillLauncherCommand.parse(['--address', 'A'.repeat(43), '--hosts', 'vast']);
    const env = await FillLauncherCommand.complete(options, { VAST_API_KEY: 'given' }, prompt);
    this.report('only what is missing is asked, keys unseen, the endpoint with its default', !asked.some((question) => /address|Vast/.test(question)) && asked.some((question) => /B2 application key \(unseen\)/.test(question)) && env.WEAVE_S3_ENDPOINT.includes('backblazeb2') && options.store === 'answer', asked.join('; '));
    const akashAsked = [];
    await FillLauncherCommand.complete(FillLauncherCommand.parse(['--hosts', 'akash']), {}, { interactive: true, ask: async (question) => { akashAsked.push(question); return 'answer'; } });
    this.report('for Akash no Vast.ai key is asked', !akashAsked.some((question) => /Vast/.test(question)));
    const piped = await FillLauncherCommand.complete(FillLauncherCommand.parse(['--hosts', 'vast']), {}, { interactive: false }).then(() => 'asked', (error) => error.message);
    this.report('without a terminal it says what is missing instead of asking', /--store is needed/.test(piped), piped);

    // With no --partition: the bucket's earlier one, else a random whole one below the newest two.
    const weave = async () => ({ weave_size: String(10n * 3_600_000_000_000n + 5n) });
    const empty = { list: async () => ({ keys: [] }), get: async () => null };
    const fresh = await FillLauncherCommand.choosePartition({ bucket: empty, prefix: 'weave/', currentBlock: weave, random: () => 0.999 });
    const filled = { list: async ({ prefix }) => ({ keys: prefix.endsWith('fill-jobs/') ? ['weave/fill-jobs/a/claims/slice-0.json', 'weave/fill-jobs/a/reports/slice-0.progress.json', 'weave/fill-jobs/a/reports/slice-0.json'] : [] }), get: async () => new TextEncoder().encode(JSON.stringify({ partition: 3 })) };
    const again = await FillLauncherCommand.choosePartition({ bucket: filled, prefix: 'weave/', currentBlock: weave });
    this.report('a new bucket gets a random whole partition, never the newest two', fresh.partition === 7, fresh.why);
    this.report('a bucket filled before keeps its partition', again.partition === 3, again.why);
    const blocked = await FillLauncherCommand.choosePartition({ bucket: empty, prefix: 'weave/', currentBlock: async () => { throw new Error('no gateway succeeded\nGET x: TypeError: fetch failed'); }, knownWeaveSize: String(5n * 3_600_000_000_000n), random: () => 0.999, log: () => {} });
    this.report('when the current block cannot be read, a weave size known before still bounds the choice', blocked.partition === 2, blocked.why);
    let surveyed = null;
    const held = await FillLauncherCommand.choosePartition({ bucket: empty, prefix: 'weave/', currentBlock: weave, log: () => {}, survey: async (partitions) => { surveyed = partitions; return [{ partition: 5, holders: 9.5, covered: 1 }, { partition: 2, holders: 1, covered: 0.4 }]; } });
    this.report('a new bucket with a survey gets the partition the nodes hold best, among the whole ones', held.partition === 5 && surveyed.length === 8 && /hold best/.test(held.why), held.why);
    const failedSurvey = await FillLauncherCommand.choosePartition({ bucket: empty, prefix: 'weave/', currentBlock: weave, random: () => 0.999, log: () => {}, survey: async () => { throw new Error('no nodes answered'); } });
    this.report('a survey that fails leaves the random choice', failedSurvey.partition === 7);
    const keptWell = await FillLauncherCommand.choosePartition({ bucket: filled, prefix: 'weave/', currentBlock: weave, log: () => {}, survey: async () => [{ partition: 5, holders: 9.5, covered: 1 }, { partition: 3, holders: 6, covered: 0.9 }] });
    this.report('a filled bucket keeps its partition while the nodes hold it at least half as well as the best', keptWell.partition === 3, keptWell.why);
    const movedOff = await FillLauncherCommand.choosePartition({ bucket: filled, prefix: 'weave/', currentBlock: weave, log: () => {}, survey: async (partitions) => [{ partition: 5, holders: 9.5, covered: 1 }, { partition: 3, holders: partitions.includes(3) ? 1.2 : 0, covered: 0.2 }] });
    this.report('and moves to the best-held one when its own is held much less', movedOff.partition === 5 && /earlier partition 3 much less/.test(movedOff.why), movedOff.why);

    // The page's account, opened by passphrase, fills in the bucket and keys, and keeps what was typed for next time.
    const backup = new AccountBackup({ iterations: 1000 }); // few rounds: the test is about the flow, not the strength
    const derived = await backup.derive('test passphrase words');
    const { sealed } = await backup.seal(derived, { memberKey: 'a'.repeat(64), keyShares: {}, buckets: [{ bucket: 'my-bucket', prefix: 'weave', endpoint: 'https://s3.us-east-005.backblazeb2.com', keyId: 'kid', secret: 'ksecret' }] });
    // One gateway answers with an error page, the other with the backup: the backup still opens.
    const gateway = { taggedIds: async () => ['backup-1'], dataBytesFromEach: async () => [{ gatewayUrl: 'https://one.test', bytes: new TextEncoder().encode('<html>blocked</html>') }, { gatewayUrl: 'https://two.test', bytes: sealed }] };
    const onlyPages = { taggedIds: async () => ['backup-1'], dataBytesFromEach: async () => [{ gatewayUrl: 'https://one.test', bytes: new TextEncoder().encode('<html><body>blocked by a firewall</body></html>') }, { gatewayUrl: 'https://two.test', error: 'TypeError: fetch failed' }] };
    const why = await backup.fetchNewest(derived, onlyPages).then(() => 'opened', (error) => error.message);
    this.report('when no copy opens, it says what each gateway gave', /one\.test: \d+ bytes of text/.test(why) && /two\.test: TypeError/.test(why), why);
    const account = new LauncherAccount({ backup, sources: { request: (action) => action(gateway) }, sharedWallet: async () => null });
    const answers = ['test passphrase words', 'y'];
    const accountPrompt = { interactive: true, ask: async () => answers.shift() ?? '', confirm: async () => true };
    const quiet = console.log;
    console.log = () => {};
    const opened = await account.open(accountPrompt);
    const accountOptions = FillLauncherCommand.parse([]);
    const accountEnv = {};
    await account.applyTo(accountOptions, accountEnv, accountPrompt);
    let sent = null;
    backup.publish = async (_, contents) => { sent = contents; return 'new-item'; };
    accountOptions.hosts = 'vast';
    accountOptions.address = 'A'.repeat(43);
    accountEnv.VAST_API_KEY = 'vast-key';
    await account.offerToSave(accountOptions, accountEnv, accountPrompt);
    console.log = quiet;
    this.report('the account gives the bucket, its keys and endpoint', opened && accountOptions.store === 's3://my-bucket/weave' && accountEnv.AWS_ACCESS_KEY_ID === 'kid' && accountEnv.AWS_SECRET_ACCESS_KEY === 'ksecret' && /us-east-005/.test(accountEnv.WEAVE_S3_ENDPOINT));
    this.report('what was typed is kept in the account, beside what it held', sent?.fillLauncher?.vastApiKey === 'vast-key' && sent.fillLauncher.address === 'A'.repeat(43) && sent.memberKey === 'a'.repeat(64) && sent.buckets.length === 1);
    const nextTime = { ...accountOptions, hosts: null, address: null };
    const nextEnv = {};
    await account.applyTo(nextTime, nextEnv, accountPrompt);
    this.report('next time it is filled in from the account', nextTime.hosts === 'vast' && nextEnv.VAST_API_KEY === 'vast-key');
    // An older backup opens but a newer one's copies all fail: the launcher says so, not only that the older holds no bucket.
    const { sealed: olderSealed } = await backup.seal(derived, { memberKey: 'a'.repeat(64), keyShares: {}, buckets: [] });
    const partly = { taggedIds: async () => ['newer-1', 'older-1'], lastTaggedSearch: { answered: 3, asked: 5, failures: ['https://blocked.test: fetch failed (ECONNREFUSED)'] },
      dataBytesFromEach: async (itemId) => (itemId === 'older-1' ? [{ gatewayUrl: 'https://two.test', bytes: olderSealed }] : [{ gatewayUrl: 'https://two.test', error: 'TimeoutError: timed out' }]) };
    const partlyLines = [];
    console.log = (line) => partlyLines.push(line);
    await new LauncherAccount({ backup, sources: { request: (action) => action(partly) }, sharedWallet: async () => null }).open({ interactive: true, ask: async () => 'test passphrase words', confirm: async () => false });
    console.log = quiet;
    const shown = partlyLines.join('\n');
    this.report('the search is always told: gateways answered, backups found, and why one did not open', /3 of 5 gateway\(s\) answered and found 2 backup\(s\); 1 opened/.test(shown) && /did not answer: https:\/\/blocked\.test/.test(shown) && /not opened: newer-1… from two\.test: TimeoutError/.test(shown), shown);
    const bare = new LauncherAccount({ backup, sources: { request: (action) => action(gateway) }, sharedWallet: async () => null });
    bare.account = { memberKey: 'b'.repeat(64), keyShares: {}, buckets: [] };
    const typedBucket = bare.wanted({ store: 's3://other/weave', hosts: 'akash', address: null }, { AWS_ACCESS_KEY_ID: 'k2', AWS_SECRET_ACCESS_KEY: 's2', WEAVE_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com' });
    this.report('a bucket typed in, that the account lacks, is kept in the page\'s shape, so the page connects it too', typedBucket.changed && typedBucket.buckets[0]?.bucket === 'other' && typedBucket.buckets[0].keyId === 'k2' && typedBucket.buckets[0].region === 'us-east-005' && typedBucket.buckets[0].rememberKey);
    const joinedAccount = AccountBackup.joined([
      { account: { memberKey: 'm', buckets: [], fillLauncher: null } },
      { account: { memberKey: 'old', buckets: [{ endpoint: 'e', bucket: 'b', prefix: 'weave', keyId: 'k', secret: 's' }], fillLauncher: { hosts: 'vast' } } },
    ]);
    this.report('backups are joined: the newest\'s fields, and every bucket any of them holds', joinedAccount.memberKey === 'm' && joinedAccount.buckets.length === 1 && joinedAccount.buckets[0].secret === 's' && joinedAccount.fillLauncher?.hosts === 'vast');
    this.report('a B2 endpoint names its region', S3Client.regionOf('https://s3.us-east-005.backblazeb2.com') === 'us-east-005' && S3Client.regionOf('https://acct.r2.cloudflarestorage.com') === 'auto');
    // A launcher-only account: a new passphrase opens only the bucket in use, its keys and the launcher's field; no member key or shares.
    const onlyBackup = new AccountBackup({ iterations: 1000 });
    const published = [];
    onlyBackup.publish = async (publishedDerived, publishedAccount) => { published.push({ publishedDerived, publishedAccount }); return 'launcher-item'; };
    const mainAccount = new LauncherAccount({ backup: onlyBackup, sources: null, sharedWallet: async () => null });
    mainAccount.account = {
      memberKey: 'secret member key', keyShares: { one: 'share' },
      buckets: [
        { endpoint: 'https://s3.test', bucket: 'fills', prefix: 'weave', keyId: 'id1', secret: 'key1' },
        { endpoint: 'https://s3.test', bucket: 'other', prefix: '', keyId: 'id2', secret: 'key2' },
      ],
      fillLauncher: { hosts: 'vast', address: 'a'.repeat(43), vastApiKey: 'vast key' },
    };
    const made = await mainAccount.makeLauncherOnly({ store: 's3://fills/weave', hosts: 'vast', address: 'a'.repeat(43) }, { VAST_API_KEY: 'vast key' });
    const sealedFor = published[0];
    const reopened = await onlyBackup.open(await onlyBackup.derive(made.passphrase), (await onlyBackup.seal(sealedFor.publishedDerived, sealedFor.publishedAccount)).sealed);
    this.report('a launcher-only account holds the bucket in use, its keys and the Vast.ai key, and no member key or shares',
      /^launcher-[A-Za-z0-9_-]{32}$/.test(made.passphrase) && reopened.account.buckets.length === 1 && reopened.account.buckets[0].bucket === 'fills'
      && reopened.account.fillLauncher.vastApiKey === 'vast key' && !('memberKey' in reopened.account) && !('keyShares' in reopened.account) && reopened.account.launcherOnly === true,
      JSON.stringify(reopened.account).slice(0, 200));
    const nothingToCopy = await mainAccount.makeLauncherOnly({ store: 's3://nowhere/x' }, {}).then(() => 'made', (error) => error.message);
    this.report('it refuses when the store has no bucket with keys to copy', /no bucket with keys/.test(nothingToCopy), nothingToCopy);
    // A machine whose fill failed labels itself and waits: the launcher shows its log, then destroys it.
    const failedLines = [];
    const destroyed = [];
    const vast = new VastHosts({ client: {
      instance: async () => ({ actual_status: 'running', label: 'weave-fill-failed-1' }),
      instanceLogs: async () => 'fill machine starting\nfatal: could not read from remote repository',
      destroy: async (id) => destroyed.push(id),
    }, offerFilter: {}, log: (line) => failedLines.push(line) });
    vast.machines = [{ instanceId: 42 }];
    await vast.check();
    this.report('a failed machine\'s log is shown, and the machine destroyed', failedLines.some((line) => line.includes('[instance 42] fatal: could not read')) && destroyed.join() === '42', failedLines.join(' | '));
    // A bucket that refuses writes is found before renting.
    const fullBucket = { put: async () => { throw new Error('S3 PUT x: 403 <?xml version="1.0"?>\n<Error>\n<Code>AccessDenied</Code>\n<Message>Cannot upload files, storage cap exceeded.</Message>\n</Error>'); }, delete: async () => {} };
    const writeRefusal = await FillLauncherCommand.checkWritable(fullBucket, 'weave/').then(() => 'took it', (error) => error.message);
    const writable = [];
    await FillLauncherCommand.checkWritable({ put: async (key) => writable.push(`put ${key.split('/').at(-1).split('-').slice(0, 2).join('-')}`), delete: async () => writable.push('delete') }, 'weave/');
    this.report('a bucket that refuses writes stops the launcher before renting, with the reason; one that takes them is left clean', /nothing is rented: .*storage cap/.test(writeRefusal) && writable.join() === 'put write-check,delete', `${writeRefusal} | ${writable.join()}`);

    const cleared = [];
    const clearing = { deleteEverything: async ({ prefix, onProgress }) => { cleared.push(prefix || 'all'); onProgress(1, 1); return { objects: 1, bytes: 2e9 }; } };
    const unconfirmed = await FillLauncherCommand.clearBucket(clearing, 'b', { confirmed: false, log: () => {} });
    const said = [];
    await FillLauncherCommand.clearBucket(clearing, 'b', { confirmed: true, log: (line) => said.push(line) });
    await FillLauncherCommand.clearBucket(clearing, 'b', { confirmed: true, prefix: 'test-fills/', log: () => {} });
    this.report('with --folder it clears only that folder', cleared.join() === 'all,test-fills/', cleared.join());
    this.report('--clear-bucket deletes only after a yes, and says how much went', unconfirmed === null && cleared.length === 2 && /2\.00 GB/.test(said.at(-1)), said.at(-1));
    const openedStore = FillLauncherCommand.openBucket('s3://b/weave', { AWS_ACCESS_KEY_ID: 'i', AWS_SECRET_ACCESS_KEY: 's', WEAVE_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com' });
    this.report('--folder keeps the bucket and replaces the folder', FillLauncherCommand.storeInFolder('s3://b/weave', '/test-fills/') === 's3://b/test-fills');
    this.report('a store opens as its bucket and a prefix ending in /', openedStore.bucketName === 'b' && openedStore.prefix === 'weave/' && openedStore.bucketEnv.WEAVE_S3_REGION === 'us-east-005');
    this.finish();
  }
}

await new FillLauncherTest().run();
