// src/storage/s3-chunk-store.js — packed chunks in an S3-compatible bucket (AWS, Backblaze B2,
// R2, MinIO): runs of consecutive chunks as one object where a writer has a whole run, single
// chunks otherwise, and the saved-chunk index beside them, kept by each writer apart.
import { BucketedChunkStore } from './bucketed-chunk-store.js';
import { BucketSet } from '../mining/bucket-set.js';
import { HeldStorage } from '../mining/held-storage.js';
import { ConsensusConstants } from '../core/constants.js';

export class S3ChunkStore extends BucketedChunkStore {
  /**
   * A BucketedChunkStore over `client` (S3Client), under `prefix` in its bucket:
   *
   *   <prefix><address>/runs/<run number>      `runBuckets` consecutive packed chunks, the
   *                                            run's buckets in order (run r holds buckets
   *                                            r·runBuckets … r·runBuckets + runBuckets − 1)
   *   <prefix><address>/chunks/<bucket number> one packed chunk (256 KiB), for a chunk
   *                                            saved without the rest of its run
   *   <prefix><address>/packs/<writer>/<id>    a batch of chunks saved without their runs,
   *                                            in bucket order (`packMinimum` or more)
   *   <prefix><address>/packs/<writer>.json    that writer's packs: { packs: { id: [bucket] } }
   *   <prefix><address>/index/<writer>/page-<n>.bits      BucketSet pages: which chunks
   *   <prefix><address>/index/<writer>/run-page-<n>.bits  BucketSet pages: which runs
   *
   * Requests are what a provider counts and limits (B2: about 500 a second per account,
   * fewer for writes, and a daily allowance of downloads), so a run is written in one PUT
   * and a recall range (about ten consecutive chunks) is read in one ranged GET instead
   * of ten. A run is written whole when one save has every chunk of it, as a filler packing
   * consecutive positions does; compact() turns single chunks into runs afterwards.
   *
   * A fill too small to complete runs (a run needs 64 positions of all 1024 sectors) would
   * otherwise write each chunk as its own object: thousands of PUTs (B2 slowed one-object
   * writes to 7–11 MiB/s) and of deletes to clear them. Such a batch goes up as one pack
   * instead, read a chunk at a time by range, as a single chunk is. With `packParts` over 1,
   * that many batches go into one pack object, sent as the parts of a multipart upload as
   * they come (each batch a part; B2 takes parts of `partMinimum` or more but the last), so
   * a fill makes a few large files, not hundreds (the user clears test files by hand). A
   * pack's chunks become readable, and get their index bits, when it completes: after
   * `packParts` batches, or at flush(). A writer that stopped before completing leaves an
   * unfinished upload; the next writer of that name aborts it before its first pack, and
   * those chunks are filled again.
   *
   * Several hosts may fill one bucket at once: each keeps its own index pages under its
   * `writerId`, and a reader joins every writer's pages (a bit set by any is set), so no
   * writer can overwrite another's. Pages are found by listing the index folder; the
   * earlier layout's index (index/page-<n>.bits with index/pages.json) is read too.
   */
  constructor({ client, prefix = '', concurrency = 8, runBuckets = 64, packMinimum = 8, packParts = 1, partMinimum = 5 * 2 ** 20, writerId = 'main', log = () => {} }) {
    super({ log });
    Object.assign(this, { client, prefix: S3ChunkStore.folder(prefix), concurrency, runBuckets, packMinimum, packParts, partMinimum });
    this.openPacks = new Map(); // address -> the pack taking parts now (see openPack)
    this.finishingPacks = new Set(); // Promises of packs closed but not yet completed
    this.unfinishedAborted = new Map(); // address -> Promise: this writer's earlier unfinished uploads aborted
    this.useWriter(writerId);
    this.runIndexes = new Map(); // address -> BucketSet of run numbers written whole
    this.packIndexes = new Map(); // address -> Promise of { located: Map(bucket -> { id, writer, position }), directories: Map(writer -> { packs }) }
    this.packsWritten = 0;
  }

