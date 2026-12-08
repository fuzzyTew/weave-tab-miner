// src/network/fetch-pacer.js — how many chunk requests to keep in flight: as many as raise the
// download rate (found by trying), never more than a person's bandwidth cap allows.

export class FetchPacer {
  /**
   * Paces ChunkFetcher. `concurrency` is the number of requests to keep in flight. With
   * `fixed`, it stays at `startConcurrency`. Otherwise every `windowMs` (and once
   * `roundsPerWindow` × `concurrency` requests have finished, so a window is not noise) it
   * looks at what the sources said and how long they took:
   *   - down by a quarter when a fifth of requests fail as overload (finished's `ok` false:
   *     the caller decides what counts, e.g. 429), or when the window's median time for a
   *     served request is over `latencyRise` times the lowest such median seen: sources
   *     slowing as more is asked of them is what crowding looks like;
   *   - otherwise up by a quarter (at least one).
   * The download rate alone does not lower it: it falls for reasons more requests do not
   * cause (a stretch of holes, the fetcher waiting for packing or saving), and a hill climb
   * on it walked a fill down to 2 requests at once while its node answered in under 2 s
   * and allows 200 per client (Dec 7, NetworkLog). A window with no served requests (all
   * holes) leaves it unchanged. It stays between `minConcurrency` and `maxConcurrency`.
   *
   * `bytesPerSecondCap` (null: none) is a ceiling on the download rate: a token bucket
   * (bytes earned at the cap, up to `burstSeconds` of it) that each request spends
   * `requestBytes` from before it starts; waitMs() says how long to hold the next one.
   *
   * More accurate would be to measure per source, since a crowd of requests can slow one
   * node while another idles; ArweaveGateway's SourceRecord already spreads them by load.
   */
  constructor({ startConcurrency = 6, minConcurrency = 2, maxConcurrency = 64, fixed = false, bytesPerSecondCap = null, requestBytes = 256 * 1024, burstSeconds = 2, windowMs = 5_000, roundsPerWindow = 3, latencyRise = 2, now = () => performance.now() } = {}) {
    Object.assign(this, { minConcurrency, maxConcurrency, fixed, bytesPerSecondCap, requestBytes, burstSeconds, windowMs, roundsPerWindow, latencyRise, now });
    this.concurrency = fixed ? startConcurrency : Math.min(maxConcurrency, Math.max(minConcurrency, startConcurrency));
    this.window = FetchPacer.emptyWindow(now());
    this.lastRate = null;
    this.lowestMedianMs = Infinity;
    this.tokens = bytesPerSecondCap === null ? Infinity : bytesPerSecondCap * burstSeconds;
    this.tokensAt = now();
  }

  static emptyWindow(startedAt) {
    return { startedAt, bytes: 0, done: 0, failed: 0, servedMs: [] };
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

  /**
   * Notes a request ending with `bytes` received (0 when it failed), `ok` false for
   * overload, and how long it took (`milliseconds`, for served requests); adjusts
   * concurrency once a window has passed.
   */
  finished(bytes, ok = true, milliseconds = null) {
    this.window.bytes += bytes;
    this.window.done++;
    if (!ok) this.window.failed++;
    if (bytes > 0 && milliseconds !== null) this.window.servedMs.push(milliseconds);
    const elapsed = this.now() - this.window.startedAt;
    if (elapsed < this.windowMs || this.window.done < this.roundsPerWindow * this.concurrency || this.fixed) return;
    const failing = this.window.failed / this.window.done;
    const served = this.window.servedMs.sort((left, right) => left - right);
    const medianMs = served.length ? served[Math.floor(served.length / 2)] : null;
    if (medianMs !== null) this.lowestMedianMs = Math.min(this.lowestMedianMs, medianMs);
    if (failing >= 0.2 || (medianMs !== null && medianMs > this.latencyRise * this.lowestMedianMs)) {
      this.concurrency = Math.max(this.minConcurrency, Math.floor(this.concurrency * 0.75));
    } else if (medianMs !== null) {
      this.concurrency = Math.min(this.maxConcurrency, this.concurrency + Math.max(1, Math.floor(this.concurrency / 4)));
    }
    this.lastRate = (this.window.bytes / elapsed) * 1000;
    this.lastMedianMs = medianMs;
    this.window = FetchPacer.emptyWindow(this.now());
  }

  /** The last window's download rate in bytes a second, or null before one has passed. */
  get bytesPerSecond() {
    return this.lastRate;
  }
}
