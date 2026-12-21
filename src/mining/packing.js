// src/mining/packing.js — Replica 2.9 packing: where chunks and entropies sit, and XOR-packing chunks.
// Part of the library split from the original src/mining/; see README.md "Layout".
import { Bytes } from '../core/bytes.js';
import { MiningIdentity } from './identity.js';
import { ConsensusConstants } from '../core/constants.js';
import { Sha256 } from '../core/sha256.js';

export class Replica29Layout {
  /**
   * Where each stored sub-chunk's mask comes from (src/ar_replica_2_9.erl). The data is
   * cut into 256 KiB buckets; a partition is cut into 1024 sectors of ~3.5 GB. Within a
   * sector every chunk gets distinct entropies; the sector number picks which 8 KiB
   * slice of each 8 MiB entropy a chunk uses.
   */
  static paddedEndOffset(absoluteEndOffset) {
    const threshold = ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD;
    if (absoluteEndOffset <= threshold) return absoluteEndOffset;
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    return threshold + ((absoluteEndOffset - threshold - 1n) / chunkSize + 1n) * chunkSize;
  }

  static bucketStart(absoluteEndOffset) {
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    let pickOffset = Replica29Layout.paddedEndOffset(absoluteEndOffset) - chunkSize;
    if (pickOffset < 0n) pickOffset = 0n;
    return pickOffset - (pickOffset % chunkSize);
  }

  static entropyPartition(absoluteEndOffset) {
    return Replica29Layout.bucketStart(absoluteEndOffset) / ConsensusConstants.PARTITION_SIZE;
  }

  static partitionOffset(absoluteEndOffset) {
    return Replica29Layout.bucketStart(absoluteEndOffset)
      - Replica29Layout.entropyPartition(absoluteEndOffset) * ConsensusConstants.PARTITION_SIZE;
  }

  static entropyIndex(absoluteEndOffset, subChunkStartOffset) {
    const chunkBucket = (Replica29Layout.partitionOffset(absoluteEndOffset) % ConsensusConstants.entropySectorSize)
      / BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    return chunkBucket * BigInt(ConsensusConstants.SUB_CHUNK_COUNT) + BigInt(subChunkStartOffset / ConsensusConstants.SUB_CHUNK_SIZE);
  }

  static sliceIndex(absoluteEndOffset) {
    return Number((Replica29Layout.partitionOffset(absoluteEndOffset) / ConsensusConstants.entropySectorSize)
      % BigInt(ConsensusConstants.subChunksPerEntropy));
  }

  /** arweave_lib_replica_2_9:get_entropy_key/3 (formerly ar_replica_2_9) — the seed of one 8 MiB entropy. */
  static entropyKey(addressBytes, absoluteEndOffset, subChunkStartOffset) {
    return Sha256.hash(
      Bytes.fromBigInt(Replica29Layout.entropyPartition(absoluteEndOffset), 32),
      Bytes.fromBigInt(Replica29Layout.entropyIndex(absoluteEndOffset, subChunkStartOffset), 32),
      addressBytes,
    );
  }

  /**
   * Where a chunk sits in the node's footprint record (arweave_lib_footprint.erl): its
   * entropy `partition`, its `footprint` (the bucket position within a sector, shared by
   * the 1024 chunks at that position in every sector, which share their entropies), and its
   * `position` in the footprint (its sector). Numbers, for building request paths.
   */
  static footprintLocation(absoluteEndOffset) {
    // The node counts from the partition's start in whole chunks below the padded end (get_footprint_offset),
    // not from the absolute bucket grid partitionOffset() uses: the partition size is not a whole number of chunks.
    const partition = Replica29Layout.entropyPartition(absoluteEndOffset);
    const chunkIndex = (Replica29Layout.paddedEndOffset(absoluteEndOffset) - partition * ConsensusConstants.PARTITION_SIZE) / BigInt(ConsensusConstants.DATA_CHUNK_SIZE) - 1n;
    const footprintsPerPartition = ConsensusConstants.REPLICA_2_9_ENTROPY_COUNT / BigInt(ConsensusConstants.SUB_CHUNK_COUNT);
    return {
      partition: Number(partition),
      footprint: Number(chunkIndex % footprintsPerPartition),
      position: Number(chunkIndex / footprintsPerPartition),
    };
  }

