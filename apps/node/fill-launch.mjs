// apps/node/fill-launch.mjs — the fill launcher's parts (FillPlan, FillMachineScript, FillLauncher,
// FillLauncherCommand); fill-launcher.mjs is the command that runs them.
import { S3Client } from '../../src/storage/s3-client.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { VastClient } from './vast-client.mjs';

export class FillPlan {
  /**
   * `machines` slices of one partition, each `chunksPerMachine` chunks from its own start
   * (ChunkFiller's randomFraction: where in the partition's buckets the fill begins), spread
   * evenly so the slices do not overlap while each stays under its share of the buckets.
   */
  constructor({ machines, chunksPerMachine, partition }) {
    Object.assign(this, { machines, chunksPerMachine, partition });
  }

  slices() {
    return Array.from({ length: this.machines }, (_, index) => ({ index, writer: `fill-${index}`, fillStart: index / this.machines, chunks: this.chunksPerMachine }));
  }

  get totalBytes() {
    return this.machines * this.chunksPerMachine * ConsensusConstants.DATA_CHUNK_SIZE;
  }
}

export class FillMachineScript {
  /**
   * The start script for one machine: fetch this repository at `ref`, run the Node miner's
   * --fill-only for the slice under a time limit, then destroy itself through Vast.ai with
   * the instance key Vast.ai gives it (CONTAINER_API_KEY; CONTAINER_ID names it). Errors
   * stay in /root/fill.log, which the launcher's report names.
   */
  static build({ repoUrl, ref, store, address, partition, slice, maxHours, env, runBufferGib }) {
    const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
    const exports = Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n');
    const storeSpec = `${store}${store.includes('?') ? '&' : '?'}writer=${slice.writer}`;
    return [
      exports,
      `git init -q /w && cd /w && git fetch -q --depth 1 ${quote(repoUrl)} ${quote(ref)} && git checkout -q FETCH_HEAD`,
      `timeout ${Math.round(maxHours * 3600)} node apps/node/miner.mjs --address ${quote(address)} --partition ${partition} --chunks ${slice.chunks} --fill-only --fill-start ${slice.fillStart} --run-buffer ${runBufferGib} --store ${quote(storeSpec)} > /root/fill.log 2>&1`,
      'curl -s -X DELETE -H "Authorization: Bearer $CONTAINER_API_KEY" "https://console.vast.ai/api/v0/instances/$CONTAINER_ID/"',
    ].join('\n');
  }
}

export class FillLauncher {
  /**
   * Rents `plan`'s machines from `provider` (a VastClient, or anything with searchOffers,
   * createInstance, instance, destroy), each running FillMachineScript, and watches `bucket`
   * (an S3Client) for each machine's fill-reports/<writer>.json under `prefix`.
   *
   * Caps: refuses to start when machines × hourly price × `maxHours` passes `maxDollars`;
   * destroys every machine at `maxHours`. A machine is destroyed as soon as its report
   * arrives, or when Vast.ai says it will never run. `pollMs` paces the watching; `now` and
   * `sleep` are the clock (tests scale time down). `log` hears every step.
   */
  constructor({ provider, bucket, prefix, plan, offerFilter, scriptFor, image = 'node:22', diskGb = 16, maxDollars, maxHours, pollMs = 15_000, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log }) {
    Object.assign(this, { provider, bucket, prefix, plan, offerFilter, scriptFor, image, diskGb, maxDollars, maxHours, pollMs, now, sleep, log });
    this.machines = []; // { slice, offer, instanceId, state: 'starting' | 'running' | 'done' | 'failed' | 'stopped', report }
  }

  /** The cheapest offers, one per machine, and what they would cost at most: { offers, dollarsPerHour, dollarsCap }. */
  async chooseOffers() {
    const offers = (await this.provider.searchOffers(this.offerFilter)).sort((left, right) => left.dph_total - right.dph_total);
    const chosen = offers.slice(0, this.plan.machines);
    if (chosen.length < this.plan.machines) throw new Error(`only ${chosen.length} offers match, for ${this.plan.machines} machines: loosen the filters`);
    const dollarsPerHour = chosen.reduce((total, offer) => total + offer.dph_total, 0);
    return { offers: chosen, dollarsPerHour, dollarsCap: dollarsPerHour * this.maxHours };
  }