  /** Writes this store's index pages as `writerId` from now on (a machine that learns its name late: SliceClaims). */
  useWriter(writerId) {
    if (!/^[A-Za-z0-9_-]+$/.test(writerId)) throw new Error(`a writer id is letters, digits, _ and -, not ${JSON.stringify(writerId)}`);
    this.writerId = writerId;
  }

  /** A prefix as a folder: "weave" and "weave/" are one folder (so the page and the Node miner find each other's chunks); "" is the bucket's top. */
  static folder(prefix) {
    const trimmed = prefix.trim().replace(/^\/+/, '');
    return trimmed && !trimmed.endsWith('/') ? `${trimmed}/` : trimmed;
  }

  key(address, rest) {
    return `${this.prefix}${address}/${rest}`;
  }

  /**
   * Every index page in the bucket for `address`, each page number's bytes joined (OR)
   * over every writer and the earlier layout: { chunkPages: [[page, bytes]], runPages }.
   */
  async readAllIndexPages(address) {
    const { keys } = await this.client.list({ prefix: this.key(address, 'index/') });
    const joined = { chunkPages: new Map(), runPages: new Map() };
    // Every writer's pages, `concurrency` reads at once: one fill a writer, so a bucket filled many times has many (19 s one at a time, Dec 8).
    const pageKeys = keys.filter((key) => /\/index\/(?:[A-Za-z0-9_-]+\/)?(run-)?page-(\d+)\.bits$/.test(key));
    const read = new Map();
    await this.forEach(pageKeys, async (key) => read.set(key, await this.client.get(key)));
    for (const key of pageKeys) {
      const match = /\/index\/(?:[A-Za-z0-9_-]+\/)?(run-)?page-(\d+)\.bits$/.exec(key);
      const bytes = read.get(key);
      if (!bytes) continue;
      const pages = match[1] ? joined.runPages : joined.chunkPages;
      const page = Number(match[2]);
      const known = pages.get(page);
      if (!known) pages.set(page, bytes.slice());
      else for (let index = 0; index < known.length; index++) known[index] |= bytes[index] ?? 0;
    }
    return { chunkPages: [...joined.chunkPages], runPages: [...joined.runPages] };
  }

  async readIndexPages(address) {
    const { chunkPages, runPages } = await this.readAllIndexPages(address);
    this.runIndexes.set(address, BucketSet.fromPages(runPages));
    return chunkPages;
  }

  /** Which runs of `address` are written whole (read with the chunk index). */
  async runIndex(address) {
    await this.savedIndex(address);
    if (!this.runIndexes.has(address)) this.runIndexes.set(address, new BucketSet());
    return this.runIndexes.get(address);
  }

  /** This writer's pages only: other writers' pages are theirs, joined on reading. */
  async writeIndexPages(address, pages, kind = '') {
    await Promise.all(pages.map(([page, bytes]) => this.client.put(this.key(address, `index/${this.writerId}/${kind}page-${page}.bits`), bytes)));
  }

  /** Splits chunks into whole runs ([[run number, entries in bucket order]]) and the rest. */
  wholeRuns(chunks) {
    const byRun = new Map();
    for (const entry of chunks) {
      const run = Math.floor(HeldStorage.bucketNumber(entry[0]) / this.runBuckets);
      if (!byRun.has(run)) byRun.set(run, []);
      byRun.get(run).push(entry);
    }
    const runs = [];
    const rest = [];
    for (const [run, entries] of byRun) {
      const buckets = new Set(entries.map(([end]) => HeldStorage.bucketNumber(end)));
      if (buckets.size === this.runBuckets) runs.push([run, entries.sort(([left], [right]) => (left < right ? -1 : 1))]);
      else rest.push(...entries);
    }
    return { runs, rest };
  }

