// apps/node/fill-launch.mjs — the fill launcher's parts (FillPlan, FillMachineScript, VastHosts,
// AkashHosts, FillLauncher, FillLauncherCommand); fill-launcher.mjs is the command that runs them.
import { S3Client } from '../../src/storage/s3-client.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { ArweaveGateway } from '../../src/network/gateway.js';
import { ArweaveSources } from '../../src/network/arweave-sources.js';
import { PartitionSurvey } from '../../src/network/partition-survey.js';
import { KnownPeers } from '../../src/network/known-peers.js';
import { PeerDirectory } from '../../src/network/peers.js';
import { SourceHoldings } from '../../src/network/source-holdings.js';
import { VastClient } from './vast-client.mjs';
import { FillThroughputModel } from './fill-throughput.mjs';
import { FillCostPlan } from './fill-cost-plan.mjs';
import { MinePlan } from './mine-plan.mjs';
import { RunWatch } from './run-watch.mjs';
import { FillMeasurements } from './fill-measurements.mjs';
import { SystemCertificates } from './system-certificates.mjs';
import { TerminalPrompt } from './terminal-prompt.mjs';
import { CommandLine } from './command-line.mjs';
import { ProgressLine } from './progress-line.mjs';
import { AccountBackup } from '../../src/group/account-backup.js';
import { ArweaveWallet } from '../../src/wallet/wallet.js';
import { UploadBudget } from '../../src/wallet/bundle.js';
import { MemoryStorage } from '../../src/core/memory-storage.js';
import { Bytes } from '../../src/core/bytes.js';
import { FillJob } from '../../src/storage/fill-job.js';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { NetworkLog } from './network-log.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export class FillPlan {
  /**
   * `machines` machines filling one partition, each `chunksPerMachine` chunks. Machines
   * claim their slice through the bucket (SliceClaims: slice n starts at n / machines of the
   * partition's buckets), so every machine runs the same script.
   */
  constructor({ machines, chunksPerMachine, partition }) {
    Object.assign(this, { machines, chunksPerMachine, partition });
  }

  get totalBytes() {
    return this.machines * this.chunksPerMachine * ConsensusConstants.DATA_CHUNK_SIZE;
  }
}

export class FillMachineScript {
  /**
   * The script every machine runs: fetch this repository at `ref`, run the Node miner's
   * --fill-only under a time limit, claiming a slice of `plan` in `job` (FillJob) through
   * the bucket, then
   * `afterwards` (the hosts' own last step: Vast.ai's machines destroy themselves; Akash's
   * idle, since Akash restarts a container that exits). Output stays in /root/fill.log.
   */
  // Builds the native packer, installing its tools if missing; a failure is said and the fill goes on.
  /**
   * The native packer: downloaded from the release native-binary.yml made for this checkout's
   * native/weave-entropy tree (named after its git tree id) and checked against the release's
   * SHA-256 (against a damaged download; whoever can publish a release can change the code
   * too), else built here, about a minute of a short fill's machine time.
   */
  static nativeStep(repoUrl) {
    const releases = `${repoUrl.replace(/\.git$/, '')}/releases/download`;
    return 'echo "$(date -u +%T) getting the native packer"; B=native/weave-entropy/build; mkdir -p $B; '
      + `T=$(git rev-parse HEAD:native/weave-entropy); U=${releases}/weave-entropy-$T; `
      + 'if curl -fsSL "$U/weave-entropy" -o $B/weave-entropy && curl -fsSL "$U/weave-entropy.sha256" -o $B/weave-entropy.sha256 && (cd $B && sha256sum -c weave-entropy.sha256); then chmod +x $B/weave-entropy; echo "$(date -u +%T) downloaded the native packer for tree $T"; else '
      + 'echo "$(date -u +%T) no prebuilt native packer for tree $T; building it"; rm -f $B/weave-entropy; '
      + '(command -v cmake && command -v g++ && test -e /usr/include/openssl/sha.h) >/dev/null || (apt-get update && apt-get install -y cmake g++ libssl-dev); '
      + 'cmake -S native/weave-entropy -B $B -DCMAKE_BUILD_TYPE=Release && cmake --build $B -j "$(nproc)"; '
      + 'echo "$(date -u +%T) native packer build ended with status $?"; fi';
  }

  /**
   * With `uploadBench` (write concurrencies, e.g. "8,32,96"), the machine first measures its
   * uploads to the bucket (bucket-bench.mjs, writes only, objects of 8 MiB deleted after, every
   * version), so a fill's upload rate can be told apart from the machine's link and from how
   * many uploads ran at once (`saveConcurrency`, the miner's --save-concurrency).
   */
  static build({ repoUrl, ref, store, address, plan, job, maxHours, env, runBufferGib, afterwards, fetchConcurrency = 'auto', downloadCap = null, saveConcurrency = 'auto', uploadBench = null, packThreads = 'auto', packingsPerFootprint = 'auto', footprintsAtOnce = 'auto' }) {
    const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
    const exports = Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n');
    // Nothing is quietened: what each step prints goes to the instance's log (the provider's
    // console shows it), and the fill's own output to /root/fill.log as well.
    return [
      exports,
      'echo "$(date -u +%T) fill machine starting"',
      `git init /w && cd /w && git fetch --depth 1 ${quote(repoUrl)} ${quote(ref)} && git checkout FETCH_HEAD && git log -1 --format='code at %H' && export WEAVE_CODE_REVISION=$(git rev-parse HEAD)`,
      // The native packer (one shared RandomX dataset with JIT for every core); if it cannot be built, the miner packs in WebAssembly and says so.
      FillMachineScript.nativeStep(repoUrl),
      ...(uploadBench ? [FillMachineScript.uploadBench(store, uploadBench, job.uploadBenchFolder)] : []),
      `timeout ${Math.round(maxHours * 3600)} node apps/node/miner.mjs --address ${quote(address)} --partition ${plan.partition} --chunks ${plan.chunksPerMachine} --fill-only --fill-slices ${plan.machines} --fill-job ${job.jobId} --log-times --fetch-concurrency ${quote(fetchConcurrency)} --save-concurrency ${quote(saveConcurrency)} --pack-threads ${quote(packThreads)} --packings-per-footprint ${quote(packingsPerFootprint)} --footprints-at-once ${quote(footprintsAtOnce)}${downloadCap ? ` --download-cap ${downloadCap}` : ''} --run-buffer ${runBufferGib} --store ${quote(store)} 2>&1 | tee /root/fill.log`,
      // The status stays in FILL_STATUS for the hosts' last step (a failed Vast.ai machine waits for its log to be read).
      'FILL_STATUS=${PIPESTATUS[0]}; echo "$(date -u +%T) fill ended with status $FILL_STATUS"',
      afterwards,
    ].join('\n');
  }

  /**
   * The upload measurement's step: as many 8 MiB objects as the most at once, written at
   * each of `concurrencies`, its numbers saved under `resultsFolder` (one file a machine) for
   * the launcher to print; a failure is said and the fill goes on.
   */
  static uploadBench(store, concurrencies, resultsFolder) {
    if (!/^\d+(,\d+)*$/.test(concurrencies)) throw new Error(`--upload-bench is write concurrencies such as 8,32,96, not ${concurrencies}`);
    const most = Math.max(...concurrencies.split(',').map(Number));
    return `echo "$(date -u +%T) measuring uploads to the bucket"; node apps/node/bucket-bench.mjs '${store.replaceAll("'", "'\\''")}' --objects ${most} --run 32 --writes ${concurrencies} --concurrency none --results "${resultsFolder}$(hostname).json" || echo "$(date -u +%T) the upload measurement failed (status $?); filling anyway"`;
  }
}

export class VastHosts {
  /**
   * Machines rented from Vast.ai (`client`, a VastClient): of the offers matching
   * `offerFilter`, the cheapest per chunk by `model` (a FillThroughputModel; by price an
   * hour without one), one per machine, each running the script as its start command and
   * destroying itself after. check() destroys a machine Vast.ai says will never run;
   * stopAll() destroys whatever is left.
   */
  constructor({ client, offerFilter, model = null, image = 'node:22', diskGb = 16, log = console.log, exploreOnly = false, sharedCores = 'any' }) {
    Object.assign(this, { client, offerFilter, model, image, diskGb, log, exploreOnly, sharedCores });
    this.machines = []; // { offer, instanceId, gone }
    this.chosen = null;
    this.usedHostIds = new Set(); // hosts rented by this and every child (child), so a replacement goes to a new host
  }

  /**
   * Another VastHosts renting `chosen` (some of this one's chosen offers), sharing this
   * one's client, settings, spare offers and the hosts already used: a mining run fills
   * several partitions, one FillLauncher each, from one ranking of the offers (MineFill).
   */
  child(chosen) {
    const child = new VastHosts({ client: this.client, offerFilter: this.offerFilter, model: this.model, image: this.image, diskGb: this.diskGb, log: this.log, exploreOnly: this.exploreOnly, sharedCores: this.sharedCores });
    Object.assign(child, { chosen, spares: this.spares, spareLimitDollarsPerHour: this.spareLimitDollarsPerHour, usedHostIds: this.usedHostIds });
    return child;
  }

