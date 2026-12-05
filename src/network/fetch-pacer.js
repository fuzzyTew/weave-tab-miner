// src/network/fetch-pacer.js — how many chunk requests to keep in flight: as many as raise the
// download rate (found by trying), never more than a person's bandwidth cap allows.

export class FetchPacer {
  /**
   * Paces ChunkFetcher. `concurrency` is the number of requests to keep in flight. With
   * `fixed`, it stays at `startConcurrency`. Otherwise every `windowMs` it compares the
   * window's download rate with the last one's, a hill climb:
   *   - up by a quarter (at least one) while the rate rises and few requests fail;
   *   - down by a quarter when the rate falls by `fallFraction` or more, or a fifth of requests fail as overload
   *     (finished's `ok` false: the caller decides what counts, e.g. 429);
   *   - unchanged otherwise.
   * It stays between `minConcurrency` and `maxConcurrency`. A window also waits for
   * `roundsPerWindow` times `concurrency` requests to finish: where most requests are holes
   * or time out, a few results make a rate mostly noise, and a hill climb on noise walks
   * down (seen in test/fill-simulation.test.mjs: from 64 to 2 with nothing overloaded).
   *
   * `bytesPerSecondCap` (null: none) is a ceiling on the download rate: a token bucket
   * (bytes earned at the cap, up to `burstSeconds` of it) that each request spends
   * `requestBytes` from before it starts; waitMs() says how long to hold the next one.
   *
   * More accurate would be to measure the rate per source, since a crowd of requests can
   * slow one gateway while another idles; ArweaveGateway's SourceRecord already spreads
   * them by load.
   */
  constructor({ startConcurrency = 6, minConcurrency = 2, maxConcurrency = 64, fixed = false, bytesPerSecondCap = null, requestBytes = 256 * 1024, burstSeconds = 2, windowMs = 5_000, roundsPerWindow = 3, fallFraction = 0.25, now = () => performance.now() } = {}) {
    Object.assign(this, { minConcurrency, maxConcurrency, fixed, bytesPerSecondCap, requestBytes, burstSeconds, windowMs, roundsPerWindow, fallFraction, now });
    this.concurrency = fixed ? startConcurrency : Math.min(maxConcurrency, Math.max(minConcurrency, startConcurrency));
    this.window = { startedAt: now(), bytes: 0, done: 0, failed: 0 };
    this.lastRate = null;
    this.tokens = bytesPerSecondCap === null ? Infinity : bytesPerSecondCap * burstSeconds;
    this.tokensAt = now();
  }

  /** A pacer that keeps `concurrency` in flight and nothing else: the old behaviour. */
  static fixed(concurrency) {
    return new FetchPacer({ startConcurrency: concurrency, fixed: true });
  }

  /** Milliseconds to wait before starting the next request so the download stays under the cap (0: start now). */
  waitMs() {
    if (this.bytesPerSecondCap === null) return 0;
    const now = this.now();
    this.tokens = Math.min(this.bytesPerSecondCap * this.burstSeconds, this.tokens + ((now - this.tokensAt) / 1000) * this.bytesPerSecondCap);
    this.tokensAt = now;
    return this.tokens >= this.requestBytes ? 0 : ((this.requestBytes - this.tokens) / this.bytesPerSecondCap) * 1000;
  }

  /** Notes a request starting (spending its bytes from the cap's bucket). */
  started() {
    if (this.bytesPerSecondCap !== null) this.tokens -= this.requestBytes;
  }

  /** Notes a request ending with `bytes` received (0 when it failed); adjusts concurrency once a window has passed. */
  finished(bytes, ok = true) {
    this.window.bytes += bytes;
    this.window.done++;
    if (!ok) this.window.failed++;
    const elapsed = this.now() - this.window.startedAt;
    if (elapsed < this.windowMs || this.window.done < this.roundsPerWindow * this.concurrency || this.fixed) return;
    const rate = (this.window.bytes / elapsed) * 1000;
    const failing = this.window.failed / this.window.done;
    if (failing >= 0.2 || (this.lastRate !== null && rate < this.lastRate * (1 - this.fallFraction))) {
      this.concurrency = Math.max(this.minConcurrency, Math.floor(this.concurrency * 0.75));
    } else if (this.lastRate === null || rate > this.lastRate * 1.02) {
      this.concurrency = Math.min(this.maxConcurrency, this.concurrency + Math.max(1, Math.floor(this.concurrency / 4)));
    }
    this.lastRate = rate;
    this.window = { startedAt: this.now(), bytes: 0, done: 0, failed: 0 };
  }

  /** The last window's download rate in bytes a second, or null before one has passed. */
  get bytesPerSecond() {
    return this.lastRate;
  }
}