  /** Whole runs as one object each, then their run index; the rest one object per chunk. */
  async writeChunks(address, chunks) {
    const { runs, rest } = this.wholeRuns(chunks);
    await this.forEach(runs, ([run, entries]) => this.client.put(this.key(address, `runs/${run}`), S3ChunkStore.joined(entries.map(([, chunk]) => chunk))));
    if (runs.length) {
      const runIndex = await this.runIndex(address);
      const touched = new Set();
      for (const [run] of runs) {
        runIndex.add(run);
        touched.add(BucketSet.locate(run).page);
      }
      await this.writeIndexPages(address, [...touched].map((page) => [page, runIndex.pages.get(page)]), 'run-');
    }
    if (rest.length >= this.packMinimum && this.packParts > 1 && rest.length * ConsensusConstants.DATA_CHUNK_SIZE >= this.partMinimum) return this.writePackPart(address, rest);
    if (rest.length >= this.packMinimum) await this.writePack(address, rest);
    else await this.forEach(rest, ([end, chunk]) => this.client.put(this.key(address, `chunks/${HeldStorage.bucketNumber(end)}`), chunk));
    return [];
  }

  /**
   * Chunks as the next part of the pack being built (opening one when none is): answers
   * their buckets, which become readable when the pack completes. The pack closes to new
   * parts after `packParts`, and completes once its last part is in.
   */
  async writePackPart(address, entries) {
    if (this.capError) throw this.capError; // an earlier pack's completion met the provider's cap: no write will succeed
    const sorted = [...entries].sort(([left], [right]) => (left < right ? -1 : 1));
    const { pack, part } = await this.takePart(address, sorted.map(([end]) => HeldStorage.bucketNumber(end)));
    try {
      part.etag = await this.client.uploadPart(pack.key, await pack.uploadId, part.partNumber, S3ChunkStore.joined(sorted.map(([, chunk]) => chunk)));
    } catch (error) {
      pack.failed ??= error; // the pack cannot complete; its other parts' chunks are filled again later
      throw error;
    } finally {
      pack.partsDone++;
      if (pack.closed && pack.partsDone === pack.parts.length) pack.allPartsIn();
    }
    return part.buckets;
  }

  /**
   * The next part of the pack this writer is adding to for `address` (opened, as a multipart
   * upload, when there is none), holding `buckets`: { pack, part }. Taken in one step after
   * the await, so saves running at once never put more than `packParts` parts in a pack.
   */
  async takePart(address, buckets) {
    if (!this.unfinishedAborted.has(address)) this.unfinishedAborted.set(address, this.abortUnfinished(address));
    await this.unfinishedAborted.get(address);
    const pack = this.openPack(address);
    const part = { partNumber: pack.parts.length + 1, buckets, etag: null };
    pack.parts.push(part);
    if (pack.parts.length >= this.packParts) this.closePack(address, pack);
    return { pack, part };
  }

  /** The pack this writer is adding parts to for `address`, opened (as a multipart upload) when there is none. */
  openPack(address) {
    if (!this.openPacks.has(address)) {
      // Time and a count, so a writer restarted under the same name never reuses an id.
      const id = `${Date.now().toString(36)}-${(this.packsWritten++).toString(36)}`;
      const key = this.key(address, `packs/${this.writerId}/${id}`);
      const pack = { id, key, uploadId: this.client.createMultipartUpload(key), parts: [], partsDone: 0, closed: false, failed: null };
      pack.uploadId.catch(() => {}); // awaited by each part, which reports it
      pack.partsIn = new Promise((resolve) => { pack.allPartsIn = resolve; });
      this.openPacks.set(address, pack);
    }
    return this.openPacks.get(address);
  }