  /**
   * The positions (sectors) of `footprint` in `partition` that a node's GET
   * /footprints/{partition}/{footprint} answer lists: its intervals are footprint record
   * offsets, ["start", "end"] with start excluded and end included, numbered
   * partition * chunksPerPartition + footprint * 1024 + position + 1. Positions outside
   * the footprint are ignored.
   */
  static footprintPositions(intervals, partition, footprint) {
    const footprintSize = BigInt(ConsensusConstants.subChunksPerEntropy);
    // A partition's chunks padded up to whole footprints (get_chunks_per_partition).
    const chunksPerPartition = (ConsensusConstants.PARTITION_SIZE + BigInt(ConsensusConstants.DATA_CHUNK_SIZE) * footprintSize - 1n)
      / (BigInt(ConsensusConstants.DATA_CHUNK_SIZE) * footprintSize) * footprintSize;
    const firstOffset = BigInt(partition) * chunksPerPartition + BigInt(footprint) * footprintSize + 1n;
    const positions = new Set();
    const lastOffset = firstOffset + footprintSize - 1n;
    for (const [start, end] of intervals) {
      // Clamped to the footprint first: an interval can be far wider (a node may answer with one interval for a whole range).
      const from = BigInt(start) + 1n > firstOffset ? BigInt(start) + 1n : firstOffset;
      const to = BigInt(end) < lastOffset ? BigInt(end) : lastOffset;
      for (let recordOffset = from; recordOffset <= to; recordOffset++) positions.add(Number(recordOffset - firstOffset));
    }
    return positions;
  }

  /**
   * Weave bytes, one per sector, whose chunks all sit at the same bucket position as the
   * chunk holding `firstByte`. Such chunks share all 32 of their entropies, so packing
   * `count` of them costs the same 32 entropies as packing one (up to 1024 per partition).
   */
  static entropySharingBytes(firstByte, count, weaveUpperBound) {
    const bytes = [];
    for (const byte of Replica29Layout.entropySharingPositions(firstByte, weaveUpperBound)) {
      if (bytes.length >= count) break;
      bytes.push(byte);
    }
    return bytes;
  }

  /**
   * Every position in `firstByte`'s partition, ordered so that each run of up to 1,024
   * shares one set of entropies: the same bucket in each sector, then the next bucket.
   * Packing in this order needs 32 entropies per run instead of 32 per chunk.
   *
   * `footprintsAtOnce` walks that many consecutive buckets (each its own footprint) side by
   * side, sector by sector: a fill then works on that many footprints at once, and each can
   * be served by a different node while unpacking still costs one node packing per
   * footprint. One at a time sent a whole 12,000-chunk fill to one node, which capped it
   * (Dec 21: 11,720 of 12,000 from one source). Runs stay whole when it divides their length.
   */
  static *entropySharingPositions(firstByte, weaveUpperBound, { footprintsAtOnce = 1 } = {}) {
    const sectorSize = ConsensusConstants.entropySectorSize;
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const partitionStart = (firstByte / ConsensusConstants.PARTITION_SIZE) * ConsensusConstants.PARTITION_SIZE;
    const partitionEnd = partitionStart + ConsensusConstants.PARTITION_SIZE;
    const limit = partitionEnd < weaveUpperBound ? partitionEnd : weaveUpperBound;
    const firstOffsetInSector = (firstByte - partitionStart) % sectorSize;
    const groupStride = chunkSize * BigInt(footprintsAtOnce);
    for (let groupOffset = firstOffsetInSector; groupOffset < sectorSize; groupOffset += groupStride) {
      // The group's bucket offsets: up to footprintsAtOnce consecutive buckets, none past the sector's end.
      const bucketOffsets = [];
      for (let offset = groupOffset; offset < groupOffset + groupStride && offset < sectorSize; offset += chunkSize) bucketOffsets.push(offset);
      for (let sectorStart = partitionStart; sectorStart + bucketOffsets[0] < limit; sectorStart += sectorSize) {
        for (const bucketOffset of bucketOffsets) if (sectorStart + bucketOffset < limit) yield sectorStart + bucketOffset;
      }
    }
  }

  /**
   * The end offset a chunk's entropy is worked out from (ar_poa:validate3 takes the chunk's
   * absolute end): GET /chunk's `absolute_end_offset` when it has one, else the end of the
   * bucket holding `weaveByte`. The two agree above the strict data split threshold, where
   * chunks fill whole buckets; below it chunks have their own sizes and borders, so only the
   * chunk's real end is right there.
   */
  static chunkEndOffset(absoluteEndOffset, weaveByte) {
    if (absoluteEndOffset !== null && absoluteEndOffset !== undefined) return BigInt(absoluteEndOffset);
    return Replica29Layout.bucketEndOffsetForByte(weaveByte);
  }

  /**
   * The end offset a held chunk is filed and packed under: above the strict data split
   * threshold the end of the bucket holding `weaveByte` (the chunk's own bucket, and the
   * key earlier saves used); below it the chunk's own end, from GET /chunk's
   * `absolute_end_offset`, since chunks there have their own borders. Both give the
   * entropy ar_poa expects.
   */
  static storedEndOffset(absoluteEndOffset, weaveByte) {
    if (weaveByte >= ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD) return Replica29Layout.bucketEndOffsetForByte(weaveByte);
    return Replica29Layout.chunkEndOffset(absoluteEndOffset, weaveByte);
  }

