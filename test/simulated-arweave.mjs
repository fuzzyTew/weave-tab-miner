// test/simulated-arweave.mjs — a stand-in Arweave network for tests: sources that serve chunks
// after a delay, holes in the weave that no source has, sources that never answer, and sources
// that refuse when crowded; its fetch() goes where ArweaveGateway's fetchImpl does.
import { ChunkAnswer } from '../src/blocks/chunk-answer.js';
import { Bytes } from '../src/core/bytes.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { Replica29Layout } from '../src/mining/packing.js';

export class SimulatedSource {
  /**
   * One source at `url`. `latencyMs` is how long it takes to answer; `hangs` (a fraction)
   * is how often it never answers (the caller's timeout ends the wait); `servesData` whether
   * it has the weave's data at all (a source without answers 404 for everything);
   * `crowdedAbove` the requests in flight past which it answers 429. `holds(endOffset)`
   * narrows which chunks it has (a node stores some partitions or parts of them; default all),
   * and with `footprints` it answers GET /footprints as a node at release 89 or later does.
   */
  constructor({ url, latencyMs = 10, hangs = 0, servesData = true, crowdedAbove = Infinity, holds = () => true, footprints = false }) {
    Object.assign(this, { url, latencyMs, hangs, servesData, crowdedAbove, holds, footprints });
    this.inFlight = 0;
    this.asked = 0;
    this.lacked = 0; // chunk requests it answered 404: asks wasted on it
  }
}

export class SimulatedArweave {
  /**
   * A network of `sources` (SimulatedSource) over a weave where a `holeFraction` of chunk
   * positions hold nothing. Which positions are holes, and which requests hang, follow from
   * `seed`, so a run repeats exactly. `chunkBytes` is the size of each chunk served (real
   * ones are 256 KiB; smaller keeps a test quick, and nothing here reads them).
   */
  constructor({ sources, holeFraction = 0, chunkBytes = 1024, seed = 1 }) {
    Object.assign(this, { sources, holeFraction, chunkBytes });
    this.byUrl = new Map(sources.map((source) => [source.url, source]));
    this.random = SimulatedArweave.seededRandom(seed);
    this.served = 0;
  }

  /** A small fast generator (mulberry32): Math.random cannot be seeded, and runs must repeat. */
  static seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Whether the weave has nothing at `endOffset` (the same answer every time for a position). */
  isHole(endOffset) {
    // Keyed by where the chunk sits, so a request's raw end offset and a footprint's padded one agree.
    const { partition, footprint, position } = Replica29Layout.footprintLocation(BigInt(endOffset));
    const mixed = ((partition * 13_421 + footprint) * 1_031 + position) * 2654435761 % 2 ** 32;
    return mixed / 2 ** 32 < this.holeFraction;
  }

  static response(status, body) {
    return {
      ok: status >= 200 && status < 300, status, statusText: { 200: 'OK', 404: 'Not Found', 429: 'Too Many Requests' }[status] ?? '',
      // A body of bytes (a /chunk2 answer) or of text.
      text: async () => (typeof body === 'string' ? body : new TextDecoder().decode(body)),
      arrayBuffer: async () => (typeof body === 'string' ? new TextEncoder().encode(body) : body).slice().buffer,
    };
  }

  /** The end offset of the chunk at `position` (its sector) of `footprint` in `partition`. */
  static footprintChunkEnd(partition, footprint, position) {
    const footprintsPerPartition = ConsensusConstants.REPLICA_2_9_ENTROPY_COUNT / BigInt(ConsensusConstants.SUB_CHUNK_COUNT);
    // get_padded_offset_from_footprint_offset: on the partition's chunk grid, then padded to the weave's.
    return Replica29Layout.paddedEndOffset(BigInt(partition) * ConsensusConstants.PARTITION_SIZE + (BigInt(position) * footprintsPerPartition + BigInt(footprint) + 1n) * BigInt(ConsensusConstants.DATA_CHUNK_SIZE));
  }

  /** GET /footprints/{partition}/{footprint} as a node answers it: record-offset intervals of what it holds, 400 from a node too old for it. */
  footprintsReply(source, partition, footprint) {
    if (!source.footprints) return SimulatedArweave.response(400, 'Request type not found.');
    const firstOffset = SimulatedArweave.footprintRecordOffset(partition, footprint, 0);
    const intervals = [];
    for (let position = 0; position < ConsensusConstants.subChunksPerEntropy; position++) {
      const endOffset = SimulatedArweave.footprintChunkEnd(partition, footprint, position);
      if (!source.holds(endOffset) || this.isHole(endOffset)) continue; // no node can hold what was never stored
      const recordOffset = firstOffset + BigInt(position);
      const last = intervals.at(-1);
      if (last && BigInt(last[1]) === recordOffset - 1n) last[1] = String(recordOffset);
      else intervals.push([String(recordOffset - 1n), String(recordOffset)]);
    }
    return SimulatedArweave.response(200, JSON.stringify({ intervals }));
  }

  /** The node's footprint record offset of a position (arweave_lib_footprint get_footprint_offset). */
  static footprintRecordOffset(partition, footprint, position) {
    const footprintSize = BigInt(ConsensusConstants.subChunksPerEntropy);
    const chunksPerPartition = (ConsensusConstants.PARTITION_SIZE + BigInt(ConsensusConstants.DATA_CHUNK_SIZE) * footprintSize - 1n) / (BigInt(ConsensusConstants.DATA_CHUNK_SIZE) * footprintSize) * footprintSize;
    return BigInt(partition) * chunksPerPartition + BigInt(footprint) * footprintSize + BigInt(position) + 1n;
  }

  /** fetch() as ArweaveGateway calls it: GET {source}/chunk/{endOffset}, honouring `signal`. */
  async fetch(url, { signal } = {}) {
    const { origin, pathname } = new URL(url);
    const source = this.byUrl.get(origin);
    if (!source) throw new TypeError('fetch failed');
    source.asked++;
    if (source.inFlight >= source.crowdedAbove) return SimulatedArweave.response(429, 'slow down');
    source.inFlight++;
    try {
      const hangs = this.random() < source.hangs;
      await new Promise((resolve, reject) => {
        // A hanging request still holds a timer: AbortSignal.timeout's own does not keep Node running, a real socket does.
        const timer = setTimeout(hangs ? () => {} : resolve, hangs ? 2 ** 30 : source.latencyMs);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
      const footprintPath = pathname.match(/^\/footprints\/(\d+)\/(\d+)$/);
      if (footprintPath) return this.footprintsReply(source, Number(footprintPath[1]), Number(footprintPath[2]));
      // GET /chunk/{offset} answers JSON; GET /chunk2/{offset}, as nodes serve it, the binary ChunkAnswer encoding.
      const [, binary, endOffset] = pathname.match(/^\/chunk(2?)\/(\d+)$/) ?? [];
      if (!endOffset || !source.servesData || this.isHole(endOffset) || !source.holds(BigInt(endOffset))) {
        source.lacked++;
        return SimulatedArweave.response(404, 'Not Found');
      }
      this.served++;
      if (binary) return SimulatedArweave.response(200, new ChunkAnswer({ chunk: new Uint8Array(this.chunkBytes), txPath: null, dataPath: null }).toBinary());
      return SimulatedArweave.response(200, JSON.stringify({ chunk: Bytes.toBase64Url(new Uint8Array(this.chunkBytes)) }));
    } finally {
      source.inFlight--;
    }
  }
}