  /** Takes no more parts into `pack`; it completes once those it has are in. */
  closePack(address, pack) {
    if (pack.closed) return;
    pack.closed = true;
    if (this.openPacks.get(address) === pack) this.openPacks.delete(address);
    if (pack.partsDone === pack.parts.length) pack.allPartsIn();
    const finishing = pack.partsIn.then(() => this.completePack(address, pack));
    this.finishingPacks.add(finishing);
    finishing.catch((error) => {
      this.log(`pack ${pack.id} of ${address} could not be completed: ${error.message}`);
      this.droppedPacks = (this.droppedPacks ?? 0) + 1; // its chunks are filled again later, but a run watching this stops (RunWatch)
      // A provider's cap refuses every later write too: kept, so the next save throws it and the fill stops
      // (Dec 21: parts went on uploading while each pack's completion was refused, and the fill hung for ten minutes).
      if (error.capExceeded) this.capError ??= error;
    }).finally(() => this.finishingPacks.delete(finishing));
  }

  /** Joins a closed pack's parts into its object, names its buckets in the writer's directory, and sets their index bits. */
  async completePack(address, pack) {
    const uploadId = await pack.uploadId;
    if (pack.failed || !pack.parts.length) {
      await this.client.abortMultipartUpload(pack.key, uploadId);
      if (pack.failed) throw Object.assign(new Error(`a part failed (${pack.failed.message}), so the pack was dropped; its chunks are filled again later`), { capExceeded: Boolean(pack.failed.capExceeded) });
      return;
    }
    await this.client.completeMultipartUpload(pack.key, uploadId, pack.parts.map(({ partNumber, etag }) => ({ partNumber, etag })));
    const buckets = pack.parts.flatMap((part) => part.buckets); // parts join in part-number order, which is the order they were added
    const index = await this.packIndex(address);
    const directory = index.directories.get(this.writerId) ?? { packs: {} };
    index.directories.set(this.writerId, directory);
    directory.packs[pack.id] = buckets;
    buckets.forEach((bucket, position) => index.located.set(bucket, { id: pack.id, writer: this.writerId, position }));
    await this.writePackDirectory(address, this.writerId, directory);
    await this.markSaved(address, buckets);
  }

  /** Aborts this writer's unfinished uploads for `address`: left by an earlier run of it that stopped before completing them. */
  async abortUnfinished(address) {
    const unfinished = await this.client.listMultipartUploads({ prefix: this.key(address, `packs/${this.writerId}/`) });
    await this.forEach(unfinished, ({ key, uploadId }) => this.client.abortMultipartUpload(key, uploadId));
    if (unfinished.length) this.log(`aborted ${unfinished.length} unfinished pack upload(s) an earlier run of ${this.writerId} left`);
  }

