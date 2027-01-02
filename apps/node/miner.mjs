// apps/node/miner.mjs — server mode: the same mining library as the page, run from Node 18+.
//
//   node apps/node/miner.mjs --keyfile wallet.json | --address <43-char address>
//                       [--partition 62] [--chunks 16] [--state ~/.weave-tab-miner] [--localnet <node URL>]
//                       [--vdf server|local|replay] [--sample data/sample-block.json]
//                       [--stub-randomx] [--test-ease 1000000000] [--aim-at-held]
//                       [--store /path/to/folder | s3://bucket/prefix]... [--run-buffer GiB] [--run-buffer-place disk|memory] [--medium nvme|hard-drive|usb-flash|disc-library]
//                       [--fill-only] [--fill-start 0.25 | --fill-slices 8 --fill-job <id>] [--log-times] [--fetch-concurrency auto|32] [--most-fetches 256] [--download-cap MB/s] [--progress-seconds 30] [--pack-threads auto|1.5x|4] [--entropy-cache auto|160] [--entropy-disk auto|0] [--native-entropy auto|off|<path>] [--packings-per-footprint auto|N] [--footprints-at-once auto|N] [--save-concurrency auto|N] [--pack-parts auto|N]
//
// --keyfile is an Arweave wallet (JWK JSON): it mines for the wallet's address and, with live
// VDF steps and no test options, turns each solution into a block, signs it and posts it to
// Arweave nodes, mining on meanwhile (PublishingNode, as the page does). With only --address
// it mines, and stops at the first solution, which it prints: there is no key to sign with.
// --state keeps the followed chain state (so a restart catches up rather than reading every
// account again) and the record of signed blocks (so a restart can never sign a second
// block at one height).
// --read-budget caps how fast mining reads a store that names no budget of its own: "free"
// (within Backblaze B2's free downloads, three times what is stored each month: the default
// for an s3:// store), "unlimited" (the default otherwise; Cloudflare R2's downloads are free
// at any rate), or MiB a second. Plans are read best first, so a budget gives up the least
// valuable reads.
// --localnet mines on a localnet node instead of the mainnet (NetworkTarget.localnet, as the
// page's ?localnet=): its rules, its seeded data, and VDF steps computed here (--vdf local).
// --sample uses a saved block (and its two chunks) instead of the network.
// --stub-randomx swaps real RandomX for SHA-256 stand-ins (fast, but finds nothing real).
// --run-buffer GiB holds packed chunks in memory until each run of consecutive chunks is
// whole, so a bucket store writes it in one request (B2 throttles many small writes); a whole
// partition takes 16 GiB, less lets some runs go as single chunks. Default 0: off.
// --fill-only fetches, packs and saves --chunks, prints a FILL-SUMMARY line of JSON (chunks,
// seconds, rates, the bucket's upload rate), and exits without mining: one machine of a fill
// launcher (fill-launcher.mjs). --fill-start (0 to 1) is where in the partition's buckets
// the fill begins, so machines given different starts fill different slices; without it a
// random start. --fetch-concurrency is how many chunks are fetched at once: a number, or auto
// (FetchPacer: more while that raises the rate, up to --most-fetches, 256), the default with --fill-only, which
// also first widens the sources to ar.io's gateways and their peers so the fetches spread over
// many; otherwise ChunkFiller's 6. --download-cap holds fetching under that many MB a second. --fill-slices N instead claims a free slice of N through the bucket
// (SliceClaims), and writes as fill-<slice>: identical machines (copies of one container) then
// fill different slices with nothing set apart; with every slice done or held it fills nothing.
// --log-times starts each output line with the UTC time; a fill's progress then also carries
// its newest lines, for its launcher to show. A fill saves progress when it starts, every
// --progress-seconds (30), and after each batch; and it remembers positions no source has
// (WeaveHoles, in the bucket), so a later fill of that partition skips them.
// --pack-threads sets how many threads run RandomX (NodeRandomxPool); auto, one per core but
// one, as memory allows (each holds a 512 MiB cache).
// --store keeps packed chunks in that folder (FileChunkStore), so they outlast the run and
// can live on any drive; without it they are held in memory for this run only. An s3://
// store keeps them in an S3-compatible bucket (S3ChunkStore: AWS, Backblaze B2, R2). Give
// --store more than once to use several places as one (ChunkStoreSet, as the page's
// storage places): they fill in the order given, each up to its own ?target= (2TiB, 500GB),
// and each may set its own &read= budget; a bucket may name its &endpoint= and &region=:
//   --store /mnt/ssd/weave?target=500GB --store "s3://my-bucket/weave?target=4TiB&read=free"
// A bucket's key comes from the environment, never the command line, which other users can
// see in process lists: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (for B2, an application
// key's id and key), with WEAVE_S3_ENDPOINT (for B2, https://s3.<region>.backblazeb2.com)
// and WEAVE_S3_REGION for buckets that do not name theirs.
// --medium plans reads for that kind of drive (StorageMedium presets, positions in weave
// order as the store keeps them); without it, read times are measured as mining goes.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { HostMemory } from './host-memory.mjs';
import { HostCpu } from './host-cpu.mjs';
import { DiskChunkShelf } from './disk-chunk-shelf.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bytes } from '../../src/core/bytes.js';
import { Sha256 } from '../../src/core/sha256.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { SliceClaims } from '../../src/storage/slice-claims.js';
import { FillJob } from '../../src/storage/fill-job.js';
import { KnownPeers } from '../../src/network/known-peers.js';
import { DiskEntropyStore } from './disk-entropy-store.mjs';
import { NetworkLog } from './network-log.mjs';
import { EntropyHostWithFallback, NativeEntropyHost } from './native-entropy.mjs';
import { NodeRandomxPool } from './node-web-worker.mjs';
import { WeaveHoles } from '../../src/storage/weave-holes.js';
import { ChunkFetcher } from '../../src/network/chunk-fetcher.js';
import { Replica29Layout, StubEntropySource } from '../../src/mining/packing.js';
import { MiningIdentity } from '../../src/mining/identity.js';
import { StubH0Hasher } from '../../src/mining/mining-math.js';
import { HeldStorage } from '../../src/mining/held-storage.js';
import { Miner } from '../../src/mining/miner.js';
import { ScheduledMiner } from '../../src/mining/scheduled-miner.js';
import { ChunkStoreSet } from '../../src/storage/chunk-store-set.js';
import { NodeStoragePlaces } from './storage-places.mjs';
import { RunCollector } from '../../src/storage/run-collector.js';
import { FileObjectStore, FileStringStorage } from './file-stores.mjs';
import { NodeWebWorker } from './node-web-worker.mjs';
import { VdfWorkerClient } from '../../src/mining/vdf-worker-client.js';
import { ArweaveWallet } from '../../src/wallet/wallet.js';
import { ChainStateStore } from '../../src/storage/chain-state-store.js';
import { ComputedVdfSteps, RecordedVdfSteps } from '../../src/blocks/vdf-info.js';
import { NetworkTarget } from '../../src/network/network-target.js';
import { ArweaveSources } from '../../src/network/arweave-sources.js';
import { CommandLine } from './command-line.mjs';
import { TimestampedConsole } from './timestamped-console.mjs';
import { PublishingNode } from '../../src/network/publishing-node.js';
import { TipFollower } from '../../src/network/tip-follower.js';
import { StorageMedium } from '../../src/mining/storage-medium.js';
import { VdfSession } from '../../src/mining/vdf.js';
import { SolutionOdds } from '../../src/mining/odds.js';
import { ArweaveGateway } from '../../src/network/gateway.js';
import { VdfServerClient, VdfServerPool, VdfStepRecord } from '../../src/network/vdf-client.js';
import { ChunkFiller } from '../../src/network/chunk-filler.js';
import { FetchPacer } from '../../src/network/fetch-pacer.js';
import { ReplayStepSource, ServerStepSource, ComputedStepSource, StepMiningLoop } from '../../src/mining/step-sources.js';
import { RandomxH0Hasher, RandomxSquaredEntropySource } from '../../src/mining/randomx.js';

