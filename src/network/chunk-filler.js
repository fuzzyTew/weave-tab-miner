// src/network/chunk-filler.js — fills held storage: picks positions in a partition, fetches
// their chunks, packs them for the mining address and holds them, a batch at a time. Shared
// by the page and the node program; each says how to save (or not) and what to show.

import { ConsensusConstants } from '../core/constants.js';
import { EntropyCache } from '../mining/entropy-cache.js';
import { ChunkPacker, Replica29Layout } from '../mining/packing.js';
import { ChunkFetcher } from './chunk-fetcher.js';
import { ChunkProof } from '../blocks/chunk-proof.js';
import { NetworkTarget } from './network-target.js';

export class ChunkFiller {
  /**
   * `gateway` fetches chunks (ArweaveGateway); `network` is the NetworkTarget (a localnet
   * keeps its data at its start); `identity` and `entropySource` pack; `storage` is the
   * HeldStorage chunks are added to. `save(entries)` keeps a packed batch ([[endOffset,
   * packedChunk]]) where it outlasts the session, resolving whether it did; the default
   * keeps nothing.
   *
   * Callbacks: `onProgress(progress, heldSoFar)` as chunks arrive (ChunkFetchProgress);
   * `onSaving({ chunks, bytes, seconds? })` when the chunks a RunCollector still holds are
   * saved at the end (without `seconds` as it starts, with them when done);
   * `onSkip(weaveByte, error)` for a chunk no source had; `onPackProgress(done, total)`
   * for entropies; `onBatchHeld({ count, seconds, phases })` after each batch is packed and saved
   * (`phases`: seconds unpacking, checking proofs, and packing).
   * `entropyCacheEntries`: packing entropies kept between batches (EntropyCache): 32 (256
   * MiB) packs a position set's 1024 chunks with 32 entropies instead of 256; 0 for devices
   * short of memory. Chunks that nodes send in their own packing need 32 more for each node
   * address (ChunkPacker.unpacked), so a fill unpacking from several nodes wants room for
   * those too: with 32, a fill from three nodes recomputed most entropies every batch and
   * packed about four times slower (Dec 7). `runCollector` (RunCollector), where the store keeps runs of
   * consecutive chunks together: chunks wait until their run is whole, so each run is
   * written in one request. `pacer` (FetchPacer) sets how many chunks are fetched at once,
   * finding the most that raise the rate and holding under a bandwidth cap; without one,
   * `concurrency` at once; fetching runs up to `batchesAhead` batches ahead of packing.
   * `checkProofs`: each chunk must agree with the Merkle proofs sent
   * with it (ChunkProof), else it is skipped; with `placeProofs` too, its tx_path must start
   * from the tx_root of the block holding it (the gateway's weaveBlockIndex), so forged
   * proofs are refused. Where the block index cannot be read, or the chunk is newer than its
   * tip, the proofs are checked against themselves only, and `onProofsUnplaced(error)` says
   * why (once per reason); once the index has failed to answer, it is not asked again. `knownHoles` (anything with has(weaveByte): WeaveHoles) are
   * positions no source has, skipped without asking. The slower of fetching and packing sets the pace: a batch is
   * fetched while the last packs, and no further ahead.
   */
  constructor({
    gateway, network = NetworkTarget.MAINNET, identity, entropySource, storage, save = async () => false,
    concurrency = ChunkFiller.CONCURRENCY, pacer = null, knownHoles = null, saveConcurrency = 4, checkProofs = true, placeProofs = true, batchSize = ChunkFiller.BATCH_SIZE, batchesAhead = 4, footprintsAtOnce = 1, entropyCacheEntries = 32, entropySpill = null, runCollector = null,
    onProgress = () => {}, onSkip = () => {}, onPackProgress = () => {}, onBatchHeld = () => {}, onSaving = () => {}, onProofsUnplaced = () => {},
  }) {
    Object.assign(this, { gateway, network, identity, storage, save, concurrency, pacer, knownHoles, saveConcurrency, checkProofs, placeProofs, batchSize, batchesAhead, footprintsAtOnce, runCollector, onProgress, onSkip, onPackProgress, onBatchHeld, onSaving, onProofsUnplaced });
    this.unplacedReasons = new Set();
    this.collecting = null; // the runCollector while a fill large enough to complete runs uses it
    this.savesInFlight = new Set();
    this.saveError = null;
    this.entropySource = new EntropyCache({ source: entropySource, maxEntries: entropyCacheEntries, spill: entropySpill });
  }

  /**
   * How many batches a fill may save at once: a quarter of `freeBytes` in batches of
   * `batchBytes` (BATCH_SIZE chunks), between `fewest` and `most`. Far from the bucket one
   * upload runs slowly (about 1 MB/s from Korea to B2's us-east, Dec 7), so a few at once
   * held a fill to the bucket's pace with fetching idle; the bucket's own request limits
   * are far above `most`.
   */
  static saveConcurrencyFor(freeBytes, { batchBytes = ChunkFiller.BATCH_SIZE * ConsensusConstants.DATA_CHUNK_SIZE, fewest = 4, most = 32 } = {}) {
    return Math.max(fewest, Math.min(most, Math.floor(freeBytes / 4 / batchBytes)));
  }

