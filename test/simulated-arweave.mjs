// test/simulated-arweave.mjs — a stand-in Arweave network for tests: sources that serve chunks
// after a delay, holes in the weave that no source has, sources that never answer, and sources
// that refuse when crowded; its fetch() goes where ArweaveGateway's fetchImpl does.
import { Bytes } from '../src/core/bytes.js';

export class SimulatedSource {
  /**
   * One source at `url`. `latencyMs` is how long it takes to answer; `hangs` (a fraction)
   * is how often it never answers (the caller's timeout ends the wait); `servesData` whether
   * it has the weave's data at all (a source without answers 404 for everything);
   * `crowdedAbove` the requests in flight past which it answers 429.
   */
  constructor({ url, latencyMs = 10, hangs = 0, servesData = true, crowdedAbove = Infinity }) {
    Object.assign(this, { url, latencyMs, hangs, servesData, crowdedAbove });
    this.inFlight = 0;
    this.asked = 0;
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
    const mixed = Number(BigInt(endOffset) % 1_000_003n) * 2654435761 % 2 ** 32;
    return mixed / 2 ** 32 < this.holeFraction;
  }

  static response(status, body) {
    return {
      ok: status >= 200 && status < 300, status, statusText: { 200: 'OK', 404: 'Not Found', 429: 'Too Many Requests' }[status] ?? '',
      text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    };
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
      const endOffset = pathname.match(/^\/chunk\/(\d+)$/)?.[1];
      if (!endOffset || !source.servesData || this.isHole(endOffset)) return SimulatedArweave.response(404, 'Not Found');
      this.served++;
      return SimulatedArweave.response(200, JSON.stringify({ chunk: Bytes.toBase64Url(new Uint8Array(this.chunkBytes)) }));
    } finally {
      source.inFlight--;
    }
  }
}