class CommandLineOptions {
  /**
   * `--name value` pairs and bare `--flag`s, with defaults.
   */
  static DEFAULTS = { partition: null, chunks: '8', vdf: 'server', sample: null, testEase: '1', aimAtHeld: false, stubRandomx: false, address: null, keyfile: null, localnet: null, readBudget: null, state: join(homedir(), '.weave-tab-miner'), store: [], medium: null, runBuffer: '0', runBufferPlace: 'disk', fillOnly: false, fillStart: null, fillSlices: null, fetchConcurrency: null, downloadCap: null, fillJob: null, logTimes: false, progressSeconds: '30', packThreads: 'auto', mostFetches: '256', entropyCache: 'auto', entropyDisk: 'auto', nativeEntropy: 'auto', packingsPerFootprint: 'auto', footprintsAtOnce: 'auto', saveConcurrency: 'auto', packParts: 'auto' };

  static parse(argv) {
    const options = CommandLine.parse(argv, CommandLineOptions.DEFAULTS);
    if (!options.address && !options.keyfile) throw new Error('--keyfile (a wallet, to mine and publish blocks) or --address (to mine only) is required');
    return options;
  }
}

class ServerMiner {
  /**
   * With --run-buffer GiB (and a bucket among the stores), chunks wait until their run is
   * whole, so each run is written as one object (RunCollector); 0, the default, saves each
   * batch as it is packed. A whole partition's runs need 16 GiB; less still makes runs,
   * letting the longest-waiting ones go as single chunks (bucket-compact joins them later).
   * --run-buffer-place disk (the default) parks the waiting chunks on the machine's disk
   * (DiskChunkShelf, under --state) and keeps only their places in memory, so rented machines
   * with 8–16 GB of memory still write whole runs; memory keeps them in memory.
   */
  async runCollector() {
    const gibibytes = Number(this.options.runBuffer);
    const bucket = this.store?.places.find((place) => place.kind === 's3');
    if (!(gibibytes > 0) || !bucket) return null;
    if (!['disk', 'memory'].includes(this.options.runBufferPlace)) throw new Error(`--run-buffer-place is disk or memory, not ${this.options.runBufferPlace}`);
    const shelf = this.options.runBufferPlace === 'disk' ? await DiskChunkShelf.open({ directory: join(this.options.state, 'run-buffer') }) : null;
    this.runShelf = shelf;
    return new RunCollector({ runBuckets: bucket.store.runBuckets, maxHeldChunks: Math.floor(gibibytes * 2 ** 30 / ConsensusConstants.DATA_CHUNK_SIZE), shelf });
  }

  /** The command's entry point: parses `argv`, runs, and reports an error as the exit code. */
  static async main(argv) {
    // Node's SHA-256 for large inputs: chunk proofs and the bucket's signatures hash every chunk (Sha256.useHostDigest says why).
    Sha256.useHostDigest((parts) => { const hash = createHash('sha256'); for (const part of parts) hash.update(part); return new Uint8Array(hash.digest()); });
    let miner = null;
    try {
      const options = CommandLineOptions.parse(argv);
      const timestamped = options.logTimes ? new TimestampedConsole().install() : null;
      // The revision running, so a launcher's reader knows which code a report comes from (set by the fill machine's script).
      if (process.env.WEAVE_CODE_REVISION) console.log(`code at ${process.env.WEAVE_CODE_REVISION}`);
      // A fill records every request it makes (NetworkLog), saved beside its report, so its speed can be explained afterwards.
      const networkLog = options.fillOnly ? new NetworkLog() : null;
      if (networkLog) globalThis.fetch = networkLog.wrap(globalThis.fetch.bind(globalThis));
      miner = new ServerMiner(options, await ServerMiner.identityFor(options));
      miner.timestampedConsole = timestamped;
      miner.networkLog = networkLog;
      await miner.run();
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
      // A fill machine nobody watches says why it stopped where its launcher looks.
      await miner?.reportFillFailure(error).catch((reportError) => console.error(`warn: the failure could not be reported: ${reportError.message}`));
    }
  }

  /** A keyfile's JWK: an Arweave keyfile is one; data/public-key.json wraps one as `jwk`. */
  static jwkIn(parsed) {
    return parsed.jwk ?? parsed;
  }

  /** Who mines: the --keyfile's wallet (which can sign blocks), or the bare --address (which cannot). */
  static async identityFor(options) {
    if (!options.keyfile) return MiningIdentity.fromAddress(options.address);
    const identity = MiningIdentity.fromWallet(await ArweaveWallet.fromJwk(ServerMiner.jwkIn(JSON.parse(readFileSync(options.keyfile, 'utf8')))));
    if (options.address && options.address !== identity.address) throw new Error(`--address ${options.address} is not the --keyfile's address, ${identity.address}`);
    return identity;
  }