  /**
   * The first partition lying wholly above the strict data split threshold, where every
   * chunk fills one bucket. Below it a recall byte's chunk has its own borders, which held
   * storage finds by the chunk's end (HeldStorage.keyForByte); not yet seen in a mainnet block.
   */
  static firstBucketAlignedPartition() {
    const partitionSize = ConsensusConstants.PARTITION_SIZE;
    return Number((ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD + partitionSize - 1n) / partitionSize);
  }

  /** The end offset of the 256 KiB bucket holding `weaveByte` (above the split threshold). */
  static bucketEndOffsetForByte(weaveByte) {
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const threshold = ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD;
    if (weaveByte < threshold) return weaveByte + 1n; // Approximation: older data is not bucket-aligned.
    return threshold + ((weaveByte - threshold) / chunkSize + 1n) * chunkSize;
  }
}

export class StubEntropySource {
  /**
   * STUB — not consensus-compatible; for browsers that cannot allocate the 512 MiB RandomX
   * cache. Real entropy is RandomxSquaredEntropySource (src/mining/randomx.js). This stand-in
   * fills the 8 MiB entropy from an xorshift128 generator (a fast non-cryptographic
   * pseudo-random sequence) seeded with SHA-256 of the key: quick, deterministic, and
   * worthless for real mining. Same interface: entropyKey -> Promise<8 MiB entropy>.
   */
  isStub = true;

  async entropy(entropyKey) {
    const seed = new Uint32Array(Sha256.hash(entropyKey).buffer, 0, 4);
    // x, y, z, w (the state) and t (a temporary) are named as in Marsaglia's xorshift paper (2003).
    let [x, y, z, w] = seed.length === 4 && seed.some(Boolean) ? seed : [1, 2, 3, 4];
    const words = new Uint32Array(ConsensusConstants.REPLICA_2_9_ENTROPY_SIZE / 4);
    for (let index = 0; index < words.length; index++) {
      const t = x ^ (x << 11);
      x = y; y = z; z = w;
      w = (w ^ (w >>> 19) ^ t ^ (t >>> 8)) >>> 0;
      words[index] = w;
    }
    return new Uint8Array(words.buffer);
  }
}

export class ChunkPacker {
  /**
   * `chunks` ({ bytes, endOffset, packing }) with every replica 2.9 one unpacked: a node
   * stores chunks packed for its own address and, asked with `x-packing: any`, serves them
   * so (`packing` "replica_2_9_<address>"), not unpacked (docs/ARWEAVE-DATA-RECORDS.md).
   * XOR with that address's entropies undoes it, giving the chunk padded with zeros, as
   * packing pads it. Unpacked chunks pass as they are; any other packing (spora_2_6, ...)
   * cannot be undone here and comes back as null, for the caller to skip.
   */
  static async unpacked(chunks, entropySource) {
    const result = chunks.map((chunk) => (!chunk.packing || chunk.packing === 'unpacked' ? chunk : null));
    const byAddress = new Map(); // address text -> indexes of chunks packed for it
    chunks.forEach((chunk, index) => {
      const address = chunk.packing?.match(/^replica_2_9_([A-Za-z0-9_-]{43})$/)?.[1];
      if (address) byAddress.set(address, [...(byAddress.get(address) ?? []), index]);
    });
    for (const [address, indexes] of byAddress) {
      const unpacker = new ChunkPacker(MiningIdentity.fromAddress(address), entropySource);
      const bytes = await unpacker.packChunks(indexes.map((index) => chunks[index]));
      indexes.forEach((index, position) => { result[index] = { ...chunks[index], bytes: bytes[position], packing: 'unpacked' }; });
    }
    return result;
  }


  /**
   * Replica 2.9 packing (src/ar_packing_server.erl exor_replica_2_9_chunk): each 8 KiB
   * sub-chunk is XORed with its slice of its own 8 MiB entropy. XOR again to unpack.
   *
   * One entropy serves the same sub-chunk position of the chunk at the same bucket in every
   * one of a partition's 1024 sectors (ar_replica_2_9.erl), so packing a batch groups the
   * chunks by entropy key and computes each entropy once, as many at a time as the
   * entropy source's `parallelism` (1 when it does not say).
   */
  constructor(identity, entropySource) {
    this.identity = identity;
    this.entropySource = entropySource;
  }