  /** Requests at once: enough to hide each request's latency, few enough to be polite. */
  static CONCURRENCY = 6;
  /** Chunks packed and saved together (32 MiB), so a long fetch never holds it all in memory. */
  static BATCH_SIZE = 128;

  /**
   * The positions to fetch in a partition: chunks at one bucket position in successive
   * sectors share all 32 entropies, so the run starts at a random bucket of the first
   * sector (`randomFraction` in [0, 1)) and walks sectors before buckets. With a
   * runCollector the start is a run's first bucket, so runs complete as positions pass.
   */
  positions(partitionNumber, partitionUpperBound, randomFraction) {
    const partitionStart = BigInt(partitionNumber) * ConsensusConstants.PARTITION_SIZE;
    const step = (this.runCollector?.runBuckets ?? 1) * ConsensusConstants.DATA_CHUNK_SIZE;
    const firstByte = partitionStart + BigInt(Math.floor(randomFraction * Number(ConsensusConstants.entropySectorSize) / step) * step);
    const positions = this.network.chunkPositions(partitionStart, Replica29Layout.entropySharingPositions(firstByte, partitionUpperBound, { footprintsAtOnce: this.footprintsAtOnce }), ConsensusConstants.DATA_CHUNK_SIZE);
    return ChunkFiller.notHeld(positions, this.storage, this.knownHoles);
  }

  /**
   * `positions` without those whose chunk `storage` holds already, so a fill run again adds
   * chunks rather than fetching the same ones, nor those `holes` knows no source has.
   */
  static *notHeld(positions, storage, holes = null) {
    for (const weaveByte of positions) if (storage.keyForByte(weaveByte) === null && !holes?.has(weaveByte)) yield weaveByte;
  }

  /**
   * Fetches, packs and holds up to `wanted` chunks of `partitionNumber`. Each batch is
   * packed while the next is fetched (packing runs in RandomX, so requests keep going);
   * one batch packs at a time. `signal` stops it early: requests in flight finish and what
   * arrived is packed. Resolves { held, aborted, lastProgress }.
   */
  async fill({ partitionNumber, partitionUpperBound, wanted, signal = new AbortController().signal, randomFraction = Math.random() }) {
    // Too small a fill completes no run: its batches are saved as they come instead of all at the end.
    this.collecting = this.runCollector?.completesRuns(wanted) ? this.runCollector : null;
    const fetcher = this.fetcher = new ChunkFetcher({ gateway: this.gateway, concurrency: this.concurrency, ...(this.pacer ? { pacer: this.pacer } : {}) }); // kept for reports (fetcher.waits)
    let held = 0;
    let lastProgress = null;
    const batches = fetcher.batches(this.positions(partitionNumber, partitionUpperBound, randomFraction), {
      wanted, batchSize: this.batchSize, signal,
      onProgress: (progress) => {
        lastProgress = progress;
        this.onProgress(progress, held);
      },
      onSkip: this.onSkip,
    });
    // Fetching runs ahead of packing by up to `batchesAhead` batches: the fetcher starts no
    // requests while its batches wait to be taken, and taking them only after each was packed
    // and its save queued left it idle for much of a fill (Dec 8, NetworkLog: often nothing
    // in flight while the pacer allowed 31).
    const waitingBatches = [];
    let fetchingDone = false;
    let fetchingError = null;
    let wakePacking = null;
    let wakeFetching = null;
    const fetching = (async () => {
      try {
        for await (const batch of batches) {
          while (waitingBatches.length >= this.batchesAhead) await new Promise((resolve) => { wakeFetching = resolve; });
          waitingBatches.push(batch);
          wakePacking?.();
        }
      } catch (error) {
        fetchingError = error;
      } finally {
        fetchingDone = true;
        wakePacking?.();
      }
    })();
    for (;;) {
      if (!waitingBatches.length) {
        if (fetchingDone) break;
        await new Promise((resolve) => { wakePacking = resolve; });
        continue;
      }
      const batch = waitingBatches.shift();
      wakeFetching?.();
      await this.packAndHold(batch, { waitForSave: false, checkProofs: this.checkProofs });
      held += batch.length;
      if (lastProgress) this.onProgress(lastProgress, held);
    }
    await fetching;
    if (fetchingError) throw fetchingError;
    await this.drainSaves();
    if (this.collecting) {
      // Chunks still waiting for whole runs go now; in the fill's spread-out order that is most of
      // them, and can take minutes, so it is announced (onSaving({ chunks, bytes })) and timed.
      const waiting = await this.collecting.flush();
      const started = performance.now();
      this.onSaving({ chunks: waiting.length, bytes: waiting.length * ConsensusConstants.DATA_CHUNK_SIZE });
      await this.saveEntries(waiting);
      this.onSaving({ chunks: waiting.length, bytes: waiting.length * ConsensusConstants.DATA_CHUNK_SIZE, seconds: (performance.now() - started) / 1000 });
    }
    return { held, aborted: signal.aborted, lastProgress };
  }