  /**
   * Loads a block, holds packed chunks, and mines VDF steps from the chosen source,
   * printing one line per step. With a key and live steps it publishes each solution and
   * mines on (publishBlocker); otherwise it stops at the first.
   */
  constructor(options, identity) {
    this.options = options;
    this.network = options.localnet ? NetworkTarget.localnet(options.localnet) : NetworkTarget.MAINNET;
    // A fill tries thousands of chunks, each at several sources: one line per chunk that no source had (onSkip) says enough, so each source's own failure is not repeated.
    this.gateway = new ArweaveGateway({ gatewayUrls: this.network.nodeUrls ?? undefined, log: (message) => { if (!(this.options.fillOnly && message.startsWith('request failed'))) console.error(`warn: ${message}`); } });
    this.vdfSteps = new VdfStepRecord(); // the steps a published block lists since its parent
    this.identity = identity;
    options.address = identity.address;
    // With stores, chunks leave memory once saved and are read back when a step needs them.
    const log = (message) => console.error(`warn: ${message}`);
    this.store = options.store.length ? new ChunkStoreSet({ places: options.store.map((spec) => NodeStoragePlaces.placeFor(spec, { readBudget: options.readBudget, packParts: options.packParts === 'auto' ? (options.fillOnly ? 32 : 1) : Number(options.packParts), log })), log }) : null;
    this.storage = this.store ? new HeldStorage({ loadChunk: (end) => this.store.loadOne(options.address, end), loadChunks: (ends) => this.store.loadSome(options.address, ends) }) : new HeldStorage();
    this.lastMinedStep = -1;
    if (options.stubRandomx) {
      this.h0Hasher = new StubH0Hasher();
      this.entropySource = new StubEntropySource();
    } else {
      // RandomX in threads, one per core but one: packing uses the machine, and the main thread stays free to fetch and save (a direct host blocked it for each batch's seconds of entropy).
      // A fill packs with the native packer when it is built (one shared dataset with JIT for every core), else in these threads.
      const nativeBinary = options.nativeEntropy === 'auto' ? NativeEntropyHost.DEFAULT_BINARY : options.nativeEntropy;
      const useNative = options.fillOnly && options.nativeEntropy !== 'off' && NativeEntropyHost.available(nativeBinary);
      const host = NodeRandomxPool.create({ threads: useNative ? 1 : options.packThreads });
      // Native threads: under a CPU quota (HostCpu), auto starts a thread per visible core and measures whether asking the
      // quota's number at once or the visible number packs faster (NativeEntropyHost.tuneParallelism), keeping the faster;
      // without one, a thread a core (twice as many gained ~2%, Dec 10). A number or multiple is taken as given.
      const cpu = HostCpu.shared;
      const underQuota = options.packThreads === 'auto' && cpu.usable() < cpu.visible();
      const nativeThreads = useNative ? NativeEntropyHost.threadsFor(options.packThreads, cpu.visible()) : null;
      const startNative = async () => {
        const native = await NativeEntropyHost.start({ binary: nativeBinary, threads: nativeThreads, cacheEntries: NodeRandomxPool.autoEntropyCache(1, 2 * 2 ** 30 + NativeEntropyHost.FULL_MEMORY_BYTES), log: (line) => console.log(line) });
        if (underQuota) {
          this.packThreadTuning = { cores: cpu.summary(), ...await native.tuneParallelism([cpu.usable(), cpu.visible()]) };
          console.log(`packing ${this.packThreadTuning.chosen} at once on ${cpu.summary()}: entropies a second by number at once ${JSON.stringify(this.packThreadTuning.perSecond)}`);
        }
        return native;
      };
      this.randomxHost = useNative
        ? new EntropyHostWithFallback({ threads: underQuota ? cpu.usable() : nativeThreads, start: startNative, fallback: () => NodeRandomxPool.create({ threads: options.packThreads }), log: (line) => console.log(line) })
        : host;
      console.log(useNative ? `packing with native RandomX from ${nativeBinary} (${NodeRandomxPool.machineSummary()})` : `packing in ${host.parallelism} RandomX thread(s) (${NodeRandomxPool.machineSummary()})`);
      this.packingNatively = useNative;
      this.h0Hasher = new RandomxH0Hasher(host);
      this.entropySource = new RandomxSquaredEntropySource(this.randomxHost);
    }
  }

  async loadBlock() {
    this.block = this.options.sample ? JSON.parse(readFileSync(this.options.sample, 'utf8')) : await this.sources.request((gateway) => gateway.currentBlock());
    this.session = VdfSession.fromBlock(this.block);
    this.partitionNumber = Number(this.options.partition ?? this.block.partition_number ?? 0);
  }

  /** Takes up the chunks the store already keeps for this address (none without a store). */
  async restoreChunks() {
    if (!this.store) return;
    await this.store.countHeld();
    this.storage.addSavedIndex(await this.store.savedIndex(this.options.address));
    if (this.storage.chunkCount) console.log(`restored ${this.storage.chunkCount} packed chunks from ${this.store.places.map((place) => place.name).join(', ')}`);
  }

  /**
   * With --fill-slices, claims a free slice through the bucket and takes its start and
   * writer name; resolves false when every slice is done or held (nothing to fill).
   */
  async claimSlice() {
    if (this.options.fillSlices === null) return true;
    const bucket = this.store?.places.find((place) => place.kind === 's3');
    if (!bucket) throw new Error('--fill-slices needs a bucket among the stores');
    const sliceCount = Number(this.options.fillSlices);
    // Without --fill-job (a launcher from before jobs), the old layout, so that launcher still sees the reports.
    this.fillJob = this.options.fillJob ? new FillJob({ prefix: bucket.store.prefix, jobId: this.options.fillJob }) : FillJob.legacy(bucket.store.prefix);
    const slice = await new SliceClaims({ bucket: bucket.store.client, job: this.fillJob, sliceCount }).claim(hostname());
    if (slice === null) {
      console.log(`every one of the ${sliceCount} slices is done or held by another machine: nothing to fill`);
      return false;
    }
    bucket.store.useWriter(this.fillJob.writerFor(slice));
    this.fillSlice = slice;
    this.options.fillStart = String(slice / sliceCount);
    console.log(`claimed slice ${slice} of ${sliceCount}`);
    return true;
  }