  name = 'Vast.ai';
  // Says if Vast.ai gave the container no key or id to end itself with (then the launcher's own watch ends it).
  // Ends itself with its own instance key; after a failure it first labels itself weave-fill-failed-<status> and waits
  // FAILED_WAIT_SECONDS, so the launcher sees the label and reads its log (instanceLogs) before it is gone.
  static FAILED_WAIT_SECONDS = 180;
  afterwards = [
    'if [ -z "$CONTAINER_API_KEY" ] || [ -z "$CONTAINER_ID" ]; then echo "no CONTAINER_API_KEY or CONTAINER_ID here: cannot end itself"; else',
    // vast METHOD PATH [JSON]: the instance's own API call, at console.vast.ai or else cloud.vast.ai.
    'vast() { curl -sS -X "$1" -H "Authorization: Bearer $CONTAINER_API_KEY" -H "Content-Type: application/json" ${3:+-d "$3"} "https://console.vast.ai/api/v0/instances/$2" || curl -sS -X "$1" -H "Authorization: Bearer $CONTAINER_API_KEY" -H "Content-Type: application/json" ${3:+-d "$3"} "https://cloud.vast.ai/api/v0/instances/$2"; echo; }',
    'if [ "${FILL_STATUS:-1}" != 0 ]; then vast PUT "$CONTAINER_ID/" "{\\"label\\":\\"weave-fill-failed-${FILL_STATUS:-1}\\"}"; '
      + `echo "$(date -u +%T) waiting ${VastHosts.FAILED_WAIT_SECONDS} s so the launcher can read this log"; sleep ${VastHosts.FAILED_WAIT_SECONDS}; fi`,
    'vast DELETE "$CONTAINER_ID/"; echo " (asked Vast.ai to end this instance)"; fi',
  ].join('\n');

  /**
   * What renting `plan` would take, for the person to approve: { lines, dollarsPerHour,
   * dollarsCap } over `maxHours`. With `maxDollars`, offers whose share of it would not cover
   * `maxHours` are left out before ranking: exploration ranks an unmeasured dearer host
   * first, and one at $0.054/h stopped a $0.05 test fill outright (Dec 20). With
   * `exploreOnly` (--explore), hosts already measured are left out too.
   */
  async offer(plan, maxHours, { maxDollars = null } = {}) {
    const all = await this.client.searchOffers(this.offerFilter);
    const affordable = maxDollars === null ? all : all.filter((offer) => offer.dph_total * maxHours <= maxDollars / plan.machines);
    // --explore: only hosts no fill has measured, to learn more of the market (the ranking alone kept renting one known cheap machine).
    const unmeasured = this.exploreOnly && this.model ? affordable.filter((offer) => !this.model.measured.has(`host:${offer.host_id}`)) : affordable;
    // --shared-cores: "only" machines sold as a fractional share of a bigger one (10.67 cores: a CPU quota), "none" the
    // rest. A share of whole cores is pinned cores instead, seen as cores (Dec 29: "10 of 20" and "8 of 16" machines saw
    // 9 and 7 cores and had no quota).
    const shared = (offer) => offer.cpu_cores > 0 && !Number.isInteger(offer.cpu_cores_effective);
    const found = this.sharedCores === 'only' ? unmeasured.filter(shared) : this.sharedCores === 'none' ? unmeasured.filter((offer) => !shared(offer)) : unmeasured;
    const offers = this.model ? this.model.ranked(found, plan.chunksPerMachine) : found.sort((left, right) => left.dph_total - right.dph_total);
    this.chosen = offers.slice(0, plan.machines);
    this.spares = offers.slice(plan.machines); // the next best, for replacements (replace)
    this.spareLimitDollarsPerHour = maxDollars === null ? Infinity : maxDollars / plan.machines / maxHours;
    if (this.chosen.length < plan.machines) throw new Error(`only ${this.chosen.length} offers match${affordable.length < all.length ? ` within $${maxDollars} for ${maxHours} h (${all.length - affordable.length} dearer left out)` : ''}${unmeasured.length < affordable.length ? ` on hosts not yet measured (${affordable.length - unmeasured.length} measured left out)` : ''}${found.length < unmeasured.length ? ` with shared cores ${this.sharedCores}` : ''}, for ${plan.machines} machines: loosen the filters`);
    const dollarsPerHour = this.chosen.reduce((total, offer) => total + offer.dph_total, 0);
    const lines = this.chosen.map((offer) => `offer ${offer.id}: $${offer.dph_total.toFixed(3)}/h, ${offer.cpu_cores_effective ?? '?'} cores, ${offer.cpu_ram ? `${(offer.cpu_ram / 1000).toFixed(0)} GB, ` : ''}${offer.inet_up ?? '?'}/${offer.inet_down ?? '?'} Mbps up/down, ${offer.geolocation ?? '?'}${this.model ? `; ${this.model.describe(offer, plan.chunksPerMachine)}` : ''}`);
    return { lines, dollarsPerHour, dollarsCap: dollarsPerHour * maxHours };
  }

  async start(plan, script) {
    for (const [index, offer] of this.chosen.entries()) {
      const instanceId = await this.client.createInstance(offer.id, { image: this.image, diskGb: this.diskGb, onstart: script, label: `weave-fill-${index}` });
      this.machines.push({ offer, instanceId, gone: false });
      this.usedHostIds.add(offer.host_id);
      this.log(`rented offer ${offer.id} as instance ${instanceId}`);
    }
  }

  async check() {
    for (const machine of this.machines.filter((candidate) => !candidate.gone)) {
      const record = await this.client.instance(machine.instanceId).catch((error) => {
        this.log(`instance ${machine.instanceId}: could not read its state: ${error.message}`);
        return undefined;
      });
      if (record === null) {
        machine.gone = true; // it destroyed itself, its fill done or failed
        this.log(`instance ${machine.instanceId} has ended`);
      } else if (record?.actual_status && record.actual_status !== machine.lastStatus) {
        // Each change is said once (loading, running…), so a slow start shows where it is.
        machine.lastStatus = record.actual_status;
        if (!VastClient.TERMINAL_STATES.includes(record.actual_status)) this.log(`instance ${machine.instanceId}: ${record.actual_status}`);
      }
      // A machine whose fill failed labels itself and waits: its log is read now, then it is destroyed.
      if (record?.label?.startsWith('weave-fill-failed') && !machine.logShown) {
        machine.logShown = true;
        this.log(`instance ${machine.instanceId}: its fill failed (${record.label}); its log:`);
        const text = await this.client.instanceLogs(machine.instanceId).catch((error) => `(could not read it: ${error.message})`);
        for (const line of (text ?? '(Vast.ai gave no log)').trim().split('\n')) this.log(`  [instance ${machine.instanceId}] ${line}`);
        await this.destroy(machine);
        continue;
      }
      if (record && VastClient.TERMINAL_STATES.includes(record.actual_status)) {
        this.log(`instance ${machine.instanceId}: Vast.ai says ${record.actual_status}; it will not run, so it is destroyed`);
        await this.destroy(machine);
      }
    }
  }

  /** Prints the last `lines` lines of each live machine's log (Vast.ai's console log), for a launcher about to stop a machine that went silent. */
  async printLogs({ lines = 60 } = {}) {
    for (const machine of this.machines.filter((each) => !each.gone)) {
      const text = await this.client.instanceLogs(machine.instanceId).catch((error) => `(could not read it: ${error.message})`);
      this.log(`instance ${machine.instanceId}: the end of its log:`);
      for (const line of (text ?? '(Vast.ai gave no log)').trim().split('\n').slice(-lines)) this.log(`  [instance ${machine.instanceId}] ${line}`);
    }
  }

  /**
   * Replaces the machine `instanceId` (named by a stop check): destroys it and rents the
   * best spare offer on another host within the per-machine share of the money cap, running
   * `script`. Answers the new machine, or null when no spare is left.
   */
  async replace(instanceId, script) {
    for (const machine of this.machines) this.usedHostIds.add(machine.offer.host_id);
    const index = (this.spares ?? []).findIndex((offer) => !this.usedHostIds.has(offer.host_id) && offer.dph_total <= this.spareLimitDollarsPerHour);
    if (index < 0) return null; // no spare: the machine is kept, slow as it is, rather than losing its slice
    const [offer] = this.spares.splice(index, 1);
    this.usedHostIds.add(offer.host_id);
    const old = this.machines.find((machine) => String(machine.instanceId) === String(instanceId) && !machine.gone);
    if (old) await this.destroy(old);
    const newInstanceId = await this.client.createInstance(offer.id, { image: this.image, diskGb: this.diskGb, onstart: script, label: `weave-fill-r${this.machines.length}` });
    const machine = { offer, instanceId: newInstanceId, gone: false };
    this.machines.push(machine);
    this.log(`rented offer ${offer.id} as instance ${newInstanceId}, replacing ${instanceId}`);
    return machine;
  }

  /** Dollars an hour of the machines still up. */
  get liveDollarsPerHour() {
    return this.machines.filter((machine) => !machine.gone).reduce((sum, machine) => sum + machine.offer.dph_total, 0);
  }

  async destroy(machine) {
    try {
      await this.client.destroy(machine.instanceId);
      machine.gone = true;
    } catch (error) {
      this.log(`destroying instance ${machine.instanceId} failed: ${error.message}; destroy it at https://cloud.vast.ai/instances/`);
    }
  }

  async stopAll() {
    for (const machine of this.machines.filter((candidate) => !candidate.gone)) await this.destroy(machine);
  }

