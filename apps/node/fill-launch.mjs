// apps/node/fill-launch.mjs — the fill launcher's parts (FillPlan, FillMachineScript, FillLauncher,
// FillLauncherCommand); fill-launcher.mjs is the command that runs them.
import { S3Client } from '../../src/storage/s3-client.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { ArweaveGateway } from '../../src/network/gateway.js';
import { VastClient } from './vast-client.mjs';
import { TerminalPrompt } from './terminal-prompt.mjs';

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

  /**
   * Rents every machine (from `chosen`, chooseOffers' answer the person approved, else
   * chosen now), watches until each is done or stopped, destroys them all; resolves the reports.
   */
  async run(chosen = null) {
    const { offers, dollarsPerHour, dollarsCap } = chosen ?? await this.chooseOffers();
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
  static DEFAULTS = { store: null, address: null, partition: null, machines: '1', chunks: '4000', maxDollars: '2', maxHours: '2', maxDollarsPerHour: '0.3', minCores: '8', minMbps: '500', ref: 'main', repo: 'https://github.com/fuzzyTew/weave-tab-miner', runBuffer: '2', dryRun: false, yes: false };

  /** What the command asks for when it is not given: [option or environment name, question, default, secret]. */
  static QUESTIONS = [
    ['store', 'Bucket and folder to fill (s3://bucket/folder)', null, false],
    ['address', 'Address to pack for (43 characters)', null, false],
    ['VAST_API_KEY', 'Vast.ai API key', null, true],
    ['AWS_ACCESS_KEY_ID', 'B2 application key id (a key for this bucket only)', null, true],
    ['AWS_SECRET_ACCESS_KEY', 'B2 application key', null, true],
    ['WEAVE_S3_ENDPOINT', 'Bucket endpoint', 'https://s3.us-east-005.backblazeb2.com', false],
  ];

  /**
   * Fills in what `options` and `env` lack by asking at the terminal (keys typed unseen, so
   * they are never in a command line or a history file); without a terminal, says what is
   * missing. Resolves the environment to use (a copy of `env` with the answers).
   */
  static async complete(options, env, prompt) {
    const filled = { ...env };
    for (const [name, question, fallback, secret] of FillLauncherCommand.QUESTIONS) {
      const holder = name in options ? options : filled;
      if (holder[name]) continue;
      if (!prompt.interactive) throw new Error(`${name in options ? `--${name}` : name} is needed`);
      holder[name] = await prompt.ask(question, { fallback: fallback ?? '', secret });
      if (!holder[name]) throw new Error(`${question}: nothing given`);
    }
    return filled;
  }

  /**
   * The partition to fill when none is given: the one this bucket's earlier fills used (its
   * fill reports name it), so launches add to one partition rather than scattering; else a
   * random whole one, below the newest `recentPartitionsSkipped` (the newest is still
   * growing, and mining reads only below the partition upper bound, which trails the weave).
   */
  static async choosePartition({ bucket, prefix, currentBlock, random = Math.random, recentPartitionsSkipped = 2 }) {
    const { keys } = await bucket.list({ prefix: `${prefix}fill-reports/` }).catch(() => ({ keys: [] }));
    for (const key of keys) {
      const body = await bucket.get(key).catch(() => null);
      const partition = body ? JSON.parse(new TextDecoder().decode(body)).partition : undefined;
      if (Number.isSafeInteger(partition)) return { partition, why: 'the one this bucket\'s earlier fills used' };
    }
    const wholePartitions = Number(BigInt((await currentBlock()).weave_size) / ConsensusConstants.PARTITION_SIZE) - recentPartitionsSkipped;
    if (wholePartitions < 1) throw new Error('the weave is too small to pick a partition from');
    return { partition: Math.floor(random() * wholePartitions), why: `chosen at random among partitions 0 to ${wholePartitions - 1}` };
  }

  static parse(argv) {
    const options = { ...FillLauncherCommand.DEFAULTS };
    for (let index = 0; index < argv.length; index++) {
      const name = argv[index].replace(/^--/, '').replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      if (!(name in options)) throw new Error(`unknown option ${argv[index]}`);
      if (typeof options[name] === 'boolean') options[name] = true;
      else options[name] = argv[++index];
    }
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

  /**
   * Runs the command: asks for anything missing, shows the plan and the offers it would
   * rent with their worst-case cost, and rents only after a yes (or --yes); --dry-run stops
   * after showing them.
   */
  static async main(argv, processEnv = process.env, prompt = new TerminalPrompt()) {
    try {
      const options = FillLauncherCommand.parse(argv);
      const env = await FillLauncherCommand.complete(options, processEnv, prompt);
      const [, bucketName, prefixPath = ''] = /^s3:\/\/([^/?]+)\/?([^?]*)/.exec(options.store) ?? [];
      if (!bucketName) throw new Error('--store must be s3://bucket/prefix');
      const prefix = prefixPath && !prefixPath.endsWith('/') ? `${prefixPath}/` : prefixPath;
      const bucketEnv = { AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY, WEAVE_S3_ENDPOINT: env.WEAVE_S3_ENDPOINT };
      for (const [name, value] of Object.entries(bucketEnv)) if (!value) throw new Error(`${name} must be set`);
      const bucket = new S3Client({ endpoint: env.WEAVE_S3_ENDPOINT, bucket: bucketName, region: env.WEAVE_S3_REGION ?? 'us-east-1', accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY });
      if (options.partition === null) {
        const { partition, why } = await FillLauncherCommand.choosePartition({ bucket, prefix, currentBlock: () => new ArweaveGateway().currentBlock() });
        options.partition = String(partition);
        console.log(`partition ${partition}: ${why} (give --partition to choose)`);
      }
      const plan = new FillPlan({ machines: Number(options.machines), chunksPerMachine: Number(options.chunks), partition: Number(options.partition) });
      const launcher = new FillLauncher({
        provider: new VastClient({ apiKey: env.VAST_API_KEY }), bucket, prefix, plan, offerFilter: FillLauncherCommand.offerFilter(options),
        maxDollars: Number(options.maxDollars), maxHours: Number(options.maxHours),
        scriptFor: (slice) => FillMachineScript.build({ repoUrl: options.repo, ref: options.ref, store: options.store, address: options.address, partition: plan.partition, slice, maxHours: Number(options.maxHours), env: bucketEnv, runBufferGib: options.runBuffer }),
      });
      console.log(`plan: ${plan.machines} machine(s) × ${plan.chunksPerMachine} chunks = ${(plan.totalBytes / 1e9).toFixed(2)} GB of partition ${plan.partition} into ${options.store}`);
      const chosen = await launcher.chooseOffers();
      const { offers, dollarsPerHour, dollarsCap } = chosen;
      for (const offer of offers) console.log(`would rent offer ${offer.id}: $${offer.dph_total.toFixed(3)}/h, ${offer.cpu_cores_effective} cores, ${offer.inet_up}/${offer.inet_down} Mbps up/down, ${offer.geolocation ?? '?'}`);
      console.log(`at most $${dollarsCap.toFixed(2)} ($${dollarsPerHour.toFixed(3)}/h for ${options.maxHours} h); cap $${options.maxDollars}.`);
      if (options.dryRun) {
        console.log('Nothing rented (--dry-run).');
        return;
      }
      if (!options.yes && !(prompt.interactive && await prompt.confirm('Rent these now?'))) {
        console.log('Nothing rented.');
        return;
      }
      process.once('SIGINT', () => {
        console.log('stopping: destroying every machine');
        launcher.destroyAll().finally(() => process.exit(130));
      });
      const reports = await launcher.run(chosen);
      console.log(JSON.stringify(reports, null, 2));
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