  /** The nodes this fill's launcher found (KnownPeers at FillJob.peersKey), if it left some within the hour; else null, said why. */
  async launcherPeers() {
    const bucket = this.fillBucket;
    if (!bucket || !this.fillJob) return null;
    try {
      const body = await bucket.store.client.get(this.fillJob.peersKey);
      if (!body) return null;
      const knownPeers = KnownPeers.fromJson(JSON.parse(new TextDecoder().decode(body)));
      if (!knownPeers.isFresh() || !knownPeers.nodes.length) {
        console.log(`the launcher's ${knownPeers.nodes.length} nodes are from ${new Date(knownPeers.checkedAt).toISOString()}: finding nodes afresh`);
        return null;
      }
      console.log(`starting from the ${knownPeers.nodes.length} nodes the launcher found (${knownPeers.checkedBy})`);
      return knownPeers;
    } catch (error) {
      console.error(`warn: the launcher's nodes could not be read (${error.message}): finding nodes afresh`);
      return null;
    }
  }

  /** With --fill-only, the bucket among the stores that fills report to and remember holes in (null without one). */
  get fillBucket() {
    return this.options.fillOnly ? this.store?.places.find((place) => place.kind === 's3') ?? null : null;
  }

  async holdChunks() {
    if (!(await this.claimSlice())) return;
    await this.restoreChunks();
    // A fill-only machine does nothing else, so it fetches many chunks at once, spread over every source it can find,
    // starting from the nodes its launcher found minutes ago, when it left them.
    if (this.options.fillOnly) {
      const knownPeers = await this.launcherPeers();
      if (knownPeers) this.sources.useKnownPeers(knownPeers);
      await this.sources.widen();
    }
    const fetchConcurrency = this.options.fetchConcurrency ?? (this.options.fillOnly ? 'auto' : String(ChunkFiller.CONCURRENCY));
    const bytesPerSecondCap = this.options.downloadCap ? Number(this.options.downloadCap) * 1e6 : null;
    this.fetchPacer = fetchConcurrency === 'auto'
      // A fill starts at 64 at once: most of a request is waiting (on holes and slow sources), 64 and 128 both beat 22 (Dec 9),
      // and a fill of a few minutes is too short to climb there from 16; the pacer finds the rest.
      // The ceiling is high: a fill is mostly waiting (a chunk takes about a second), and 64 at once held the best runs near
      // 64 chunks/s whatever the link; the pacer climbs only while the rate rises, and backs off on 429.
      ? new FetchPacer({ startConcurrency: this.options.fillOnly ? 64 : ChunkFiller.CONCURRENCY, maxConcurrency: Number(this.options.mostFetches), bytesPerSecondCap })
      : new FetchPacer({ startConcurrency: Number(fetchConcurrency), fixed: true, bytesPerSecondCap });
    // Holes earlier fills found in this partition are skipped, and new ones added (a bucket's own record: WeaveHoles).
    const bucket = this.fillBucket;
    if (bucket) {
      this.weaveHoles = new WeaveHoles({ bucket: bucket.store.client, prefix: bucket.store.prefix, partition: this.partitionNumber, writer: bucket.store.writerId });
      const knownHoles = await this.weaveHoles.load();
      if (this.weaveHoles.prunedOldLists) console.log(`deleted ${this.weaveHoles.prunedOldLists} hole lists from before 2026-12-05, which may name real chunks`);
      console.log(`skipping ${knownHoles} positions earlier fills found no source has, and for now ${this.weaveHoles.unavailableCount} no node asked had`);
    }
    // Progress goes out on a clock as well as after each batch, so a launcher sees a machine working before its first batch.
    const reportProgress = () => this.reportFillProgress().catch((error) => console.error(`warn: progress not saved: ${error.message}`));
    if (bucket) reportProgress();
    this.progressTimer = bucket ? setInterval(reportProgress, Number(this.options.progressSeconds) * 1000) : null;
    // Entropies kept, from the memory the packing threads leave (8 MiB each): ours (32 a footprint) and 32 for each
    // node address unpacked from, so the node packings allowed per footprint follow from it (PackingAffinity).
    const entropyCacheEntries = this.options.entropyCache === 'auto'
      // Native packing keeps its threads in one shared dataset (about 2.5 GiB) rather than 640 MiB each.
      ? (this.packingNatively ? NodeRandomxPool.autoEntropyCache(1, 2 * 2 ** 30 + NativeEntropyHost.FULL_MEMORY_BYTES) : NodeRandomxPool.autoEntropyCache(this.randomxHost?.parallelism ?? 1))
      : Number(this.options.entropyCache);
    // More on disk (DiskEntropyStore), as many as its free space allows: read back in hundredths of a second, not recomputed in seconds.
    const entropyDirectory = join(this.options.state, 'entropies');
    // Not with native packing: it makes an entropy in about 13 ms of wall time on 19 cores, while reading 8 MiB back
    // from disk took longer (a Dec 8 fill read 3,574, about 28 GB, and spent 199 s packing against 46 s without).
    const diskEntries = this.options.entropyDisk === 'auto'
      ? (this.packingNatively ? 0 : await DiskEntropyStore.autoMaxEntries(entropyDirectory))
      : Number(this.options.entropyDisk);
    const entropySpill = diskEntries > 0 ? await DiskEntropyStore.open({ directory: entropyDirectory, maxEntries: diskEntries }) : null;
    this.entropySpill = entropySpill;
    // Node packings unpacked per footprint: each costs its 32 entropies, so spreading a footprint's chunks over many
    // packings multiplies the work (a Dec 8 fill over 13 nodes made 11,936 entropies for 4,000 chunks, packing 137 s).
    // Holders sharing a packing (one operator's nodes) are spread among for nothing; a few packings are enough beside them.
    const fitsInCache = Math.max(1, Math.floor((entropyCacheEntries + diskEntries) / 32) - 1);
    // Footprints fetched side by side (ChunkFiller.footprintsAtOnce), each from its own node: one footprint at a time
    // sent a whole fill to one node, which set its pace (Dec 21: 84 chunks/s from one node, 108 from three packings of
    // one footprint). Side by side, three nodes cost one packing a footprint instead of three. Auto takes up to four,
    // one packing each, as many as the entropies kept hold (ours and the node's 32 each a footprint).
    const footprintsAtOnce = this.options.footprintsAtOnce === 'auto'
      ? (this.options.fillOnly ? Math.max(1, Math.min(4, Math.floor((fitsInCache + 1) / 2))) : 1)
      : Number(this.options.footprintsAtOnce);
    if (!(footprintsAtOnce >= 1)) throw new Error(`--footprints-at-once is auto or a whole number, not ${this.options.footprintsAtOnce}`);
    this.footprintsAtOnce = footprintsAtOnce;
    // Packings a footprint: with several footprints side by side, one each (their spread already reaches several nodes).
    this.gateway.packingAffinity.addressesPerFootprint = this.options.packingsPerFootprint === 'auto'
      ? (footprintsAtOnce > 1 ? 1 : Math.min(3, fitsInCache))
      : Number(this.options.packingsPerFootprint);
    // The warm footprints remembered must include every one worked at once, besides a few just finished.
    this.gateway.packingAffinity.keepFootprints = Math.max(this.gateway.packingAffinity.keepFootprints, 2 * footprintsAtOnce);
    console.log(`keeping ${entropyCacheEntries} entropies in memory (${(entropyCacheEntries / 128).toFixed(1)} GiB) and ${diskEntries} on disk (${(diskEntries / 128).toFixed(1)} GiB): up to ${this.gateway.packingAffinity.addressesPerFootprint} node packing(s) a footprint, ${footprintsAtOnce} footprint(s) at once`);
    // Saves at once, from the memory free (each holds a batch, 32 MiB): far from the bucket a single upload ran at
    // about 1 MB/s (Korea to B2's us-east, Dec 7), so four at once held the whole fill to under 4 MB/s, fetching idle.
    // --save-concurrency N sets it instead, to measure how a machine's uploads scale with their number.
    const saveConcurrency = this.options.saveConcurrency === 'auto' ? ChunkFiller.saveConcurrencyFor(HostMemory.shared.free()) : Number(this.options.saveConcurrency);
    if (!(saveConcurrency >= 1)) throw new Error(`--save-concurrency is auto or a whole number of saves at once, not ${this.options.saveConcurrency}`);
    this.saveConcurrency = saveConcurrency;
    console.log(`saving up to ${saveConcurrency} batches at once`);
    // Where the fetch's time went (ChunkFetcher.waits, ArweaveGateway.chunkPhaseMs), in seconds; meanInFlight is positions in flight on average.
    this.fetchWaits = () => {
      const waits = filler.fetcher?.waits;
      if (!waits) return null;
      const seconds = (milliseconds) => Math.round(milliseconds / 100) / 10;
      const phases = this.gateway.chunkPhaseMs ?? { learning: 0, asking: 0 };
      return { meanInFlight: Math.round(waits.positionMs / (performance.now() - waits.since) * 10) / 10, capHeld: seconds(waits.capHeldMs), consumerPaused: seconds(waits.consumerMs), idleBelowPacer: seconds(waits.belowPacerMs), learningHoldings: seconds(phases.learning), askingServed: seconds(phases.asking) };
    };
    const filler = new ChunkFiller({
      entropyCacheEntries,
      entropySpill,
      saveConcurrency,
      footprintsAtOnce,
      pacer: this.fetchPacer,
      knownHoles: this.weaveHoles ?? null,
      onProgress: (progress) => { this.fetchProgress = progress; },
      gateway: this.gateway, network: this.network, identity: this.identity, entropySource: this.entropySource, storage: this.storage,
      // A fill stops when the bucket's cap refuses writes: going on would only hold chunks it cannot keep, and
      // its progress cannot be written either, so the launcher would wait out the hour blind (Dec 8). Stopping
      // with an error marks the machine failed, and the launcher reads its log.
      save: this.store ? async (entries) => {
        const saved = await this.store.save(this.options.address, entries);
        if (!saved && this.store.capError) throw this.store.capError;
        return saved;
      } : undefined,
      runCollector: await this.runCollector(),
      onPackProgress: (done, total) => process.stdout.write(`\rpacking: entropy ${done}/${total}`),
      onProofsUnplaced: (error) => console.log(`checking chunks' proofs against themselves only, not their blocks: ${error.message}`),
      onSkip: (weaveByte, error) => {
        this.skippedChunks = (this.skippedChunks ?? 0) + 1;
        if (ChunkFetcher.isMissingEverywhere(error)) this.weaveHoles?.add(weaveByte);
        else if (ChunkFetcher.isLackedByAllAsked(error)) this.weaveHoles?.markUnavailable(weaveByte);
        this.lastSkipReason = error.message.split('\n')[0].slice(0, 200);
        console.error(`chunk at ${weaveByte} failed: ${error.message}`);
      },
      onSaving: ({ chunks, bytes, seconds }) => {
        this.saving = seconds === undefined ? { chunks, bytes, startedAt: Date.now() } : null;
        console.log(seconds === undefined
          ? `saving the last ${chunks} chunks (${(bytes / 2 ** 20).toFixed(0)} MiB, held for whole runs) to the bucket`
          : `saved them in ${seconds.toFixed(0)} s (${(bytes / 2 ** 20 / Math.max(seconds, 0.001)).toFixed(1)} MiB/s)`);
        this.reportFillProgress().catch((error) => console.error(`warn: progress not saved: ${error.message}`));
      },
      onBatchHeld: ({ count, seconds, phases }) => {
        this.packSeconds = (this.packSeconds ?? 0) + seconds;
        this.packPhases ??= { unpack: 0, check: 0, pack: 0 };
        for (const [phase, phaseSeconds] of Object.entries(phases ?? {})) this.packPhases[phase] += phaseSeconds;
        this.heldSoFar = (this.heldSoFar ?? 0) + count;
        // The steady rate counts from the first batch held on, so start-up (finding sources, the first fetches) is left out:
        // a fill of hours runs at this rate, and the launcher learns hosts by it (FillThroughputModel).
        if (this.firstHeld === undefined) this.firstHeld = { at: performance.now(), chunks: this.heldSoFar };
        else this.lastHeld = { at: performance.now(), chunks: this.heldSoFar };
        console.log(`\npacked and held ${count} chunks in ${seconds.toFixed(0)} s`);
        this.reportFillProgress().catch((error) => console.error(`warn: progress not saved: ${error.message}`));
        // Most chunks held by fewer than two known nodes: look for more, in the background.
        this.sources.findMoreIfSparse().then((added) => { if (added) console.log(`added ${added} more nodes (${this.gateway.peerUrls.length} now)`); });
      },
    });
    // For the report: how the entropies were come by, so a run shows whether the disk tier paid off.
    this.entropySummary = () => {
      const cache = filler.entropySource;
      // `asked` counts every request; with the native packer `native` says what RandomX actually computed (made) and what its own cache served.
      return { asked: cache.computed, distinct: cache.distinct, native: this.randomxHost?.host?.counts ?? null, reusedInMemory: cache.reused, readFromDisk: cache.readBack, writtenToDisk: entropySpill?.writes ?? 0, diskWriteFailures: cache.spillFailures };
    };
    if (this.options.sample) {
      // The saved block's two chunks, from its own proofs, unless the store has them already.
      const chunks = ['poa', 'poa2'].map((proof, index) => ({
        bytes: Bytes.fromBase64Url(this.block[proof].unpacked_chunk),
        endOffset: Replica29Layout.bucketEndOffsetForByte(BigInt(this.block[['recall_byte', 'recall_byte2'][index]])),
      })).filter(({ endOffset }) => !this.storage.holds(endOffset.toString()));
      if (chunks.length) await filler.packAndHold(chunks);
      return;
    }
    // At most --chunks this run, the network's limit (a localnet's), and the room the stores' targets leave.
    const room = this.store ? Math.floor(this.store.roomBytes / ConsensusConstants.DATA_CHUNK_SIZE) : Infinity;
    const wanted = Math.min(Number(this.options.chunks), this.network.heldChunkLimit ?? Infinity, room);
    if (!wanted) {
      console.log('every --store is at its ?target=; nothing more to fetch');
      return;
    }
    const randomFraction = this.options.fillStart === null ? Math.random() : Number(this.options.fillStart);
    const started = performance.now();
    const { held } = await filler.fill({ partitionNumber: this.partitionNumber, partitionUpperBound: this.session.partitionUpperBound, wanted, randomFraction }).finally(() => clearInterval(this.progressTimer));
    // Packs still taking parts complete now, so their chunks are readable before the fill reports them.
    await this.store?.flush();
    await this.weaveHoles?.save().catch((error) => console.error(`warn: holes not saved: ${error.message}`));
    this.fillSummary = { instance: process.env.CONTAINER_ID ?? null, chunks: held, steadyChunksPerSecond: this.lastHeld && this.lastHeld.at > this.firstHeld.at ? (this.lastHeld.chunks - this.firstHeld.chunks) / ((this.lastHeld.at - this.firstHeld.at) / 1000) : null, seconds: (performance.now() - started) / 1000, packSeconds: this.packSeconds ?? 0, packPhases: this.packPhases ?? null, footprintsAtOnce: this.footprintsAtOnce ?? null, packingsPerFootprint: this.gateway.packingAffinity.addressesPerFootprint, randomFraction, partition: this.partitionNumber, code: process.env.WEAVE_CODE_REVISION ?? null, packThreads: this.randomxHost?.parallelism ?? null, packThreadTuning: this.packThreadTuning ?? null, runBufferMostParked: this.runShelf?.mostParked ?? null, packer: this.randomxHost?.host?.mode ? `native, ${this.randomxHost.host.mode}` : 'WebAssembly', peakFetchBytesPerSecond: this.peakFetchBytesPerSecond ?? null, machine: NodeRandomxPool.machineSummary(), fetchConcurrency: `${fetchConcurrency}, ended at ${this.fetchPacer.concurrency}`, saveConcurrency: this.saveConcurrency ?? null, fetchPacing: this.fetchPacer.fixed ? null : this.fetchPacer.history.map(({ concurrency, servedPerSecond, crowded }) => `${concurrency}${crowded ? '!' : ''}:${servedPerSecond ?? '-'}`).join(' '), fetchWaits: this.fetchWaits?.() ?? null, sources: this.gateway.chunkSources.summary(), entropies: this.entropySummary?.() ?? null };
  }