  /** How many machines are still up (false once every one has ended or been destroyed). */
  get liveCount() {
    return this.machines.filter((machine) => !machine.gone).length;
  }
}

export class AkashHosts {
  /**
   * Machines from Akash Network's marketplace: a deployment file (SDL) asking for one copy
   * of the fill container per machine, each with `cpu` cores, `memoryGi` and `storageGi`,
   * bidding at most `maxUaktPerBlock` (micro-AKT a block, about six seconds) each. Renting
   * goes through a wallet, so the person deploys the file in Akash Console; the escrow
   * deposit made there is the most the deployment can spend, and closing it there ends it.
   * The file holds the bucket key: it is written to `path` and should be deleted after.
   */
  constructor({ path, cpu = 8, memoryGi = 8, storageGi = 20, maxUaktPerBlock = 1000, log = console.log, writeFile }) {
    Object.assign(this, { path, cpu, memoryGi, storageGi, maxUaktPerBlock, log, writeFile });
  }

  name = 'Akash';
  // Akash restarts a container that exits, which would claim slices again: an idle one stays put until the deployment is closed.
  afterwards = 'sleep infinity';

  static BLOCKS_PER_HOUR = 600;

  /** The deployment file for `plan`, running `script`: YAML, with the script as one JSON-quoted string. */
  sdl(plan, script) {
    return [
      'version: "2.0"',
      'services:',
      '  fill:',
      '    image: node:22',
      '    command: ["bash", "-c"]',
      `    args: [${JSON.stringify(script)}]`,
      'profiles:',
      '  compute:',
      '    fill:',
      '      resources:',
      `        cpu: { units: ${this.cpu} }`,
      `        memory: { size: ${this.memoryGi}Gi }`,
      `        storage: { size: ${this.storageGi}Gi }`,
      '  placement:',
      '    anywhere:',
      '      pricing:',
      `        fill: { denom: uakt, amount: ${this.maxUaktPerBlock} }`,
      'deployment:',
      '  fill:',
      '    anywhere:',
      '      profile: fill',
      `      count: ${plan.machines}`,
      '',
    ].join('\n');
  }

  async offer(plan, maxHours) {
    const aktPerHour = (plan.machines * this.maxUaktPerBlock * AkashHosts.BLOCKS_PER_HOUR) / 1e6;
    return {
      lines: [`${plan.machines} × (${this.cpu} cores, ${this.memoryGi} GiB), bidding at most ${this.maxUaktPerBlock} uakt a block each: at most ${aktPerHour.toFixed(2)} AKT/h, ${(aktPerHour * maxHours).toFixed(2)} AKT over ${maxHours} h`, 'the escrow deposit you make in Akash Console is the most it can spend'],
      dollarsPerHour: null, dollarsCap: null,
    };
  }

  async start(plan, script) {
    await this.writeFile(this.path, this.sdl(plan, script));
    this.log(`wrote ${this.path}. In Akash Console (console.akash.network): Deploy → upload or paste that file → accept a bid. Then delete the file: it holds the bucket key.`);
  }

  async check() {}

  /** Unknown: Akash's machines are watched in Akash Console, not from here. */
  get liveCount() {
    return null;
  }

  async stopAll() {
    this.log('close the deployment in Akash Console now: its machines idle once their slices are done, and still bill until closed');
  }
}

export class BillingClock {
  /**
   * Stamps each line of a billed run with the local time, how long it has run, and about
   * what it has cost at `dollarsPerHour` (null when the hosts bill in another currency):
   * "16:15:02 (up 12m 03s, about $0.04) …". `now` is the clock. When machines are replaced
   * the rate changes (changeRate), and the spend counts each rate for its own time.
   */
  constructor({ dollarsPerHour = null, now = () => Date.now() } = {}) {
    Object.assign(this, { dollarsPerHour, now });
    this.startedAt = now();
    this.rateSince = this.startedAt;
    this.spentBefore = 0; // dollars at earlier rates
  }

  /** Dollars spent so far, or null when the hosts bill in another currency. */
  get dollarsSpent() {
    return this.dollarsPerHour === null ? null : this.spentBefore + this.dollarsPerHour * (this.now() - this.rateSince) / 3_600_000;
  }

  /** From now on, billed at `dollarsPerHour`. */
  changeRate(dollarsPerHour) {
    this.spentBefore = this.dollarsSpent ?? 0;
    this.rateSince = this.now();
    this.dollarsPerHour = dollarsPerHour;
  }

  /** Milliseconds since the run started. */
  get elapsedMs() {
    return this.now() - this.startedAt;
  }

  static duration(milliseconds) {
    const seconds = Math.floor(milliseconds / 1000);
    const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60)];
    return `${hours ? `${hours}h ` : ''}${hours || minutes ? `${minutes}m ` : ''}${String(seconds % 60).padStart(2, '0')}s`;
  }

  stamp(message) {
    const time = new Date(this.now()).toTimeString().slice(0, 8);
    const cost = this.dollarsPerHour === null ? '' : `, about $${this.dollarsSpent.toFixed(2)}`;
    return `${time} (up ${BillingClock.duration(this.elapsedMs)}${cost}) ${message}`;
  }
}

export class FillLauncher {
  /**
   * Fills `plan` with machines from `hosts` (VastHosts, AkashHosts: offer, start, check,
   * stopAll), each running `script`, and watches `bucket` (an S3Client) for the slices'
   * reports in `job` (FillJob: this launch's own, so an earlier launch's do not count), until every slice has one or
   * `maxHours` pass; then stops every machine. Refuses to start when the hosts' worst case
   * passes `maxDollars` (hosts that price in another currency cap spending themselves).
   * `pollMs` paces the watching; `now` and `sleep` are the clock (tests scale time down).
   * Every line is stamped by a BillingClock (time, time up, cost so far), and a line every
   * `statusEveryMs` says it is still waiting, since the machines bill by time. When no
   * machine has saved any progress `quietLimitMs` after the start, every machine is stopped:
   * one that fails before its first batch may not manage to end itself, and would bill idle.
   * When machines had written progress and then none for `stallLimitMs` (a machine writes
   * it every half minute), they are stopped too, each one's log printed first (hosts'
   * printLogs): a bucket refusing writes left one waiting out its hour blind (Dec 8).
   * Every `progressEveryMs` it reads each machine's progress and shows the lines of its log
   * not shown yet (each a small download from the bucket: a minute apart, 60 an hour a machine).
   * With `watch` (a RunWatch), each reading also feeds it every slice's progress and the
   * spend so far, and a stop verdict stops every machine (docs/MINING-RUN.md); a machine it
   * names for replacement is replaced (replaceSlice). Several launchers may share one watch
   * (MineFill), each naming its slices `watchName` + slice so each replaces only its own.
   */
  constructor({ hosts, bucket, job, plan, script, maxDollars, maxHours, watch = null, watchName = '', pollMs = 15_000, statusEveryMs = 5 * 60_000, progressEveryMs = 60_000, quietLimitMs = 20 * 60_000, stallLimitMs = 10 * 60_000, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log }) {
    Object.assign(this, { hosts, bucket, job, plan, script, maxDollars, maxHours, watch, watchName, pollMs, statusEveryMs, progressEveryMs, quietLimitMs, stallLimitMs, now, sleep });
    this.shownLogLines = new Map(); // slice -> log lines already shown
    this.print = log;
    this.meter = null; // a ProgressLine, set by the command when its output is a terminal
    this.clock = new BillingClock({ now });
    this.reports = new Map(); // slice -> report
  }

  /** A line, stamped with the time, time up and cost so far. */
  log(message) {
    this.print(this.clock.stamp(message));
  }

  /**
   * Saves which offer each rented machine is (FillJob.machinesKey: instance id -> the offer's
   * host, country, price, cores, memory and advertised link), so later launches can learn
   * each host's and country's real fill rate from this job's reports (FillThroughputModel).
   */
  async recordMachines() {
    const machines = (this.hosts.machines ?? []).filter((machine) => machine.instanceId !== undefined).map(({ instanceId, offer }) => ({ instanceId, offer: FillLauncher.offerFacts(offer) }));
    if (!machines.length) return;
    try {
      await this.bucket.put(this.job.machinesKey, new TextEncoder().encode(JSON.stringify({ machines })));
    } catch (error) {
      this.log(`which machine is which could not be saved (${error.message.split('\n')[0]}); later launches will not learn from these hosts`);
    }
  }

  /** The facts about an offer that fill rates are learned by. */
  static offerFacts(offer) {
    const { id, machine_id, host_id, geolocation, dph_total, cpu_cores_effective, cpu_ram, inet_down, inet_up } = offer ?? {};
    return { id, machine_id, host_id, geolocation, dph_total, cpu_cores_effective, cpu_ram, inet_down, inet_up };
  }