  /** Rents every machine, watches until each is done or stopped, destroys them all; resolves the reports. */
  async run() {
    const { offers, dollarsPerHour, dollarsCap } = await this.chooseOffers();
    if (dollarsCap > this.maxDollars) throw new Error(`${this.plan.machines} machines at $${dollarsPerHour.toFixed(3)}/h for ${this.maxHours} h could cost $${dollarsCap.toFixed(2)}, over the cap of $${this.maxDollars}`);
    this.log(`renting ${offers.length} machine(s) at $${dollarsPerHour.toFixed(3)}/h in all, at most $${dollarsCap.toFixed(2)} over ${this.maxHours} h`);
    const startedAt = this.now();
    try {
      for (const [index, slice] of this.plan.slices().entries()) {
        const offer = offers[index];
        const instanceId = await this.provider.createInstance(offer.id, { image: this.image, diskGb: this.diskGb, onstart: this.scriptFor(slice), label: `weave-${slice.writer}` });
        this.machines.push({ slice, offer, instanceId, state: 'starting', report: null });
        this.log(`${slice.writer}: rented offer ${offer.id} as instance ${instanceId} ($${offer.dph_total.toFixed(3)}/h, ${offer.cpu_cores_effective ?? '?'} cores, ${offer.inet_up ?? '?'}/${offer.inet_down ?? '?'} Mbps up/down)`);
      }
      while (this.machines.some((machine) => ['starting', 'running'].includes(machine.state))) {
        if (this.now() - startedAt > this.maxHours * 3_600_000) {
          this.log(`the ${this.maxHours} h limit is reached: stopping every machine`);
          break;
        }
        await this.sleep(this.pollMs);
        await this.check();
      }
    } finally {
      await this.destroyAll();
    }
    return this.machines.map(({ slice, instanceId, state, report }) => ({ writer: slice.writer, instanceId, state, report }));
  }

  /** One look at every live machine: its report in the bucket, else its state at Vast.ai. */
  async check() {
    for (const machine of this.machines.filter((candidate) => ['starting', 'running'].includes(candidate.state))) {
      const report = await this.reportOf(machine.slice.writer);
      if (report) {
        Object.assign(machine, { state: 'done', report });
        this.log(`${machine.slice.writer}: filled ${report.chunks} chunks in ${Math.round(report.seconds)} s (${report.mebibytesPerSecond.toFixed(1)} MiB/s; packing ${Math.round(report.packSeconds)} s)`);
        await this.destroy(machine);
        continue;
      }
      const record = await this.provider.instance(machine.instanceId).catch((error) => {
        this.log(`${machine.slice.writer}: could not read its state: ${error.message}`);
        return undefined;
      });
      if (record === null) {
        machine.state = 'failed';
        this.log(`${machine.slice.writer}: gone without a report (it ended itself early: see /root/fill.log on a rerun)`);
      } else if (record && VastClient.TERMINAL_STATES.includes(record.actual_status)) {
        machine.state = 'failed';
        this.log(`${machine.slice.writer}: Vast.ai says ${record.actual_status}; it will not run`);
        await this.destroy(machine);
      } else if (record?.actual_status === 'running' && machine.state === 'starting') {
        machine.state = 'running';
        this.log(`${machine.slice.writer}: running`);
      }
    }
  }

  /** A machine's fill report from the bucket, or null before it is written. */
  async reportOf(writer) {
    const body = await this.bucket.get(`${this.prefix}fill-reports/${writer}.json`).catch(() => null);
    return body ? JSON.parse(new TextDecoder().decode(body)) : null;
  }

  async destroy(machine) {
    if (machine.destroyed) return;
    try {
      await this.provider.destroy(machine.instanceId);
      machine.destroyed = true;
    } catch (error) {
      this.log(`${machine.slice.writer}: destroying instance ${machine.instanceId} failed: ${error.message}; destroy it at console.vast.ai`);
    }
  }

  async destroyAll() {
    for (const machine of this.machines) {
      if (['starting', 'running'].includes(machine.state)) machine.state = 'stopped';
      await this.destroy(machine);
    }
  }
}