  /**
   * With --fill-only and a bucket, saves its progress beside its report (fillReportKey) after each batch:
   * chunks held so far, packing seconds, chunks skipped and the last reason, so a launcher
   * can show progress while the machine works (one small write a batch).
   */
  async reportFillProgress() {
    const bucket = this.fillBucket;
    if (!bucket) return;
    await this.weaveHoles?.save().catch((error) => console.error(`warn: holes not saved: ${error.message}`));
    // The best fetch rate seen, for launchers to learn what sources give one machine (FillThroughputModel).
    this.peakFetchBytesPerSecond = Math.max(this.peakFetchBytesPerSecond ?? 0, this.fetchPacer?.bytesPerSecond ?? 0);
    // Totals a launcher's RunWatch turns into rates: chunk asks served and failed, bucket requests answered 503, packs dropped.
    const kinds = this.networkLog?.summary().byKind ?? {};
    const chunkAsks = ['chunk2', 'chunk'].map((kind) => kinds[kind] ?? { requests: 0, failed: 0 });
    const asks = { served: chunkAsks.reduce((sum, group) => sum + group.requests - group.failed, 0), failed: chunkAsks.reduce((sum, group) => sum + group.failed, 0) };
    const bucketKind = kinds.bucket ?? { requests: 0, statuses: {} };
    const bucketCounts = { requests: bucketKind.requests, slowDowns: (bucketKind.statuses[503] ?? 0) + (bucketKind.statuses[429] ?? 0), droppedPacks: bucket.store.droppedPacks ?? 0 };
    const progress = { instance: process.env.CONTAINER_ID ?? null, asks, bucket: bucketCounts, chunks: this.heldSoFar ?? 0, fetched: this.fetchProgress?.fetched ?? 0, packSeconds: this.packSeconds ?? 0, skipped: this.skippedChunks ?? 0, lastSkipReason: this.lastSkipReason ?? null, fetchConcurrency: this.fetchPacer?.concurrency ?? null, bytesPerSecond: this.fetchPacer?.bytesPerSecond ?? null, saving: this.saving ?? null, code: process.env.WEAVE_CODE_REVISION ?? null, firstLines: this.timestampedConsole?.first() ?? [], logTail: this.timestampedConsole?.recent() ?? [], at: Date.now() };
    await bucket.store.client.put(this.fillReportKey(bucket, { progress: true }), new TextEncoder().encode(JSON.stringify(progress)));
  }