  /** Starts the machines (after `offered`, the hosts' offer the person approved), watches, stops them all; resolves the reports by slice. */
  async run(offered) {
    if (offered.dollarsCap !== null && offered.dollarsCap > this.maxDollars) throw new Error(`the worst case, $${offered.dollarsCap.toFixed(2)}, passes the cap of $${this.maxDollars}`);
    this.clock = new BillingClock({ dollarsPerHour: offered.dollarsPerHour, now: this.now });
    // The hosts' own lines (rented, destroyed, failed) are stamped the same way.
    this.hosts.log = (message) => this.log(message);
    let lastStatusAt = this.now();
    let lastProgressAt = this.now();
    // The meter creeps on between readings, once a second, while the loop sleeps.
    const redraw = this.meter?.interactive ? setInterval(() => this.meter.draw(), 1000) : null;
    // Drawn at once, at nothing done, so the bar is there before any machine reports.
    this.meter?.update({ done: 0, total: this.plan.machines * this.plan.chunksPerMachine, unit: 'chunks', label: 'waiting for the first progress' });
    try {
      await this.hosts.start(this.plan, this.script);
      await this.recordMachines();
      while (this.reports.size < this.plan.machines) {
        if (this.clock.elapsedMs > this.maxHours * 3_600_000) {
          this.log(`the ${this.maxHours} h limit is reached with ${this.reports.size} of ${this.plan.machines} slices filled`);
          break;
        }
        await this.sleep(this.pollMs);
        await this.collectReports();
        await this.hosts.check();
        // A machine writes its report and then ends itself, both possibly since the reports were read: read them once more.
        if (this.hosts.liveCount === 0) await this.collectReports();
        if (this.hosts.liveCount === 0 && this.reports.size < this.plan.machines) {
          // Every machine ended (each ends itself after its fill), yet slices lack reports: say why, and stop waiting.
          this.log(`every machine has ended with ${this.reports.size} of ${this.plan.machines} slices reported; ${await this.progressSummary()}`);
          break;
        }
        if (this.clock.elapsedMs > this.quietLimitMs && !(await this.anyProgress())) {
          this.log(`no machine has saved any progress in ${BillingClock.duration(this.quietLimitMs)}: stopping them all (the machine's own log, in the Vast.ai console, says what it did)`);
          break;
        }
        if (this.now() - lastProgressAt >= this.progressEveryMs) {
          lastProgressAt = this.now();
          await this.showNewLogLines();
          const verdict = await this.judge();
          if (verdict?.stop) {
            this.log(`stop check: ${verdict.stop}; stopping them all`);
            await this.hosts.printLogs?.();
            break;
          }
          const silentMs = await this.progressSilentMs();
          if (silentMs > this.stallLimitMs) {
            this.log(`no machine has written progress in ${BillingClock.duration(silentMs)}: stopping them all`);
            await this.hosts.printLogs?.();
            break;
          }
        }
        if (this.now() - lastStatusAt >= this.statusEveryMs) {
          lastStatusAt = this.now();
          this.log(`still filling: ${this.reports.size} of ${this.plan.machines} slices reported; ${await this.progressSummary()}; stops by itself at ${this.maxHours} h`);
        }
      }
    } finally {
      if (redraw) clearInterval(redraw);
      await this.hosts.stopAll();
      this.log('every machine stopped');
      this.meter?.finish();
    }
    return [...this.reports].map(([slice, report]) => ({ slice, ...report }));
  }

  /**
   * What the machines' progress files (the job's, saved after each
   * batch) say: chunks so far of those planned, and chunks no source had, with the latest
   * reason; or that none has saved a batch yet (still starting, or failing before its first).
   */
  async progressSummary() {
    const progress = [...(await this.readProgress()).values()];
    const failures = progress.filter((entry) => entry.failed);
    if (failures.length) return `${failures.length} machine(s) stopped with an error: ${failures[0].failed}${failures[0].logKey ? ` (whole log: ${failures[0].logKey} in the bucket)` : ''}`;
    if (!progress.length) return 'no machine has saved a batch yet';
    const chunks = progress.reduce((total, entry) => total + entry.chunks, 0);
    const skipped = progress.reduce((total, entry) => total + (entry.skipped ?? 0), 0);
    const reason = progress.map((entry) => entry.lastSkipReason).find(Boolean);
    const rate = progress.reduce((total, entry) => total + (entry.bytesPerSecond ?? 0), 0);
    const atOnce = progress.map((entry) => entry.fetchConcurrency).filter(Boolean).join('/');
    return `${chunks.toLocaleString()} of ${(this.plan.machines * this.plan.chunksPerMachine).toLocaleString()} chunks so far${rate ? `, fetching ${(rate / 2 ** 20).toFixed(1)} MiB/s` : ''}${atOnce ? ` (${atOnce} at once)` : ''}${skipped ? `, ${skipped} not found (last: ${reason})` : ''}`;
  }

  /** Each machine's progress file, read once: Map slice -> progress (those written so far). */
  async readProgress() {
    const progress = new Map();
    for (let slice = 0; slice < this.plan.machines; slice++) {
      const body = await this.bucket.get(this.job.progressKey(slice)).catch(() => null);
      if (body) progress.set(slice, JSON.parse(new TextDecoder().decode(body)));
    }
    if (progress.size) this.sawProgress = true;
    return progress;
  }

  /**
   * Prints the lines of each machine's log (its progress file's tail) that were not shown
   * before, and gives the `meter` (a ProgressLine, if any) the chunks done and the rate.
   */
  async showNewLogLines() {
    const progress = await this.readProgress();
    if (this.meter && progress.size) {
      const entries = [...progress.values()];
      // Counted as they arrive (fetched), not as they are packed, which goes a batch at a
      // time: the bar then moves on at the rate it creeps at, and never steps back.
      const done = entries.reduce((total, entry) => total + Math.max(entry.chunks, entry.fetched ?? 0), 0);
      const held = entries.reduce((total, entry) => total + entry.chunks, 0);
      const bytesPerSecond = entries.reduce((total, entry) => total + (entry.bytesPerSecond ?? 0), 0);
      const atOnce = entries.map((entry) => entry.fetchConcurrency).filter(Boolean).join('/');
      const missing = entries.reduce((total, entry) => total + (entry.skipped ?? 0), 0);

      const total = this.plan.machines * this.plan.chunksPerMachine;
      // Everything fetched and only packing left: the download rate says nothing of the time left, so none is guessed.
      const packingTail = done >= total && held < total;
      // Machines past packing, uploading the chunks they held back for whole runs.
      const saving = entries.filter((entry) => entry.saving);
      const savingMebibytes = saving.reduce((sum, entry) => sum + entry.saving.bytes, 0) / 2 ** 20;
      this.meter.update({
        done, total, perSecond: packingTail ? 0 : bytesPerSecond / ConsensusConstants.DATA_CHUNK_SIZE, unit: 'chunks',
        label: saving.length ? `all packed, uploading the last ${savingMebibytes.toFixed(0)} MiB to the bucket` : packingTail ? `all fetched, packing the last ${total - held}` : `${held} packed, ${(bytesPerSecond / 2 ** 20).toFixed(1)} MiB/s${atOnce ? `, ${atOnce} at once` : ''}${missing ? `, ${missing} not found` : ''}`,
      });
    }
    for (const [slice, entry] of progress) {
      // Its first lines (how it started: revision, threads, sources) and its newest, each shown once.
      const tail = [...new Set([...(entry.firstLines ?? []), ...(entry.logTail ?? [])])];
      const shown = this.shownLogLines.get(slice) ?? new Set();
      for (const line of tail.filter((candidate) => !shown.has(candidate))) this.print(`  [slice ${slice}] ${line}`);
      this.shownLogLines.set(slice, new Set(tail));
    }
  }

  /**
   * Feeds `watch` every slice's progress (not yet reported) and the spend, and answers its
   * verdict (null without a watch). Each slice's first reading with ask and bucket counts is
   * shown once, so the counts the checks rest on can be seen.
   */
  async judge() {
    if (!this.watch) return null;
    for (const [slice, entry] of await this.readProgress()) {
      if (this.reports.has(slice) || this.replacedInstances?.has(String(entry.instance))) continue; // a replaced machine's last progress is not the new one's
      this.watch.observeMachine(`${this.watchName}${slice}`, entry);
      if (entry.asks && !this.shownCounts?.has(slice)) {
        (this.shownCounts ??= new Set()).add(slice);
        this.log(`slice ${slice} counts: asks ${entry.asks.served} served, ${entry.asks.failed} failed; bucket ${entry.bucket?.requests} requests, ${entry.bucket?.slowDowns} slowed down, ${entry.bucket?.droppedPacks} packs dropped`);
      }
    }
    if (this.clock.dollarsPerHour !== null) this.watch.observeSpend(this.clock.dollarsSpent, this.watchName);
    const verdict = this.watch.verdict();
    for (const { id, reason } of this.watch.takeReplacements(this.watchName)) await this.replaceSlice(Number(id.slice(this.watchName.length)), reason);
    return verdict;
  }

  /**
   * Replaces slice `slice`'s machine (a stop check named it for `reason`): the hosts destroy
   * it and rent the next best offer (hosts.replace), its claim is removed so the new machine
   * claims that slice, and its saved chunks are skipped there (the filler leaves out what the
   * bucket holds). Hosts that cannot replace (Akash) only say so.
   */
  async replaceSlice(slice, reason) {
    const progress = (await this.readProgress()).get(slice);
    if (!this.hosts.replace || !progress?.instance) {
      this.log(`stop check: slice ${slice} should be replaced (${reason}); these hosts cannot replace a machine, so it fills on`);
      return;
    }
    const machine = await this.hosts.replace(progress.instance, this.script);
    if (!machine) {
      this.log(`stop check: slice ${slice} should be replaced (${reason}), but no spare offer is left within the cap; it fills on`);
      return;
    }
    this.log(`stop check: replaced slice ${slice}'s machine ${progress.instance} (${reason})`);
    // The new machine boots for a minute or more, so removing the claim now frees the slice before it looks.
    await this.bucket.delete(this.job.claimKey(slice)).catch((error) => this.log(`its claim could not be removed (${error.message}); the new machine takes the next free slice`));
    (this.replacedInstances ??= new Set()).add(String(progress.instance));
    this.watch.forget(`${this.watchName}${slice}`);
    this.clock.changeRate(this.hosts.liveDollarsPerHour);
  }