  /** The gateway's block index for placing proofs, or null (not asked for, or unreadable: said through onProofsUnplaced). */
  async placingIndex() {
    // Once the index failed to answer, it is not asked again: every chunk would wait out its sources' timeouts.
    if (!this.placeProofs || !this.gateway.weaveBlockIndex || this.indexFailed) return null;
    try {
      return await this.gateway.weaveBlockIndex();
    } catch (error) {
      this.indexFailed = true;
      return this.noteUnplaced(error);
    }
  }

  /** Says once per reason why proofs were checked against themselves only; answers undefined. */
  noteUnplaced(error) {
    const reason = error.message.split('\n')[0];
    if (this.unplacedReasons.has(reason)) return undefined;
    this.unplacedReasons.add(reason);
    this.onProofsUnplaced(error);
    return undefined;
  }

  /** Packs fetched chunks ({ bytes, endOffset }) for the identity, holds them and saves them. */
  /**
   * Packs `chunks`, holds them, and saves them; by default resolves once saved. A fill
   * passes `waitForSave: false` so the next batch packs while this one uploads (queueSave),
   * and `checkProofs` (this.checkProofs) for fetched chunks; a caller with chunks from a
   * known block (a sample's own) leaves it off.
   */
  async packAndHold(chunks, { waitForSave = true, checkProofs = false } = {}) {
    const started = performance.now();
    // Chunks a node sent in its own replica 2.9 packing are unpacked first; any other packing is skipped (it cannot be undone here).
    const unpacked = await ChunkPacker.unpacked(chunks, this.entropySource);
    const unpackedAt = performance.now();
    unpacked.forEach((chunk, index) => { if (!chunk) this.onSkip(chunks[index].endOffset - 1n, new Error(`sent in a packing this cannot undo: ${chunks[index].packing}`)); });
    // A chunk that disagrees with its own proofs (garbage, truncated, unpacked wrongly) is skipped, not packed and kept.
    // One at a time: the first finds its block and loads the index around it, so the rest are found without asking.
    const blockIndex = checkProofs ? await this.placingIndex() : null;
    const checked = [];
    for (const chunk of unpacked) {
      if (!chunk) continue;
      // The byte asked for (which the chunk holds), else its stored end's last byte.
      const byte = chunk.weaveByte ?? chunk.endOffset - 1n;
      const bounds = blockIndex && !this.indexFailed ? await blockIndex.boundsForByte(byte).catch((error) => { this.indexFailed = true; return this.noteUnplaced(error); }) : null;
      if (blockIndex && !this.indexFailed && bounds === null) this.noteUnplaced(new Error(`a chunk is newer than the block index's tip`));
      const problem = checkProofs ? ChunkProof.check({ unpacked: chunk.bytes, txPath: chunk.txPath, dataPath: chunk.dataPath, bounds: bounds ?? null, byte }).problem : null;
      if (problem) this.onSkip(byte, new Error(`refused: ${problem}`));
      else checked.push(chunk);
    }
    chunks = checked;
    if (!chunks.length) return;
    const checkedAt = performance.now();
    const packed = await new ChunkPacker(this.identity, this.entropySource).packChunks(chunks, this.onPackProgress);
    const entries = packed.map((packedChunk, index) => [chunks[index].endOffset, packedChunk]);
    for (const [endOffset, packedChunk] of entries) this.storage.add(endOffset, packedChunk);
    const heldAt = performance.now();
    // Where the time went: unpacking (the nodes' packings), checking proofs (hashing, and the block index), packing for us.
    const phases = { unpack: (unpackedAt - started) / 1000, check: (checkedAt - unpackedAt) / 1000, pack: (heldAt - checkedAt) / 1000 };
    this.onBatchHeld({ count: chunks.length, seconds: (heldAt - started) / 1000, phases });
    // With a runCollector, chunks wait until their run is whole, then save as one object.
    await this.queueSave(this.collecting ? await this.collecting.add(entries) : entries);
    if (waitForSave) await this.drainSaves();
  }

  /**
   * Saves `entries` without holding up the next batch's packing, at most `saveConcurrency`
   * saves at once (waiting for one to finish past that): a bucket answering at a few MB/s a
   * request took ~10 s for each 32 MiB batch, which packing used to wait for. A failed save
   * is thrown by the next queueSave or drainSaves.
   */
  async queueSave(entries) {
    if (this.saveError) throw this.saveError;
    while (this.savesInFlight.size >= this.saveConcurrency) await Promise.race(this.savesInFlight);
    const saving = this.saveEntries(entries).catch((error) => { this.saveError ??= error; })
      .finally(() => this.savesInFlight.delete(saving));
    this.savesInFlight.add(saving);
  }

  /** Waits for every queued save; throws the first that failed. */
  async drainSaves() {
    await Promise.all(this.savesInFlight);
    if (this.saveError) throw this.saveError;
  }

  async saveEntries(entries) {
    if (entries.length && (await this.save(entries))) this.storage.markReloadable(entries.map(([endOffset]) => endOffset));
  }
}
