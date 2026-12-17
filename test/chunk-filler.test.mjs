// test/chunk-filler.test.mjs — ChunkFiller with a stand-in gateway (instant answers, some
// chunks missing) and all-zero entropy: it holds the chunks wanted in the partition, saves
// each batch and lets saved chunks leave memory, and stops early when told; machines on different
// slices fill disjoint chunks, and with a RunCollector each chunk is saved once.
// Run: node test/chunk-filler.test.mjs
import { ChunkAnswer } from '../src/blocks/chunk-answer.js';
import { Bytes } from '../src/core/bytes.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { MiningIdentity } from '../src/mining/identity.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { ChunkFiller } from '../src/network/chunk-filler.js';
import { RunCollector } from '../src/storage/run-collector.js';
import { TestCase } from './test-case.mjs';
import { MerklePath } from '../src/blocks/merkle-path.js';
import { DataMerkle } from '../src/wallet/transaction.js';
import { Sha256 } from '../src/core/sha256.js';

// The stand-in chunks here carry no Merkle proofs, so the fillers run with checkProofs off;
// the last case checks proofs with real-format ones (test/chunk-proof.test.mjs covers ChunkProof).
class ChunkFillerTest extends TestCase {
  /**
   * One shared all-zero entropy: this test checks fetching, holding and saving, not
   * packing (test/randomx-against-block.test.mjs checks that), and computing even the
   * stand-in's 32 entropies of 8 MiB per batch took seconds.
   */
  static ZERO_ENTROPY = { isStub: true, entropy: async () => ChunkFillerTest.zeros };

  /** A zero entropy source that counts the entropies it computes. */
  static countingEntropy() {
    return { isStub: true, computed: 0, async entropy() { this.computed++; return ChunkFillerTest.zeros; } };
  }
  static zeros = new Uint8Array(ConsensusConstants.REPLICA_2_9_ENTROPY_SIZE);