  /**
   * One JSON line a launcher can read: chunks filled, wall and packing seconds, MiB a second
   * overall, and the bucket's recent upload rate (TransferStats). Printed, and with a bucket
   * also saved in it as its job's reports (FillJob) beside the chunks, which a launcher reads
   * without needing the machine's log.
   */
  async reportFill() {
    if (!this.fillSummary) return; // nothing was filled (every slice taken, or a sample block)
    const summary = this.fillSummary;
    const mebibytes = (summary.chunks * ConsensusConstants.DATA_CHUNK_SIZE) / 2 ** 20;
    const bucket = this.store?.places.find((place) => place.kind === 's3');
    const upload = bucket?.store.client.transfers.summary('up') ?? null;
    const report = { ...summary, mebibytesPerSecond: summary.seconds ? mebibytes / summary.seconds : 0, bucketUploadBytesPerSecond: upload?.bytesPerSecond ?? null, bucketUploadFailures: upload?.failures ?? null };
    console.log(`FILL-SUMMARY ${JSON.stringify(report)}`);
    if (!bucket) return;
    // The log first, so the report (which ends a launcher's wait) names a log already there.
    report.logKey = await this.saveFullLog(bucket);
    report.networkLogKey = await this.saveNetworkLog(bucket, report.logKey);
    await bucket.store.client.put(this.fillReportKey(bucket), new TextEncoder().encode(JSON.stringify(report)));
  }