  /** Completes every pack under way; resolves when their chunks are readable. Throws the first failure, after waiting for the rest. */
  async flush() {
    for (const [address, pack] of [...this.openPacks]) this.closePack(address, pack);
    const results = await Promise.allSettled([...this.finishingPacks]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** Chunks as one pack object, then this writer's pack directory naming its buckets. */
  async writePack(address, entries) {
    const sorted = [...entries].sort(([left], [right]) => (left < right ? -1 : 1));
    // Time and a count, so a writer restarted under the same name never reuses an id.
    const id = `${Date.now().toString(36)}-${(this.packsWritten++).toString(36)}`;
    await this.client.put(this.key(address, `packs/${this.writerId}/${id}`), S3ChunkStore.joined(sorted.map(([, chunk]) => chunk)));
    const index = await this.packIndex(address);
    const directory = index.directories.get(this.writerId) ?? { packs: {} };
    index.directories.set(this.writerId, directory);
    directory.packs[id] = sorted.map(([end]) => HeldStorage.bucketNumber(end));
    directory.packs[id].forEach((bucket, position) => index.located.set(bucket, { id, writer: this.writerId, position }));
    await this.writePackDirectory(address, this.writerId, directory);
  }

  /**
   * Writes a pack directory as it is now. Writes of one directory go one at a time, and one
   * asked for while another is under way waits and writes the latest: saves running at once
   * each add a pack, and two PUTs racing could leave the older on top, naming fewer packs.
   * Resolves once a write that includes this call's state has landed.
   */
  writePackDirectory(address, writer, directory) {
    this.directoryWrites ??= new Map(); // key -> { running, again }
    const key = this.key(address, `packs/${writer}.json`);
    const state = this.directoryWrites.get(key) ?? { running: null, again: null };
    this.directoryWrites.set(key, state);
    if (state.running) {
      // One more write after the running one, shared by everyone asking meanwhile.
      state.again ??= state.running.catch(() => {}).then(() => {
        state.again = null;
        return this.writePackDirectory(address, writer, directory);
      });
      return state.again;
    }
    state.running = this.client.put(key, new TextEncoder().encode(JSON.stringify(directory))).finally(() => { state.running = null; });
    return state.running;
  }

  /** Where each packed bucket is, from every writer's pack directory (read once per address). */
  packIndex(address) {
    if (!this.packIndexes.has(address)) {
      this.packIndexes.set(address, (async () => {
        const index = { located: new Map(), directories: new Map() };
        const { keys } = await this.client.list({ prefix: this.key(address, 'packs/'), delimiter: '/' });
        const directoryKeys = keys.filter((key) => /\/packs\/[A-Za-z0-9_-]+\.json$/.test(key));
        const read = new Map();
        await this.forEach(directoryKeys, async (key) => read.set(key, await this.client.get(key)));
        for (const key of directoryKeys) {
          const writer = /\/packs\/([A-Za-z0-9_-]+)\.json$/.exec(key)[1];
          const bytes = read.get(key);
          if (!bytes) continue;
          const directory = JSON.parse(new TextDecoder().decode(bytes));
          index.directories.set(writer, directory);
          for (const [id, buckets] of Object.entries(directory.packs ?? {})) buckets.forEach((bucket, position) => index.located.set(bucket, { id, writer, position }));
        }
        return index;
      })());
      this.packIndexes.get(address).catch(() => this.packIndexes.delete(address));
    }
    return this.packIndexes.get(address);
  }

  /** One chunk out of a pack, by range. */
  readFromPack(address, { id, writer, position }) {
    const size = ConsensusConstants.DATA_CHUNK_SIZE;
    return this.client.get(this.key(address, `packs/${writer}/${id}`), { first: position * size, last: (position + 1) * size - 1 });
  }

  static joined(parts) {
    const whole = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      whole.set(part, offset);
      offset += part.length;
    }
    return whole;
  }

  /** Runs `task` over `items`, `concurrency` at a time. */
  async forEach(items, task) {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item);
    }));
  }

  /** The bytes of buckets first…last of a whole run, in one ranged read. */
  readFromRun(address, firstBucket, lastBucket) {
    const run = Math.floor(firstBucket / this.runBuckets);
    const size = ConsensusConstants.DATA_CHUNK_SIZE;
    const start = (firstBucket - run * this.runBuckets) * size;
    return this.client.get(this.key(address, `runs/${run}`), { first: start, last: start + (lastBucket - firstBucket + 1) * size - 1 });
  }

  async readChunk(address, end) {
    const bucket = HeldStorage.bucketNumber(end);
    if ((await this.runIndex(address)).has(Math.floor(bucket / this.runBuckets))) return this.readFromRun(address, bucket, bucket);
    const packed = (await this.packIndex(address)).located.get(bucket);
    if (packed) return this.readFromPack(address, packed);
    return this.client.get(this.key(address, `chunks/${bucket}`));
  }

  /**
   * Some of an address's chunks: [[endOffset, packedChunk]] for those saved. Wanted chunks
   * in one whole run are read together, in one ranged read from the first wanted to the
   * last (a recall range: one request); single chunks one request each.
   */
  async loadSome(address, offsets) {
    const { buckets } = await this.savedIndex(address);
    const runIndex = await this.runIndex(address);
    const inRuns = new Map(); // run -> [bucket]
    const single = [];
    for (const offset of offsets) {
      const bucket = HeldStorage.bucketNumber(BigInt(offset));
      if (bucket === null || !buckets.has(bucket)) continue;
      const run = Math.floor(bucket / this.runBuckets);
      if (runIndex.has(run)) inRuns.set(run, [...(inRuns.get(run) ?? []), bucket]);
      else single.push(offset);
    }
    const found = await super.loadSome(address, single);
    const size = ConsensusConstants.DATA_CHUNK_SIZE;
    await this.forEach([...inRuns.values()], async (wanted) => {
      const first = Math.min(...wanted);
      const bytes = await this.readFromRun(address, first, Math.max(...wanted));
      if (!bytes) return;
      for (const bucket of wanted) found.push([HeldStorage.bucketEnd(bucket), bytes.slice((bucket - first) * size, (bucket - first + 1) * size)]);
    });
    return found.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  }

  /**
   * Turns single chunks into runs where every chunk of a run is saved: each such run is
   * read, written as one object, marked, and its single chunks deleted. Resolves how
   * many runs it wrote. Fewer requests for mining afterwards; costs one read and write each.
   */
  async compact(address, { onProgress = () => {} } = {}) {
    const { buckets } = await this.savedIndex(address);
    const runIndex = await this.runIndex(address);
    const candidates = new Map();
    for (const bucket of buckets.ascending()) {
      const run = Math.floor(bucket / this.runBuckets);
      if (!runIndex.has(run)) candidates.set(run, (candidates.get(run) ?? 0) + 1);
    }
    const whole = [...candidates].filter(([, count]) => count === this.runBuckets).map(([run]) => run);
    let done = 0;
    for (const run of whole) {
      const firstBucket = run * this.runBuckets;
      const entries = [];
      for (let bucket = firstBucket; bucket < firstBucket + this.runBuckets; bucket++) entries.push([HeldStorage.bucketEnd(bucket), await this.readChunk(address, HeldStorage.bucketEnd(bucket))]);
      if (entries.some(([, chunk]) => !chunk)) continue; // a chunk listed but missing: leave this run as it is
      await this.writeChunks(address, entries);
      const packIndex = await this.packIndex(address);
      const singles = entries.filter(([end]) => !packIndex.located.has(HeldStorage.bucketNumber(end)));
      await this.forEach(singles, ([end]) => this.client.delete(this.key(address, `chunks/${HeldStorage.bucketNumber(end)}`)));
      onProgress(++done, whole.length);
    }
    await this.dropPacksInRuns(address);
    return done;
  }

  /** Deletes packs whose every chunk is now in a whole run, and their directory entries. */
  async dropPacksInRuns(address) {
    const runIndex = await this.runIndex(address);
    const index = await this.packIndex(address);
    for (const [writer, directory] of index.directories) {
      const spent = Object.entries(directory.packs).filter(([, buckets]) => buckets.every((bucket) => runIndex.has(Math.floor(bucket / this.runBuckets))));
      if (!spent.length) continue;
      // The directory first, so no reader is pointed at a pack being deleted.
      for (const [id, buckets] of spent) {
        delete directory.packs[id];
        for (const bucket of buckets) index.located.delete(bucket);
      }
      await this.writePackDirectory(address, writer, directory);
      await this.forEach(spent, ([id]) => this.client.delete(this.key(address, `packs/${writer}/${id}`)));
    }
  }

  async listAddresses() {
    const { prefixes } = await this.client.list({ prefix: this.prefix, delimiter: '/' });
    return prefixes.map((folder) => folder.slice(this.prefix.length, -1)).filter((address) => /^[A-Za-z0-9_-]{43}$/.test(address));
  }

  /** The chunks first, then the index, so an interrupted delete leaves no index naming deleted chunks. */
  async deleteEverything(address) {
    const { keys } = await this.client.list({ prefix: this.key(address, '') });
    await this.forEach(keys.filter((key) => !key.includes('/index/')), (key) => this.client.delete(key));
    await this.forEach(keys.filter((key) => key.includes('/index/')), (key) => this.client.delete(key));
    this.runIndexes.delete(address);
    this.packIndexes.delete(address);
  }
}