  /** Answers every chunk at once except those whose bucket number is a multiple of 5. */
  static gateway() {
    return {
      chunk: async (endOffset) => {
        const bucket = (endOffset - 1n) / BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
        if (bucket % 5n === 0n) throw new Error('HTTP 404');
        return ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE).fill(Number(bucket % 251n))) });
      },
    };
  }

  static filler({ storage, saved, onSkip = () => {}, entropySource = ChunkFillerTest.ZERO_ENTROPY, entropyCacheEntries = 32 }) {
    return new ChunkFiller({ checkProofs: false,
      gateway: ChunkFillerTest.gateway(), identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'),
      entropySource, entropyCacheEntries, storage, batchSize: 8,
      save: async (entries) => { saved.push(entries.length); return true; },
      onSkip,
    });
  }

  async run() {
    const partitionNumber = 20;
    const partitionUpperBound = 100n * ConsensusConstants.PARTITION_SIZE;
    const storage = new HeldStorage({ loadChunk: async () => null, residentLimit: 4 });
    const saved = [];
    let skipped = 0;
    const outcome = await ChunkFillerTest.filler({ storage, saved, onSkip: () => skipped++ }).fill({ partitionNumber, partitionUpperBound, wanted: 20, randomFraction: 0.25 });
    this.report('holds the 20 chunks wanted', outcome.held === 20 && storage.chunkCount === 20 && storage.bytesInPartition(partitionNumber) === 20 * ConsensusConstants.DATA_CHUNK_SIZE, `${outcome.held} held, ${storage.chunkCount} in storage`);
    this.report('saves in batches of 8, then the rest', saved.join() === '8,8,4', saved.join());
    this.report('skips chunks no source has', skipped > 0, `${skipped} skipped`);
    this.report('saved chunks leave memory beyond the limit', storage.residentCount <= 4, `${storage.residentCount} in memory`);
    this.report('every chunk is in the partition', [...storage.heldEndsInPartition(partitionNumber)].length === 20);

    const stopper = new AbortController();
    stopper.abort();
    const stopped = await ChunkFillerTest.filler({ storage: new HeldStorage(), saved: [] }).fill({ partitionNumber, partitionUpperBound, wanted: 20, signal: stopper.signal });
    this.report('a stopped fill holds nothing more and says it stopped', stopped.aborted && stopped.held === 0);
    // Five batches of 8 from one position set: they share the same 32 entropies.
    const cachedSource = ChunkFillerTest.countingEntropy();
    await ChunkFillerTest.filler({ storage: new HeldStorage(), saved: [], entropySource: cachedSource }).fill({ partitionNumber, partitionUpperBound, wanted: 40, randomFraction: 0.5 });
    const uncachedSource = ChunkFillerTest.countingEntropy();
    await ChunkFillerTest.filler({ storage: new HeldStorage(), saved: [], entropySource: uncachedSource, entropyCacheEntries: 0 }).fill({ partitionNumber, partitionUpperBound, wanted: 40, randomFraction: 0.5 });
    this.report('kept between batches, a position set\'s 32 entropies are computed once, not once a batch', cachedSource.computed === 32 && uncachedSource.computed === 160, `${cachedSource.computed} computed with the cache, ${uncachedSource.computed} without`);
    // Machines given different slices (SliceClaims: slice n of N starts at n / N) fill disjoint chunks,
    // and with a RunCollector every chunk is saved once, whole runs or flushed at the end.
    const ends = [];
    const savedCounts = [];
    const savingNotes = [];
    for (const fraction of [0, 0.5]) {
      const sliceStorage = new HeldStorage({ loadChunk: async () => null });
      const sliceSaved = [];
      const filler = new ChunkFiller({ checkProofs: false,
        gateway: { chunk: async (endOffset) => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE).fill(Number(endOffset % 251n))) }) },
        identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: sliceStorage, batchSize: 8,
        runCollector: new RunCollector({ runBuckets: 4, maxHeldChunks: 64 }),
        save: async (entries) => { sliceSaved.push(...entries.map(([end]) => String(end))); return true; },
        onSaving: (note) => savingNotes.push(note),
      });
      await filler.fill({ partitionNumber, partitionUpperBound, wanted: 30, randomFraction: fraction });
      ends.push(new Set(sliceStorage.heldEndsInPartition(partitionNumber)));
      savedCounts.push([sliceSaved.length, new Set(sliceSaved).size]);
    }
    this.report('two slices fill disjoint chunks', ends[0].size === 30 && ends[1].size === 30 && [...ends[0]].every((end) => !ends[1].has(end)));
    // 30 chunks complete no run of 4 positions × 1024 sectors, so nothing is held back for the end.
    this.report('a fill too small to complete a run saves each batch as it goes, holding nothing back for the end', savingNotes.length === 0, JSON.stringify(savingNotes));
    // A fill large enough to complete runs holds chunks back, then announces and times saving the rest at its end.
    const bigNotes = [];
    const alwaysRuns = Object.assign(new RunCollector({ runBuckets: 4, maxHeldChunks: 64 }), { completesRuns: () => true });
    await new ChunkFiller({ checkProofs: false,
      gateway: { chunk: async () => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE)) }) },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 8,
      runCollector: alwaysRuns, save: async () => true, onSaving: (note) => bigNotes.push(note),
    }).fill({ partitionNumber, partitionUpperBound, wanted: 30, randomFraction: 0 });
    this.report('a fill that holds chunks for runs announces saving the rest at its end, then says how long it took', bigNotes.length === 2 && bigNotes[0].chunks === 30 && bigNotes[0].seconds === undefined && bigNotes[1].seconds >= 0, JSON.stringify(bigNotes));
    // A source that works on several entropies at once is kept busy through the filler's cache.
    let inFlight = 0;
    let mostInFlight = 0;
    const parallelSource = { isStub: true, parallelism: 4, entropy: async () => {
      mostInFlight = Math.max(mostInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return ChunkFillerTest.zeros;
    } };
    await new ChunkFiller({ checkProofs: false,
      gateway: { chunk: async () => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE)) }) },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: parallelSource, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 8,
    }).fill({ partitionNumber, partitionUpperBound, wanted: 8, randomFraction: 0 });
    this.report('packing keeps a parallel entropy source busy through the filler\'s cache', mostInFlight === 4, `at most ${mostInFlight} at once`);
    // Saving runs beside packing: with slow saves, the next batch packs before the last is saved.
    const order = [];
    const slowSave = new ChunkFiller({ checkProofs: false,
      gateway: { chunk: async () => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE)) }) },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 8,
      save: async () => { order.push('save started'); await new Promise((resolve) => setTimeout(resolve, 30)); order.push('save done'); return true; },
      onBatchHeld: () => order.push('packed'),
    });
    await slowSave.fill({ partitionNumber, partitionUpperBound, wanted: 24, randomFraction: 0 });
    this.report('the next batch packs while the last uploads, and every save finishes before the fill does', order.indexOf('packed', 1) < order.indexOf('save done') && order.filter((step) => step === 'save done').length === 3 && order.at(-1) === 'save done', order.join(', '));
    let failed = null;
    await new ChunkFiller({ checkProofs: false,
      gateway: { chunk: async () => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE)) }) },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 8,
      save: async () => { throw new Error('bucket refused'); },
    }).fill({ partitionNumber, partitionUpperBound, wanted: 8, randomFraction: 0 }).catch((error) => { failed = error.message; });
    this.report('a failed save still fails the fill, with its reason', failed === 'bucket refused', failed);
    // With proofs checked, a chunk agreeing with its proofs is kept and one that does not is skipped, with the reason.
    const good = new Uint8Array(1000).fill(9);
    const dataLeaf = Bytes.concat(Sha256.hash(good), DataMerkle.offsetBytes(good.length));
    const txLeaf = Bytes.concat(MerklePath.nodeId(dataLeaf.subarray(0, 32), dataLeaf.subarray(32)), DataMerkle.offsetBytes(good.length));
    let served = 0;
    const proofSkips = [];
    const checkedSaves = [];
    await new ChunkFiller({
      // Every other chunk is changed after its proofs were made.
      gateway: { chunk: async () => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(served++ % 2 ? new Uint8Array(1000).fill(8) : good), tx_path: Bytes.toBase64Url(txLeaf), data_path: Bytes.toBase64Url(dataLeaf) }) },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 8,
      save: async (entries) => { checkedSaves.push(...entries); return true; }, onSkip: (weaveByte, error) => proofSkips.push(error.message),
    }).fill({ partitionNumber, partitionUpperBound, wanted: 8, randomFraction: 0 });
    this.report('with proofs checked, chunks that disagree with their proofs are skipped with the reason, the rest kept', checkedSaves.length === 4 && proofSkips.length === 4 && proofSkips.every((reason) => /refused: its bytes are not the chunk/.test(reason)), `${checkedSaves.length} kept, skipped: ${proofSkips[0]}`);
    // Placed: each chunk's tx_path must start from its block's tx_root. Blocks vouch for every other chunk; the rest carry self-consistent, forged proofs.
    const txRoot = MerklePath.nodeId(txLeaf.subarray(0, 32), txLeaf.subarray(32));
    const forgedRoot = new Uint8Array(32).fill(1);
    let placedServed = 0;
    const placedSkips = [];
    const placedSaves = [];
    const vouched = new Set();
    await new ChunkFiller({
      gateway: {
        chunk: async (endOffset) => { if (placedServed++ % 2 === 0) vouched.add(endOffset - 1n); return ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(good), tx_path: Bytes.toBase64Url(txLeaf), data_path: Bytes.toBase64Url(dataLeaf) }); },
        // Each chunk's block holds just it: 1000 bytes from the chunk's last byte.
        weaveBlockIndex: async () => ({ boundsForByte: async (byte) => ({ start: byte, end: byte + 1000n, txRoot: vouched.has(byte) ? txRoot : forgedRoot }) }),
      },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 8,
      save: async (entries) => { placedSaves.push(...entries); return true; }, onSkip: (weaveByte, error) => placedSkips.push(error.message),
    }).fill({ partitionNumber, partitionUpperBound, wanted: 8, randomFraction: 0 });
    this.report('placed, chunks whose tx_path does not start from their block\'s tx_root are refused', placedSaves.length === 4 && placedSkips.length === 4 && placedSkips.every((reason) => /refused: tx_path/.test(reason)), `${placedSaves.length} kept, skipped: ${placedSkips[0]}`);
    const unplaced = [];
    const unreadableSaves = [];
    let indexAsked = 0;
    await new ChunkFiller({
      gateway: {
        chunk: async () => ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(good), tx_path: Bytes.toBase64Url(txLeaf), data_path: Bytes.toBase64Url(dataLeaf) }),
        weaveBlockIndex: async () => { indexAsked++; throw new Error('GET /block_index2: HTTP 404'); },
      },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: new HeldStorage({ loadChunk: async () => null }), batchSize: 4,
      save: async (entries) => { unreadableSaves.push(...entries); return true; }, onProofsUnplaced: (error) => unplaced.push(error.message),
    }).fill({ partitionNumber, partitionUpperBound, wanted: 8, randomFraction: 0 });
    this.report('with the block index unreadable, chunks are checked against their own proofs and the reason said once', unreadableSaves.length === 8 && unplaced.length === 1 && /block_index2/.test(unplaced[0]) && indexAsked === 1, `${unreadableSaves.length} kept, ${unplaced.length} note(s), index asked ${indexAsked} time(s): ${unplaced[0]}`);
    const collector = new RunCollector({ runBuckets: 64 });
    this.report('runs complete only in fills of a run\'s positions in every sector (64 × 1024 chunks)', !collector.completesRuns(4000) && !collector.completesRuns(65_535) && collector.completesRuns(65_536));
    this.report('with a RunCollector, every chunk of a slice is saved once', savedCounts.every(([count, distinct]) => count === 30 && distinct === 30), JSON.stringify(savedCounts));
    // Run again over the same storage, a fill adds chunks rather than fetching the ones held.
    const again = new HeldStorage({ loadChunk: async () => null });
    const fetchedEnds = [];
    const refiller = () => new ChunkFiller({ checkProofs: false,
      gateway: { chunk: async (endOffset) => { fetchedEnds.push(endOffset); return ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE)) }); } },
      identity: MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4'), entropySource: ChunkFillerTest.ZERO_ENTROPY, storage: again, batchSize: 8,
    });
    await refiller().fill({ partitionNumber, partitionUpperBound, wanted: 10, randomFraction: 0 });
    const firstRun = new Set(fetchedEnds.map(String));
    fetchedEnds.length = 0;
    await refiller().fill({ partitionNumber, partitionUpperBound, wanted: 10, randomFraction: 0 });
    this.report('a fill run again from the same start skips the chunks it holds', [...again.heldEndsInPartition(partitionNumber)].length === 20 && fetchedEnds.every((end) => !firstRun.has(String(end))), `${[...again.heldEndsInPartition(partitionNumber)].length} held, ${fetchedEnds.length} fetched, all new`);
    const fromMemory = [14e9, 1.4e9, 0.2e9].map((free) => ChunkFiller.saveConcurrencyFor(free));
    this.report('saves at once follow free memory, within bounds', fromMemory.join() === '32,10,4', fromMemory.join());
    // Fetching runs ahead while a batch packs: with packing slow, requests for later batches are made before the first is held.
    const timeline = [];
    const slowEntropy = { isStub: true, entropy: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return ChunkFillerTest.zeros; } };
    const ahead = ChunkFillerTest.filler({ storage: new HeldStorage({ loadChunk: async () => null }), saved: [], entropySource: slowEntropy, entropyCacheEntries: 0 });
    const asks = ahead.gateway.chunk.bind(ahead.gateway);
    ahead.gateway.chunk = (offset) => { timeline.push('ask'); return asks(offset); };
    ahead.onBatchHeld = () => timeline.push('held');
    await ahead.fill({ partitionNumber: 20, partitionUpperBound: 100n * ConsensusConstants.PARTITION_SIZE, wanted: 64, randomFraction: 0 });
    const asksBeforeFirstHeld = timeline.indexOf('held');
    // The first batch, then up to batchesAhead (4) more waiting, while it packs: over 40 asks; taking each batch only once packed allowed about two batches.
    this.report('fetching runs ahead of packing', asksBeforeFirstHeld >= 40, `${asksBeforeFirstHeld} requests before the first batch was held`);
    this.finish();
  }
}

await new ChunkFillerTest().run();