  /** Whether any slice has a report or a progress file yet (remembered once seen, so it is read until then only). */
  /** How long since any slice still filling last wrote its progress (0 before any has, or when all have reported). */
  async progressSilentMs() {
    const progress = [...(await this.readProgress())].filter(([slice]) => !this.reports.has(slice)).map(([, entry]) => entry);
    const newest = Math.max(0, ...progress.map((entry) => entry.at ?? 0));
    return newest ? this.now() - newest : 0;
  }

  async anyProgress() {
    if (this.sawProgress || this.reports.size) return true;
    await this.readProgress();
    return Boolean(this.sawProgress);
  }

  async collectReports() {
    for (let slice = 0; slice < this.plan.machines; slice++) {
      if (this.reports.has(slice)) continue;
      const body = await this.bucket.get(this.job.reportKey(slice)).catch(() => null);
      if (!body) continue;
      const report = JSON.parse(new TextDecoder().decode(body));
      this.reports.set(slice, report);
      this.log(`slice ${slice}: filled ${report.chunks} chunks in ${Math.round(report.seconds)} s (${report.mebibytesPerSecond.toFixed(1)} MiB/s; packing ${Math.round(report.packSeconds)} s${report.code ? `; code ${report.code.slice(0, 10)}` : ''}${report.packThreads ? ` on ${report.packThreads} thread(s) of ${report.machine}` : ''}${report.fetchConcurrency ? `; fetches at once: ${report.fetchConcurrency}` : ''})${report.sources ? `\n  sources: ${report.sources}` : ''}${report.logKey ? `\n  its whole log: ${report.logKey} in the bucket` : ''}`);
    }
  }
}

export class LauncherAccount {
  /**
   * The page's account (AccountBackup), opened from its passphrase (every backup found,
   * joined: AccountBackup.joined), as the launcher's memory: its buckets give the bucket, endpoint and keys, and its `fillLauncher` field
   * ({ hosts, address, vastApiKey }) what the launcher was told before. The page passes the
   * field on unchanged when it backs the account up again. `backup` and `sources`
   * (ArweaveSources) find and send it; `sharedWallet()` resolves the key that signs a new copy (any key may: the
   * copy is sealed).
   */
  constructor({ backup = new AccountBackup(), sources, sharedWallet }) {
    Object.assign(this, { backup, sources, sharedWallet });
    this.derived = null;
    this.account = null;
  }

  /**
   * Asks for the passphrase (Enter skips; shown as typed with `show`, for typing it
   * carefully where no one is looking) and opens the newest backup; resolves whether one opened.
   */
  async open(prompt, { show = false, passphrase = null } = {}) {
    // Given (a launcher-only account's, from WEAVE_LAUNCHER_PASSPHRASE, where no one types), else asked.
    passphrase ??= await prompt.ask(`Account passphrase, as in the page (Enter to skip${show ? '' : '; --show-passphrase shows it as you type'})`, { secret: !show });
    if (!passphrase) return false;
    console.log('opening the account (a few seconds)…');
    this.derived = await this.backup.derive(passphrase);
    console.log(`passphrase check: ${AccountBackup.checkOf(this.derived)} (the same passphrase always shows the same, here and in the page)`);
    const backups = await this.sources.request((gateway) => this.backup.fetchAll(this.derived, gateway));
    for (const { itemId, sealedAt, account } of backups) console.log(`  backup ${itemId.slice(0, 8)}… of ${new Date(sealedAt).toLocaleString()}: ${account.buckets?.length ?? 0} bucket(s)${account.fillLauncher ? ', launcher settings' : ''}`);
    // How the search went, always: a newer backup missed by the gateways searched, or whose copies did not open, shows here.
    const fetch = this.backup.lastFetch;
    if (fetch) {
      console.log(`  search: ${fetch.searched} of ${fetch.asked} gateway(s) answered and found ${fetch.found} backup(s); ${fetch.opened} opened`);
      for (const failure of fetch.searchFailures) console.log(`    did not answer: ${failure}`);
      for (const finding of fetch.findings) console.log(`    not opened: ${finding}`);
    }
    this.account = AccountBackup.joined(backups);
    const usable = (this.account.buckets ?? []).filter((settings) => settings.keyId && settings.secret).length;
    console.log(`opened: ${this.account.buckets.length} bucket(s), ${usable} with keys${this.account.fillLauncher ? ', and what this launcher was told before' : ''}`);
    if (!this.account.buckets.length) console.log('  none of these backups holds a bucket: add the bucket in the page (Storage) and back up the account again, or type it below and keep it');
    else if (!usable) console.log('  no bucket here has its keys: in the page tick "remember the key" for the bucket and back up again, or type the keys below and keep them');
    return true;
  }

  /** The account's bucket settings with keys; asks which when there are several. */
  async bucket(prompt) {
    const buckets = (this.account?.buckets ?? []).filter((settings) => settings.keyId && settings.secret && settings.endpoint);
    if (buckets.length <= 1) return buckets[0] ?? null;
    buckets.forEach((settings, index) => console.log(`  ${index + 1}. ${settings.bucket}/${settings.prefix ?? ''} at ${settings.endpoint}`));
    const chosen = Number(await prompt.ask('Which bucket', { fallback: '1' }));
    return buckets[chosen - 1] ?? buckets[0];
  }

  /** Fills `options` and `env` from the account where they are not already given. */
  async applyTo(options, env, prompt) {
    const settings = await this.bucket(prompt);
    if (settings) {
      options.store ??= `s3://${settings.bucket}/${(settings.prefix ?? '').replace(/^\/+|\/+$/g, '')}`;
      env.AWS_ACCESS_KEY_ID ||= settings.keyId;
      env.AWS_SECRET_ACCESS_KEY ||= settings.secret;
      env.WEAVE_S3_ENDPOINT ||= settings.endpoint;
      env.WEAVE_S3_REGION ||= settings.region || undefined;
    }
    const remembered = this.account?.fillLauncher ?? {};
    options.hosts ??= remembered.hosts ?? null;
    options.address ??= remembered.address ?? null;
    env.VAST_API_KEY ||= remembered.vastApiKey;
  }

  /**
   * What the account would hold with what was typed: the launcher's own field, and the
   * bucket typed when the account has none for it (in the page's settings shape, its key
   * remembered, so the page connects it too after a restore). `changed` says whether that
   * differs from what it holds.
   */
  wanted(options, env) {
    const fillLauncher = { ...(this.account?.fillLauncher ?? {}), hosts: options.hosts, address: options.address, ...(env.VAST_API_KEY ? { vastApiKey: env.VAST_API_KEY } : {}) };
    const [, bucket, prefix = ''] = /^s3:\/\/([^/?]+)\/?([^?]*)/.exec(options.store ?? '') ?? [];
    const buckets = [...(this.account?.buckets ?? [])];
    const known = buckets.some((settings) => settings.bucket === bucket && (settings.prefix ?? '').replace(/^\/+|\/+$/g, '') === prefix.replace(/\/+$/, '') && settings.keyId);
    if (bucket && !known && env.AWS_ACCESS_KEY_ID) {
      buckets.push({ endpoint: env.WEAVE_S3_ENDPOINT, region: env.WEAVE_S3_REGION || S3Client.regionOf(env.WEAVE_S3_ENDPOINT), bucket, prefix: prefix.replace(/\/+$/, ''), keyId: env.AWS_ACCESS_KEY_ID, secret: env.AWS_SECRET_ACCESS_KEY, readBudget: 'free', target: '10', rememberKey: true });
    }
    const changed = JSON.stringify(fillLauncher) !== JSON.stringify(this.account?.fillLauncher ?? {}) || buckets.length !== (this.account?.buckets ?? []).length;
    return { fillLauncher, buckets, changed };
  }

  /**
   * Makes a launcher-only account from the opened one: a new random passphrase (24 random
   * bytes, about 190 bits), under which only what fills need is sealed and published (the
   * bucket in use with its keys, and the launcher's own field: hosts, address, Vast.ai key),
   * none of the cloud's member key or key shares. Resolves { passphrase, check, itemId }.
   * Given to a workflow as one secret (WEAVE_LAUNCHER_PASSPHRASE), it can run fills and no more:
   * the bucket key is limited to the bucket, and the Vast.ai key can rent.
   */
  async makeLauncherOnly(options, env, { randomBytes = (count) => crypto.getRandomValues(new Uint8Array(count)) } = {}) {
    if (!this.account) throw new Error('open your account first (its passphrase), so there is something to copy');
    const { fillLauncher, buckets } = this.wanted(options, env);
    const [, bucket, prefix = ''] = /^s3:\/\/([^/?]+)\/?([^?]*)/.exec(options.store ?? '') ?? [];
    const inUse = buckets.filter((settings) => settings.bucket === bucket && (settings.prefix ?? '').replace(/^\/+|\/+$/g, '') === prefix.replace(/\/+$/, '') && settings.keyId);
    if (!inUse.length) throw new Error(`no bucket with keys for ${options.store ?? 'the store'} to copy: give --store, or keep the bucket's keys in your account first`);
    if (!fillLauncher.vastApiKey) throw new Error('no Vast.ai key to copy: type it once (VAST_API_KEY, or when asked) and keep it in your account first');
    const passphrase = `launcher-${Bytes.toBase64Url(randomBytes(24))}`;
    const derived = await this.backup.derive(passphrase);
    const itemId = await this.backup.publish(derived, { launcherOnly: true, buckets: inUse, fillLauncher }, { wallet: await this.sharedWallet(), budget: new UploadBudget({ storage: new MemoryStorage() }) });
    return { passphrase, check: AccountBackup.checkOf(derived), itemId };
  }