export class FillLauncherCommand {
  /** The command line: options as in the file's header, keys from the environment. */
  static DEFAULTS = { store: null, address: null, partition: null, machines: '1', chunks: '4000', maxDollars: '2', maxHours: '2', maxDollarsPerHour: '0.3', minCores: '8', minMbps: '500', ref: 'main', repo: 'https://github.com/fuzzyTew/weave-tab-miner', runBuffer: '2', dryRun: false };

  static parse(argv) {
    const options = { ...FillLauncherCommand.DEFAULTS };
    for (let index = 0; index < argv.length; index++) {
      const name = argv[index].replace(/^--/, '').replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      if (!(name in options)) throw new Error(`unknown option ${argv[index]}`);
      if (typeof options[name] === 'boolean') options[name] = true;
      else options[name] = argv[++index];
    }
    for (const required of ['store', 'address', 'partition']) if (!options[required]) throw new Error(`--${required} is required`);
    return options;
  }

  /** Vast.ai's filter for machines that can fill quickly: enough cores and bandwidth, on demand, under the hourly price. */
  static offerFilter(options) {
    return {
      rentable: { eq: true }, rented: { eq: false }, type: 'on-demand',
      cpu_cores_effective: { gte: Number(options.minCores) }, inet_up: { gte: Number(options.minMbps) }, inet_down: { gte: Number(options.minMbps) },
      dph_total: { lte: Number(options.maxDollarsPerHour) }, disk_space: { gte: 16 },
      order: [['dph_total', 'asc']], limit: 50,
    };
  }

  static async main(argv, env = process.env) {
    try {
      const options = FillLauncherCommand.parse(argv);
      const [, bucketName, prefixPath = ''] = /^s3:\/\/([^/?]+)\/?([^?]*)/.exec(options.store) ?? [];
      if (!bucketName) throw new Error('--store must be s3://bucket/prefix');
      const prefix = prefixPath && !prefixPath.endsWith('/') ? `${prefixPath}/` : prefixPath;
      const bucketEnv = { AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY, WEAVE_S3_ENDPOINT: env.WEAVE_S3_ENDPOINT };
      for (const [name, value] of Object.entries(bucketEnv)) if (!value) throw new Error(`${name} must be set`);
      const bucket = new S3Client({ endpoint: env.WEAVE_S3_ENDPOINT, bucket: bucketName, region: env.WEAVE_S3_REGION ?? 'us-east-1', accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY });
      const plan = new FillPlan({ machines: Number(options.machines), chunksPerMachine: Number(options.chunks), partition: Number(options.partition) });
      const launcher = new FillLauncher({
        provider: new VastClient({ apiKey: env.VAST_API_KEY }), bucket, prefix, plan, offerFilter: FillLauncherCommand.offerFilter(options),
        maxDollars: Number(options.maxDollars), maxHours: Number(options.maxHours),
        scriptFor: (slice) => FillMachineScript.build({ repoUrl: options.repo, ref: options.ref, store: options.store, address: options.address, partition: plan.partition, slice, maxHours: Number(options.maxHours), env: bucketEnv, runBufferGib: options.runBuffer }),
      });
      console.log(`plan: ${plan.machines} machine(s) × ${plan.chunksPerMachine} chunks = ${(plan.totalBytes / 1e9).toFixed(2)} GB of partition ${plan.partition} into ${options.store}`);
      if (options.dryRun) {
        const { offers, dollarsPerHour, dollarsCap } = await launcher.chooseOffers();
        for (const offer of offers) console.log(`would rent offer ${offer.id}: $${offer.dph_total.toFixed(3)}/h, ${offer.cpu_cores_effective} cores, ${offer.inet_up}/${offer.inet_down} Mbps up/down, ${offer.geolocation ?? '?'}`);
        console.log(`at most $${dollarsCap.toFixed(2)} ($${dollarsPerHour.toFixed(3)}/h for ${options.maxHours} h); cap $${options.maxDollars}. Nothing rented (--dry-run).`);
        return;
      }
      process.once('SIGINT', () => {
        console.log('stopping: destroying every machine');
        launcher.destroyAll().finally(() => process.exit(130));
      });
      const reports = await launcher.run();
      console.log(JSON.stringify(reports, null, 2));
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