  /** Saves the NetworkLog (gzipped JSON) beside the whole log; resolves its key, or null (none kept, or failed: said why). */
  async saveNetworkLog(bucket, logKey) {
    if (!this.networkLog || !logKey) return null;
    const key = `${logKey.replace(/\.log$/, '')}.network.json.gz`;
    try {
      await bucket.store.client.put(key, this.networkLog.toGzip());
      return key;
    } catch (error) {
      console.error(`warn: the network log could not be saved at ${key}: ${error.message}`);
      return null;
    }
  }

  /** Saves the whole log (TimestampedConsole.all) beside the report; resolves its key, or null without --log-times or on failure (said why). */
  async saveFullLog(bucket) {
    if (!this.timestampedConsole) return null;
    // Before a slice is claimed (the claim itself failed), the machine's writer names it.
    const key = this.fillJob && this.fillSlice !== undefined ? this.fillJob.logKey(this.fillSlice) : `${bucket.store.prefix}fill-reports/${bucket.store.writerId}.log`;
    try {
      await bucket.store.client.put(key, new TextEncoder().encode(this.timestampedConsole.all()));
      return key;
    } catch (error) {
      console.error(`warn: the log could not be saved at ${key}: ${error.message}`);
      return null;
    }
  }

  /**
   * With --fill-only and a bucket, saves why the fill stopped as its progress ({ failed }),
   * where a launcher reads progress, so a machine that ends itself early is not silent.
   */
  async reportFillFailure(error) {
    const bucket = this.fillBucket;
    if (!bucket) return;
    const logKey = await this.saveFullLog(bucket);
    const progress = { chunks: this.heldSoFar ?? 0, failed: error.message.slice(0, 500), logKey, code: process.env.WEAVE_CODE_REVISION ?? null, firstLines: this.timestampedConsole?.first() ?? [], logTail: this.timestampedConsole?.recent() ?? [], at: Date.now() };
    await bucket.store.client.put(this.fillReportKey(bucket, { progress: true }), new TextEncoder().encode(JSON.stringify(progress)));
  }

  /** Where this fill's report (or, with `progress`, its progress) goes: its job's, or fill-reports/<writer> for a fill outside a job. */
  fillReportKey(bucket, { progress = false } = {}) {
    if (this.fillJob && this.fillSlice !== undefined) return progress ? this.fillJob.progressKey(this.fillSlice) : this.fillJob.reportKey(this.fillSlice);
    return `${bucket.store.prefix}fill-reports/${bucket.store.writerId}${progress ? '.progress' : ''}.json`;
  }

  makeMiner() {
    const allowed = this.network.rules.minerAllowance();
    return new Miner({
      identity: this.identity, partitionNumbers: this.storage.partitionsToMine(this.partitionNumber), storage: this.storage, h0Hasher: this.h0Hasher,
      // Whatever the network's rules allow goes on top of the test options (a localnet's take any held chunk and any hash).
      testMode: { aimRange1AtHeldData: this.options.aimAtHeld || allowed.aimRange1AtHeldData, difficultyEase: Math.max(Number(this.options.testEase), allowed.difficultyEase) },
    });
  }

  /** The StorageMedium --medium names (kebab-case of a preset), or null to measure. */
  namedMedium() {
    if (!this.options.medium) return null;
    const presets = StorageMedium.presets(Number(this.session.partitionUpperBound));
    const key = this.options.medium.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (!presets[key]) throw new Error(`unknown --medium ${this.options.medium}; known: ${Object.keys(presets).map((name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)).join(', ')}`);
    return presets[key];
  }

  /** Why this run's solutions cannot become blocks, or null when they can. */
  publishBlocker() {
    if (!this.identity.wallet) return 'mining for an --address without its key, so a block could not be signed (use --keyfile)';
    if (this.options.stubRandomx || Number(this.options.testEase) !== 1 || this.options.aimAtHeld) return 'stand-ins or test options are on, so solutions are not real';
    const keepsPace = this.options.vdf === 'server' || (this.network.stepsComputedHere && this.options.vdf === 'local');
    if (this.options.sample || !keepsPace) return `only live VDF steps keep pace with the network (--vdf ${this.network.stepsComputedHere ? 'local' : 'server'})`;
    return null;
  }

  /**
   * The publishing half, as the page has it (PublishingNode), with its chain state and
   * signing records in files under --state, and Arweave nodes found through ar.io's list
   * and gateways' peers.
   */
  async startPublishing() {
    const log = (message, level) => (level === 'warn' || level === 'error' ? console.error : console.log)(`publishing: ${message}`);
    this.publishing = new PublishingNode({
      gateway: this.gateway, rules: this.network.rules, log, onStatus: (text) => console.log(`publishing: ${text}`),
      chainStateStore: new ChainStateStore({ network: this.network, log, objects: new FileObjectStore({ directory: join(this.options.state, 'chain-state'), log }) }),
      signingGuardStorage: new FileStringStorage({ path: join(this.options.state, 'signed-blocks.json') }),
    });
    if (this.network.nodeUrls) {
      this.nodeUrls = this.network.nodeUrls;
    } else {
      await this.findNodes();
    }
    this.publishing.prepare(this.block, this.nodeUrls); // in the background: tens of seconds, the first time
  }

  /** Arweave nodes to read state from and post to: those gateways' peers that answer, then the gathered list (ArweaveSources). */
  async findNodes() {
    this.nodeUrls = (await this.sources.widen()).nodeUrls;
  }

  /** How this miner reaches Arweave: its gateway, widened to ar.io's gateways and their peers when needed. */
  get sources() {
    const gathered = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../data/sources.json'), 'utf8')).nodes?.map((entry) => entry.url) ?? [];
    const log = (message) => console.error(`warn: ${message}`);
    // A fill keeps many nodes (ArweaveSources.forFill); mining needs only a few.
    this.sourcesState ??= this.options.fillOnly
      ? ArweaveSources.forFill({ gateway: this.gateway, gatheredNodeUrls: gathered, log })
      : new ArweaveSources({ gateway: this.gateway, gatheredNodeUrls: gathered, log });
    return this.sourcesState;
  }