  /** Offers to keep what was typed in the account, sealed under its passphrase; sends a new copy if asked. */
  async offerToSave(options, env, prompt) {
    if (!this.account) return;
    const { fillLauncher, buckets, changed } = this.wanted(options, env);
    if (!changed || !(await prompt.confirm('Keep what you typed (hosts, address, keys) in your account, sealed, for next time?'))) return;
    const itemId = await this.backup.publish(this.derived, { ...this.account, fillLauncher, buckets }, { wallet: await this.sharedWallet(), budget: new UploadBudget({ storage: new MemoryStorage() }) });
    this.account = { ...this.account, fillLauncher, buckets };
    console.log(`kept, as ${itemId} (the page keeps them too when it backs the account up again)`);
  }
}

export class FillLauncherCommand {
  /** The command line: options as in the file's header, keys from the environment. */
  static DEFAULTS = { store: null, address: null, partition: null, machines: '1', chunks: '4000', maxDollars: '2', maxHours: '2', maxDollarsPerHour: '0.3', minCores: '8', minMbps: '500', ref: 'main', repo: 'https://github.com/fuzzyTew/weave-tab-miner', runBuffer: '2', dryRun: false, yes: false, hosts: null, akashMaxUaktPerBlock: '1000', showPassphrase: false, fetchConcurrency: 'auto', saveConcurrency: 'auto', uploadBench: null, packThreads: 'auto', packingsPerFootprint: 'auto', footprintsAtOnce: 'auto', downloadCap: null, makeLauncherAccount: false, clearBucket: false, keepReports: false, planTb: null, planDays: '1,3,7', minePlan: false, confidence: 0.95, watch: true, explore: false, sharedCores: 'any', folder: null };

  /** What the command asks for when it is not given: [option or environment name, question, default, secret]. */
  static QUESTIONS = [
    ['hosts', 'Hosts: vast or akash', 'vast', false],
    ['store', 'Bucket and folder to fill (s3://bucket/folder)', null, false],
    ['address', 'Address to pack for (43 characters)', null, false],
    ['VAST_API_KEY', 'Vast.ai API key', null, true, (options) => options.hosts === 'vast'],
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
    for (const [name, question, fallback, secret, needed = () => true] of FillLauncherCommand.QUESTIONS) {
      const holder = name in options ? options : filled;
      if (holder[name] || !needed(options)) continue;
      if (!prompt.interactive) throw new Error(`${name in options ? `--${name}` : name} is needed`);
      holder[name] = await prompt.ask(question, { fallback: fallback ?? '', secret });
      if (!holder[name]) throw new Error(`${question}: nothing given`);
    }
    return filled;
  }

  /**
   * The partition to fill when none is given: the one this bucket's earlier fills used (its
   * fill reports name it), so launches add to one partition rather than scattering; else,
   * with `survey` (partitions → PartitionSurvey scores, best first), the best held; else a
   * random whole one, below the newest `recentPartitionsSkipped` (the newest is still
   * growing, and mining reads only below the partition upper bound, which trails the weave).
   */
  /**
   * Which partition a fill without --partition takes. A bucket filled before keeps its
   * partition (mining power grows with chunks held there), unless a survey of the nodes
   * finds it held less than `keepShare` as well as the best: test fills kept walking
   * partition 100 into stretches no node served, so a 12,000-chunk fill got nothing for its
   * first 75 s (Dec 14). A new bucket takes the best-held partition, or a random one.
   */
  static async choosePartition({ bucket, prefix, currentBlock, knownWeaveSize = null, random = Math.random, recentPartitionsSkipped = 2, survey = null, keepShare = 0.5, log = console.log }) {
    const earlier = await FillLauncherCommand.earlierPartition(bucket, prefix);
    // The weave only grows, so when the current block cannot be had (a network that blocks
    // it), a size it had once (`knownWeaveSize`, the saved sample block's) still bounds a choice.
    let weaveSize;
    try {
      weaveSize = BigInt((await currentBlock()).weave_size);
    } catch (error) {
      if (earlier !== null) return { partition: earlier, why: 'the one this bucket\'s earlier fills used' };
      if (knownWeaveSize === null) throw error;
      log(`the current block could not be read (${error.message.split('\n').slice(1).join('; ')}); choosing among partitions the weave already had`);
      weaveSize = BigInt(knownWeaveSize);
    }
    const wholePartitions = Number(weaveSize / ConsensusConstants.PARTITION_SIZE) - recentPartitionsSkipped;
    if (wholePartitions < 1) throw new Error('the weave is too small to pick a partition from');
    // The partition the reachable nodes hold best (PartitionSurvey): mining power is in how many chunks are held, not which, so a well-held one fills fastest for the same worth.
    if (survey) {
      try {
        const candidates = Array.from({ length: wholePartitions }, (_, partition) => partition);
        if (earlier !== null && !candidates.includes(earlier)) candidates.push(earlier);
        const scores = await survey(candidates);
        log(`nodes' holdings, best partitions: ${scores.slice(0, 5).map((score) => `${score.partition} (${score.holders.toFixed(1)} holders a chunk, ${(score.covered * 100).toFixed(0)}% covered)`).join(', ')}`);
        const best = scores[0];
        if (earlier !== null) {
          const earlierScore = scores.find((score) => score.partition === earlier);
          if (!best?.holders || (earlierScore?.holders ?? 0) >= keepShare * best.holders) return { partition: earlier, why: `the one this bucket's earlier fills used (${(earlierScore?.holders ?? 0).toFixed(1)} holders a chunk)` };
          return { partition: best.partition, why: `the nodes hold it best (${best.holders.toFixed(1)} holders a chunk), and this bucket's earlier partition ${earlier} much less (${(earlierScore?.holders ?? 0).toFixed(1)})` };
        }
        if (best?.holders > 0) return { partition: best.partition, why: `the one the nodes asked hold best (${best.holders.toFixed(1)} holders a chunk)` };
      } catch (error) {
        log(`the nodes' holdings could not be surveyed (${error.message.split('\n')[0]}); ${earlier !== null ? 'keeping the earlier partition' : 'choosing at random'}`);
      }
    }
    if (earlier !== null) return { partition: earlier, why: 'the one this bucket\'s earlier fills used' };
    return { partition: Math.floor(random() * wholePartitions), why: `chosen at random among partitions 0 to ${wholePartitions - 1}` };
  }

  /** The partition this bucket's newest fill (job or report) used, or null. */
  static async earlierPartition(bucket, prefix) {
    const listed = async (folder) => (await bucket.list({ prefix: `${prefix}${folder}` }).catch(() => ({ keys: [] }))).keys;
    const keys = [...(await listed(FillJob.FOLDER)), ...(await listed('fill-reports/'))].filter((key) => key.endsWith('.json') && !key.endsWith('.progress.json') && !key.includes('/claims/')).sort().reverse();
    for (const key of keys) {
      const body = await bucket.get(key).catch(() => null);
      const partition = body ? JSON.parse(new TextDecoder().decode(body)).partition : undefined;
      if (Number.isSafeInteger(partition)) return partition;
    }
    return null;
  }

  /**
   * `store` (s3://bucket/prefix) with its prefix replaced by `folder`: --folder, so test
   * fills can go to a folder of their own (say test-fills, with a lifecycle rule that
   * clears it) while the store a launcher account names stays where it is.
   */
  static storeInFolder(store, folder) {
    const [, bucketName] = /^s3:\/\/([^/?]+)/.exec(store ?? '') ?? [];
    if (!bucketName) throw new Error('--store must be s3://bucket/prefix');
    return `s3://${bucketName}/${folder.replace(/^\/+|\/+$/g, '')}`;
  }

  /**
   * Each report's network log (NetworkLog, saved by the machine beside its log) copied to
   * fill-network-slice-<n>.json.gz here, where a workflow keeps it, with where the time
   * went said in a few lines, and with `describe` in a few dozen (NetworkLog.describe).
   */
  static async fetchNetworkLogs(bucket, reports, { log = console.log, write = writeFile, describe = true } = {}) {
    for (const report of reports.filter((each) => each?.networkLogKey)) {
      try {
        const bytes = await bucket.get(report.networkLogKey);
        if (!bytes) continue;
        await write(`fill-network-slice-${report.slice}.json.gz`, bytes);
        const saved = JSON.parse(gunzipSync(bytes));
        const { summary } = saved;
        log(`slice ${report.slice}: ${summary.requests} requests; time waiting by kind: ${Object.entries(summary.byKind).slice(0, 6).map(([kind, group]) => `${kind} ${group.requests} (${Math.round(group.waitMs / 1000)} s, ${group.failed} failed)`).join(', ')}`);
        if (describe) for (const line of NetworkLog.describe(saved)) log(`  ${line}`);
      } catch (error) {
        log(`slice ${report.slice}: its network log could not be read: ${error.message.split('\n')[0]}`);
      }
    }
  }