  static padChunk(chunkBytes) {
    if (chunkBytes.length === ConsensusConstants.DATA_CHUNK_SIZE) return chunkBytes.slice();
    const padded = new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE);
    padded.set(chunkBytes.subarray(0, ConsensusConstants.DATA_CHUNK_SIZE));
    return padded;
  }

  /**
   * XORs `source` into `target` (equal lengths), four bytes at a time when both start on a
   * 4-byte boundary (fresh chunk buffers do; a pipe's answers may not), else a byte at a time.
   * Every packed byte passes through here on the fill's one main thread.
   */
  static xorInto(target, source) {
    if (target.byteOffset % 4 === 0 && source.byteOffset % 4 === 0 && target.length % 4 === 0) {
      const targetWords = new Uint32Array(target.buffer, target.byteOffset, target.length / 4);
      const sourceWords = new Uint32Array(source.buffer, source.byteOffset, source.length / 4);
      for (let index = 0; index < targetWords.length; index++) targetWords[index] ^= sourceWords[index];
      return;
    }
    for (let index = 0; index < target.length; index++) target[index] ^= source[index];
  }

  /**
   * Pack chunks given as [{ bytes, endOffset }]. Returns one 256 KiB packed buffer per
   * chunk, in order. `onEntropy(done, total)` reports progress per entropy computed.
   */
  async packChunks(chunks, onEntropy = () => {}) {
    const subChunkSize = ConsensusConstants.SUB_CHUNK_SIZE;
    const packed = chunks.map(({ bytes }) => ChunkPacker.padChunk(bytes));

    const jobsByKey = new Map(); // entropy key hex -> { key, uses: [[chunkIndex, subChunkIndex]] }
    chunks.forEach(({ endOffset }, chunkIndex) => {
      for (let subChunkIndex = 0; subChunkIndex < ConsensusConstants.SUB_CHUNK_COUNT; subChunkIndex++) {
        const key = Replica29Layout.entropyKey(this.identity.addressBytes, endOffset, subChunkIndex * subChunkSize);
        const keyHex = Bytes.toHex(key);
        if (!jobsByKey.has(keyHex)) jobsByKey.set(keyHex, { key, uses: [] });
        jobsByKey.get(keyHex).uses.push([chunkIndex, subChunkIndex]);
      }
    });

    let done = 0;
    const jobs = [...jobsByKey.values()];
    // A source that keeps entropies itself (the native packer) is asked only for the slices used.
    const slicing = Boolean(this.entropySource.slicesNatively);
    const packOne = async ({ key, uses }) => {
      const sliceStarts = uses.map(([chunkIndex]) => Replica29Layout.sliceIndex(chunks[chunkIndex].endOffset) * subChunkSize);
      const material = slicing ? await this.entropySource.entropySlices(key, sliceStarts, subChunkSize) : await this.entropySource.entropy(key);
      uses.forEach(([chunkIndex, subChunkIndex], use) => {
        const sliceStart = slicing ? use * subChunkSize : sliceStarts[use];
        ChunkPacker.xorInto(packed[chunkIndex].subarray(subChunkIndex * subChunkSize, (subChunkIndex + 1) * subChunkSize), material.subarray(sliceStart, sliceStart + subChunkSize));
      });
      onEntropy(++done, jobs.length);
    };
    // As many entropies asked for at once as the source can work on (a RandomxHostPool's
    // threads), each lane taking the next job when its last is done; each 8 MiB entropy is
    // let go once XORed in, so memory stays at a few per lane.
    const lanes = Math.max(1, Math.min(jobs.length, this.entropySource.parallelism ?? 1));
    let nextJob = 0;
    await Promise.all(Array.from({ length: lanes }, async () => {
      while (nextJob < jobs.length) await packOne(jobs[nextJob++]);
    }));
    return packed;
  }

  /**
   * Packed data for one address turned into packed data for another, without the original
   * bytes: packing is an XOR with entropy, so packing again for the old address restores
   * the plain chunk, which is then packed for the new one. `entries` is
   * [[bucketEndOffset, Uint8Array(256 KiB)], ...]; returns the same shape. Costs the
   * entropies of both addresses; chunks at one bucket position share them, so a set
   * fetched together repacks in about a minute.
   */
  static async repackChunks({ entries, fromIdentity, toIdentity, entropySource, onEntropy = () => {} }) {
    const asChunks = (list) => list.map(([endOffset, bytes]) => ({ endOffset, bytes }));
    const plain = await new ChunkPacker(fromIdentity, entropySource).packChunks(asChunks(entries), (done, total) => onEntropy(done, total * 2));
    const offsets = entries.map(([endOffset]) => endOffset);
    const repacked = await new ChunkPacker(toIdentity, entropySource).packChunks(plain.map((bytes, index) => ({ endOffset: offsets[index], bytes })), (done, total) => onEntropy(total + done, total * 2));
    return repacked.map((bytes, index) => [offsets[index], bytes]);
  }

  async packChunk(chunkBytes, endOffset) {
    return (await this.packChunks([{ bytes: chunkBytes, endOffset }]))[0];
  }
}