  /** A new tip: the session moves onto it (keeping the VDF server's newest seeds), and so does the publishing state. */
  async takeTip(block) {
    this.block = block;
    this.session = VdfSession.fromBlock(block);
    if (this.latestVdfUpdate) this.session = this.session.withVdfUpdate(this.latestVdfUpdate);
    console.log(`following the chain: now on block ${this.session.height}`);
    if (this.publishing && !(await this.publishing.followToTip(block))) this.publishing.prepare(block, this.nodeUrls);
  }

  /** Builds, signs and posts the block for a real solution; once a node takes it, mining moves onto it. */
  async publishSolution(report) {
    if (!this.publishing.ready) {
      console.error('solution not published: the chain state is not ready yet');
      return;
    }
    await this.vdfPool?.fillSince(Number(this.publishing.parentBlock.nonce_limiter_info.global_step_number), report.stepNumber);
    const published = await this.publishing.publish(report, {
      key: this.identity.wallet, address: this.identity.address,
      stepSource: new RecordedVdfSteps(this.vdfSteps.outputsByStep, new ComputedVdfSteps(), this.vdfSteps.checkpointsByStep),
      h0Hasher: this.h0Hasher, entropySource: this.entropySource,
    });
    if (published?.taken.length) this.tipFollower.checkNow({ awaitedHash: published.block.indep_hash });
  }

  /** Mines one step; returns true when mining should stop (a solution that cannot be published). */
  async mineStep(stepNumber, output) {
    // The scheduled miner keeps plans waiting between steps when storage falls behind.
    this.scheduledMiner ??= new ScheduledMiner({ miner: this.makeMiner(), medium: this.namedMedium() });
    // Within every store's read budget (ChunkStoreSet), or no limit for chunks held in memory.
    this.scheduledMiner.readBudget.bytesPerSecond = this.store ? this.store.readBytesPerSecond : Number.POSITIVE_INFINITY;
    this.scheduledMiner.miner = this.makeMiner();
    const report = await this.scheduledMiner.mineStep(this.session, stepNumber, output);
    this.lastMinedStep = Math.max(this.lastMinedStep, stepNumber);
    console.log(`step ${stepNumber}  h0 ${Bytes.toHex(report.h0).slice(0, 12)}  range1 ${report.range1Start}  range2 ${report.range2Start}  h1 ${report.noncesTried}  h2 ${report.h2Tried}`);
    if (!report.solution) return false;
    console.log(`Solution found! ${report.solution.kind}, nonce ${report.solution.nonce}, hash ${Bytes.toHex(report.solution.hash)}`);
    const blocker = this.publishBlocker();
    if (blocker) {
      console.log(`(not published: ${blocker}.)`);
      return true;
    }
    this.publishSolution(report); // mining goes on meanwhile: every step is another chance
    return false;
  }

  /** The step source --vdf names (the same ones the page uses: src/mining/step-sources.js). */
  async stepSource() {
    if (this.options.vdf === 'replay' || this.options.sample) return new ReplayStepSource({ steps: this.session.steps(), intervalMs: 0 });
    if (this.options.vdf === 'local') {
      // In a worker thread, as the page computes them in a Web Worker, so this thread stays free for mining and the network.
      const vdfWorker = new VdfWorkerClient({ worker: new NodeWebWorker(new URL('../../src/mining/workers/vdf-worker.js', import.meta.url)) });
      return new ComputedStepSource({
        start: { stepNumber: this.session.latestStepNumber, output: this.session.stepOutputsNewestFirst[0] },
        computeStep: ({ stepNumber, previousOutput }) => vdfWorker.computeStep({ stepNumber, previousOutput, iterationsPerCheckpoint: this.session.vdfDifficulty, resetSeed: this.session.nextSeed }),
        onComputed: ({ stepNumber, checkpoints }) => this.vdfSteps.addComputedStep(stepNumber, checkpoints),
      });
    }
    // Steps from a public VDF server, if any peer or gateway answers GET /vdf.
    const { pool, failures } = await VdfServerPool.connect([...VdfServerClient.PUBLIC_SERVER_URLS, ...ArweaveGateway.DEFAULT_GATEWAY_URLS], { record: this.vdfSteps, log: (message) => console.error(`warn: ${message}`) });
    if (!pool) throw new Error(`no VDF server answered (${failures.map((failure) => `${failure.url}: ${failure.reason}`).join('; ')}); use --vdf local (slower) instead`);
    console.log(`VDF steps from ${pool.serverUrls.join(', ')}`);
    this.vdfPool = pool;
    return new ServerStepSource({
      pool, lastMinedStep: () => this.lastMinedStep, pollIntervalMs: VdfServerClient.POLL_INTERVAL_MS,
      onPoll: ({ newest }) => {
        this.latestVdfUpdate = newest;
        this.session = this.session.withVdfUpdate(newest);
      },
      onError: (error) => console.error(`VDF servers: ${error.message}`),
    });
  }

  async run() {
    await this.loadBlock();
    await this.holdChunks();
    if (this.options.fillOnly) {
      await this.reportFill();
      return;
    }
    const seconds = SolutionOdds.expectedSecondsPerSolution({ storage: this.storage, partitionNumbers: this.storage.partitionsToMine(this.partitionNumber), session: this.session });
    console.log(`block ${this.session.height}; holding ${this.storage.byteCount} bytes for ${this.identity.address}; expected wait ${(seconds / 31_557_600).toExponential(2)} years`);
    const blocker = this.publishBlocker();
    if (blocker) console.log(`solutions will not be published: ${blocker}`);
    else await this.startPublishing();
    if (this.options.vdf !== 'replay' && !this.options.sample) {
      this.tipFollower = new TipFollower({ currentBlock: () => this.gateway.currentBlock(), onNewTip: (block) => this.takeTip(block), log: (message) => console.error(`warn: ${message}`), height: this.block.height });
      this.tipFollower.start();
    }
    // Mines until a solution it cannot publish, or until a replayed source runs out.
    const loop = new StepMiningLoop({
      source: await this.stepSource(),
      mineStep: async (stepNumber, output) => {
        if (await this.mineStep(stepNumber, output)) loop.stop();
      },
    });
    const { ended, error } = await loop.run();
    this.tipFollower?.stop();
    if (ended === 'failed') throw error;
  }
}

await ServerMiner.main(process.argv.slice(2));