  /** Leaves `nodeUrls` (just found from here) beside `job` as KnownPeers, for its machines to start from; a failure is said, and they find their own. */
  static async leavePeers(bucket, job, nodeUrls, { log = console.log, now = Date.now() } = {}) {
    if (!nodeUrls.length) return;
    const knownPeers = new KnownPeers({ nodes: nodeUrls.map((url) => ({ url, height: null })), checkedAt: now, checkedBy: 'fill launcher' });
    try {
      await bucket.put(job.peersKey, new TextEncoder().encode(JSON.stringify(knownPeers.toJson())));
      log(`left ${nodeUrls.length} nodes for the machines to start from`);
    } catch (error) {
      log(`the nodes could not be left for the machines (${error.message.split('\n')[0]}); they will find their own`);
    }
  }

  /** Prints each machine's upload measurement (FillMachineScript.uploadBench) saved under `job`. */
  static async printUploadBenches(bucket, job, { log = console.log } = {}) {
    const { keys } = await bucket.list({ prefix: job.uploadBenchFolder }).catch((error) => {
      log(`the upload measurements could not be listed: ${error.message.split('\n')[0]}`);
      return { keys: [] };
    });
    for (const key of keys) {
      try {
        const { objectBytes, phases } = JSON.parse(new TextDecoder().decode(await bucket.get(key)));
        log(`uploads from ${key.slice(job.uploadBenchFolder.length).replace(/\.json$/, '')}, objects of ${objectBytes / 2 ** 20} MiB:`);
        for (const phase of phases) log(`  ${phase.label}: ${phase.mebibytesPerSecond.toFixed(1)} MiB/s in all, ${phase.oneRequestMebibytesPerSecond.toFixed(1)} MiB/s each, median ${Math.round(phase.medianMs)} ms, ${phase.failures} failed, other statuses: ${phase.otherStatuses}`);
      } catch (error) {
        log(`${key}: could not be read: ${error.message.split('\n')[0]}`);
      }
    }
  }

  /** The bucket `store` (s3://bucket/prefix) names, opened with the keys in `env`: { bucket, bucketName, prefix, bucketEnv }. */
  static openBucket(store, env) {
    const [, bucketName, prefixPath = ''] = /^s3:\/\/([^/?]+)\/?([^?]*)/.exec(store ?? '') ?? [];
    if (!bucketName) throw new Error('--store must be s3://bucket/prefix');
    const prefix = prefixPath && !prefixPath.endsWith('/') ? `${prefixPath}/` : prefixPath;
    const bucketEnv = { AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY, WEAVE_S3_ENDPOINT: env.WEAVE_S3_ENDPOINT, WEAVE_S3_REGION: env.WEAVE_S3_REGION || S3Client.regionOf(env.WEAVE_S3_ENDPOINT) };
    for (const [name, value] of Object.entries(bucketEnv)) if (!value) throw new Error(`${name} must be set`);
    const bucket = new S3Client({ endpoint: env.WEAVE_S3_ENDPOINT, bucket: bucketName, region: bucketEnv.WEAVE_S3_REGION, accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY });
    return { bucket, bucketName, prefix, bucketEnv };
  }

  /**
   * --clear-bucket: deletes every version of everything in the bucket (all prefixes, the
   * store's and any others such as a speed test's), or with --folder only under `prefix`,
   * freeing its storage; only when `confirmed`. With `keepReports`, fill jobs' records
   * (fill-jobs/: reports and machines, a few KB each) stay: they are what the offer ranking
   * learns hosts' real speeds from, and clearing test fills had been erasing them. Says how much went.
   */
  static async clearBucket(bucket, bucketName, { confirmed, prefix = '', log = console.log, every = 500, keepReports = false }) {
    if (!confirmed) {
      log('Nothing deleted.');
      return null;
    }
    const where = prefix ? `${prefix} in bucket ${bucketName}` : `bucket ${bucketName}`;
    log(`listing every version in ${where}`);
    if (bucket.pace) bucket.pace.onSlowDown = (waitMs, allowed) => log(`the bucket asked to slow down: waiting ${waitMs / 1000} s, then ${allowed} at once`);
    const removed = await bucket.deleteEverything({
      prefix,
      keep: keepReports ? (key) => key.startsWith(`${prefix}${FillJob.FOLDER}`) : () => false,
      onProgress: (done, total) => { if (done % every === 0 || done === total) log(`deleted ${done} of ${total}`); },
    });
    log(`deleted ${removed.objects} object version(s), ${(removed.bytes / 1e9).toFixed(2)} GB, from ${where}`);
    return removed;
  }

  /** Writes and deletes one small object under `prefix`; throws, with the bucket's reason, if it cannot (nothing is rented then). */
  static async checkWritable(bucket, prefix) {
    const key = `${prefix}${FillJob.FOLDER}write-check-${Date.now()}`;
    try {
      await bucket.put(key, new TextEncoder().encode('a launcher checking it can write here'));
      await bucket.delete(key);
    } catch (error) {
      // S3's reason is in the XML body's <Message>, past the first line.
      const reason = S3Client.xmlText(/<Message>([^<]*)<\/Message>/.exec(error.message)?.[1] ?? "") || null;
      throw new Error(`the bucket does not take writes, so nothing is rented: ${error.message.split('\n')[0]}${reason ? ` ${reason}` : ''}`);
    }
  }

  /** The newest `count` fill reports in the bucket (fill-jobs/<job>/reports/slice-<n>.json), unreadable ones left out. */
  /** This bucket's newest `count` fill reports, each with `offer` (the machine it ran on) where its job recorded that. */
  static async earlierReports(bucket, prefix, count = 50) {
    const { keys } = await bucket.list({ prefix: `${prefix}${FillJob.FOLDER}` }).catch(() => ({ keys: [] }));
    const readJson = async (key) => {
      try {
        return JSON.parse(new TextDecoder().decode(await bucket.get(key)));
      } catch {
        return null;
      }
    };
    const reportKeys = keys.filter((key) => /\/reports\/slice-\d+\.json$/.test(key)).sort().slice(-count);
    const machinesByJob = new Map();
    for (const key of keys.filter((key) => key.endsWith('/machines.json'))) {
      const record = await readJson(key);
      machinesByJob.set(key.slice(0, -'machines.json'.length), new Map((record?.machines ?? []).map((machine) => [String(machine.instanceId), machine.offer])));
    }
    const reports = await Promise.all(reportKeys.map(async (key) => {
      const report = await readJson(key);
      const offer = report?.instance !== undefined && report?.instance !== null ? machinesByJob.get(key.replace(/reports\/slice-\d+\.json$/, ''))?.get(String(report.instance)) : undefined;
      return report && offer ? { ...report, offer } : report;
    }));
    // Plus what fills measured before, kept at the bucket's top where the folder's lifecycle rule cannot reach (FillMeasurements).
    const kept = await new FillMeasurements({ bucket }).load();
    return [...kept, ...reports.filter(Boolean)];
  }

  static parse(argv) {
    return CommandLine.parse(argv, FillLauncherCommand.DEFAULTS);
  }

  /** The hosts `options.hosts` names, set up from the options. */
  static hostsFor(options, env, model = null) {
    // Disk for the system and the code (16 GB), plus the run buffer parked there (--run-buffer GiB, DiskChunkShelf).
    if (options.hosts === 'vast') return new VastHosts({ client: new VastClient({ apiKey: env.VAST_API_KEY }), offerFilter: FillLauncherCommand.offerFilter(options), model, exploreOnly: options.explore, sharedCores: options.sharedCores, diskGb: 16 + Math.ceil(Number(options.runBuffer) * 1.08) });
    if (options.hosts === 'akash') return new AkashHosts({ path: join(tmpdir(), 'weave-fill-akash.yaml'), cpu: Number(options.minCores), maxUaktPerBlock: Number(options.akashMaxUaktPerBlock), writeFile });
    throw new Error(`unknown hosts ${options.hosts}: vast or akash`);
  }

  /** Vast.ai's filter for machines that can fill quickly: enough cores and bandwidth, on demand, under the hourly price. */
  static offerFilter(options) {
    return {
      rentable: { eq: true }, rented: { eq: false }, type: 'on-demand',
      cpu_cores_effective: { gte: Number(options.minCores) }, inet_up: { gte: Number(options.minMbps) }, inet_down: { gte: Number(options.minMbps) },
      dph_total: { lte: Number(options.maxDollarsPerHour) }, disk_space: { gte: 16 },
      // Many, not just the cheapest an hour: a dearer machine with more cores can cost less per chunk (FillThroughputModel).
      order: [['dph_total', 'asc']], limit: 400,
    };
  }

  /**
   * Runs the command: asks for anything missing, shows the plan and the offers it would
   * rent with their worst-case cost, and rents only after a yes (or --yes); --dry-run stops
   * after showing them.
   */
  static async main(argv, processEnv = process.env, prompt = new TerminalPrompt()) {
    // On a network that inspects secure connections, run again trusting the computer's certificates (SystemCertificates).
    if (processEnv === process.env && SystemCertificates.restartIfNeeded()) return;
    try {
      const options = FillLauncherCommand.parse(argv);
      const sources = new ArweaveSources({ gateway: new ArweaveGateway(), log: (message) => console.log(`sources: ${message}`) });
      const account = new LauncherAccount({ sources, sharedWallet: async () => ArweaveWallet.fromJwk(JSON.parse(await readFile(new URL('../../data/public-key.json', import.meta.url), 'utf8')).jwk) });
      const typed = { ...processEnv };
      // A launcher-only account's passphrase in the environment opens it with no one typing (a workflow's secret).
      const givenPassphrase = processEnv.WEAVE_LAUNCHER_PASSPHRASE || null;
      if ((givenPassphrase || prompt.interactive) && await account.open(prompt, { show: options.showPassphrase, passphrase: givenPassphrase })) await account.applyTo(options, typed, prompt);
      const env = await FillLauncherCommand.complete(options, typed, prompt);
      if (options.makeLauncherAccount) {
        const made = await account.makeLauncherOnly(options, env);
        console.log(`made a launcher-only account (backup ${made.itemId}; check ${made.check}): only the bucket in use, its keys, and the Vast.ai key and launcher settings; no member key or key shares.`);
        console.log(`its passphrase, shown once (copy it now; it is not kept anywhere else):\n\n  ${made.passphrase}\n`);
        console.log('add it as the repository secret WEAVE_LAUNCHER_PASSPHRASE (GitHub: Settings → Secrets and variables → Actions → New repository secret); the Test fill workflow then needs nothing else.');
        console.log('it may take a few minutes before gateways find the new backup.');
        return;
      }
      await account.offerToSave(options, env, prompt);
      if (options.folder) options.store = FillLauncherCommand.storeInFolder(options.store, options.folder);
      const { bucket, bucketName, prefix, bucketEnv } = FillLauncherCommand.openBucket(options.store, env);
      if (options.clearBucket) {
        // With --folder, only that folder; else the whole bucket.
        const clearPrefix = options.folder ? prefix : '';
        await FillLauncherCommand.clearBucket(bucket, bucketName, { prefix: clearPrefix, keepReports: options.keepReports, confirmed: options.yes || (prompt.interactive && await prompt.confirm(`Delete everything in ${clearPrefix || `bucket ${bucketName}`}, every version, for good?`)) });
        return;
      }
      if (options.planTb !== null) {
        // --plan-tb: what filling that much would cost on the offers listed now, by each deadline in --plan-days; rents nothing.
        const model = FillThroughputModel.fromReports(await FillLauncherCommand.earlierReports(bucket, prefix, 500));
        console.log(`learned from ${model.measured.size} host(s) and countries measured: ${[...model.measured].map(([key, rates]) => `${key} ${rates.map((rate) => (rate * FillThroughputModel.CHUNK_BYTES / 2 ** 20).toFixed(0)).join('/')} MiB/s`).join(', ') || 'none'}`);
        const offers = await FillLauncherCommand.hostsFor(options, env, model).client.searchOffers({ ...FillLauncherCommand.offerFilter(options), limit: 1000 });
        for (const days of options.planDays.split(',').map(Number)) {
          for (const line of new FillCostPlan({ model, targetBytes: Number(options.planTb) * 1e12, deadlineHours: days * 24 }).describe(offers)) console.log(line);
        }
        if (options.minePlan) {
          // --mine-plan: the approval sheet of the cheapest mining run, from live blocks, for each fill deadline, expected and pessimistic.
          const network = await MinePlan.networkFrom(new ArweaveGateway());
          for (const fillDays of options.planDays.split(',').map(Number)) {
            for (const pessimistic of [false, true]) {
              console.log(`\nmining run, fill within ${fillDays} days, ${pessimistic ? 'if unmeasured machines give half' : 'expected'}, ${Number(options.confidence) * 100}% confidence:`);
              for (const line of new MinePlan({ network, offers, model, fillDays, pessimistic, confidence: Number(options.confidence) }).sheet()) console.log(`  ${line}`);
            }
          }
        }
        return;
      }
      // The nodes answering from here, found once: for the partition survey, and left beside the job for its machines (KnownPeers).
      let foundNodes = null;
      const nodesFound = () => (foundNodes ??= new PeerDirectory({ gateway: sources.gateway, probeCount: 512, keepCount: 256, peerListHops: 8 }).discover());
      if (options.partition === null) {
        const sample = JSON.parse(await readFile(new URL('../../data/sample-block.json', import.meta.url), 'utf8'));
        const survey = async (partitions) => {
          const nodeUrls = await nodesFound();
          console.log(`surveying ${partitions.length} partitions' holdings across ${nodeUrls.length} nodes`);
          const holdings = new SourceHoldings({ fetchJson: (url, { timeoutMs }) => sources.gateway.fetchJson(url, timeoutMs), keepFootprints: 2 * partitions.length });
          return new PartitionSurvey({ holdings, nodeUrls }).survey(partitions);
        };
        const { partition, why } = await FillLauncherCommand.choosePartition({ bucket, prefix, currentBlock: () => sources.request((gateway) => gateway.currentBlock()), knownWeaveSize: sample.weave_size, survey });
        options.partition = String(partition);
        console.log(`partition ${partition}: ${why} (give --partition to choose)`);
      }
      const plan = new FillPlan({ machines: Number(options.machines), chunksPerMachine: Number(options.chunks), partition: Number(options.partition) });
      // Offers are ranked by what a chunk would cost on them, from what this bucket's earlier fills measured.
      const model = FillThroughputModel.fromReports(await FillLauncherCommand.earlierReports(bucket, prefix));
      console.log(`estimating speed from ${model.calibratedFrom.packing} report(s) for packing (${model.packChunksPerThreadSecond.toFixed(1)} chunks a thread-second) and ${model.calibratedFrom.sources} for sources (${(model.sourceBytesPerSecond / 2 ** 20).toFixed(1)} MiB/s a machine)`);
      const hosts = FillLauncherCommand.hostsFor(options, env, model);
      const job = new FillJob({ prefix });
      await FillLauncherCommand.leavePeers(bucket, job, await nodesFound().catch((error) => {
        console.log(`no nodes found to leave for the machines (${error.message.split('\n')[0]}); they will find their own`);
        return [];
      }));
      const script = FillMachineScript.build({ repoUrl: options.repo, ref: options.ref, store: options.store, address: options.address, plan, job, maxHours: Number(options.maxHours), env: bucketEnv, runBufferGib: options.runBuffer, afterwards: hosts.afterwards, fetchConcurrency: options.fetchConcurrency, downloadCap: options.downloadCap, saveConcurrency: options.saveConcurrency, uploadBench: options.uploadBench, packThreads: options.packThreads, packingsPerFootprint: options.packingsPerFootprint, footprintsAtOnce: options.footprintsAtOnce });
      const meter = new ProgressLine();
      const launcher = new FillLauncher({ log: (line) => meter.print(line), hosts, bucket, job, plan, script, maxDollars: Number(options.maxDollars), maxHours: Number(options.maxHours) });
      console.log(`plan: ${plan.machines} machine(s) × ${plan.chunksPerMachine} chunks = ${(plan.totalBytes / 1e9).toFixed(2)} GB of partition ${plan.partition} into ${options.store}, on ${hosts.name}, as fill job ${job.jobId}`);
      // The bucket must take writes before anything is rented: a full storage cap or a read-only key would only show on the machine.
      await FillLauncherCommand.checkWritable(bucket, prefix);
      const offered = await hosts.offer(plan, Number(options.maxHours), { maxDollars: Number(options.maxDollars) });
      // The stop checks (RunWatch), planned at the rate the model expects of the machines chosen and the money cap.
      if (options.watch && hosts.chosen?.length) launcher.watch = new RunWatch({ plan: { chunksPerSecond: hosts.chosen.reduce((sum, offer) => sum + model.estimateFor(offer).expected, 0), dollars: Number(options.maxDollars) } });
      for (const line of offered.lines) console.log(`  ${line}`);
      if (offered.dollarsCap !== null) console.log(`at most $${offered.dollarsCap.toFixed(2)} ($${offered.dollarsPerHour.toFixed(3)}/h for ${options.maxHours} h); cap $${options.maxDollars}.`);
      if (options.dryRun) {
        console.log('Nothing started (--dry-run).');
        return;
      }
      if (!options.yes && !(prompt.interactive && await prompt.confirm('Start these now?'))) {
        console.log('Nothing started.');
        return;
      }
      launcher.meter = meter;
      process.once('SIGINT', () => {
        console.log('stopping every machine');
        hosts.stopAll().finally(() => process.exit(130));
      });
      const reports = await launcher.run(offered);
      console.log(JSON.stringify(reports, null, 2));
      await FillLauncherCommand.fetchNetworkLogs(bucket, reports);
      const withOffers = await FillLauncherCommand.earlierReports(bucket, prefix, 50).then((all) => all.filter((report) => !report.id && report.instance !== undefined && reports.some((done) => done?.instance === report.instance)));
      const added = await new FillMeasurements({ bucket, log: console.log }).add(job.jobId, withOffers);
      if (added) console.log(`kept ${added} measurement(s) in ${FillMeasurements.KEY}, for later offer ranking`);
      if (options.uploadBench) await FillLauncherCommand.printUploadBenches(bucket, job);
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

