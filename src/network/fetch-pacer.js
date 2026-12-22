// src/network/fetch-pacer.js — how many chunk requests to keep in flight: as many as raise the
// download rate (found by trying), never more than a person's bandwidth cap allows.

export class FetchPacer {
  /**
   * Paces ChunkFetcher. `concurrency` is the number of requests to keep in flight. With
   * `fixed`, it stays at `startConcurrency`. Otherwise every `windowMs` (and once
   * `roundsPerWindow` × `concurrency` requests have finished, so a window is not noise) it
   * looks at what the sources said and how long they took:
   *   - down by a quarter when a fifth of requests fail as overload (finished's `ok` false:
   *     the caller decides what counts, e.g. 429), or when the sources serve fewer than
   *     `crowdedShare` of the most they have served at as many in flight as then or more, or
   *     no real gain (`minimumGain`) on it with over a quarter more in flight: crowding is more asked and less served;
   *   - otherwise up by a quarter (at least one).
   * What the sources serve is estimated by Little's law (in flight = rate × time each:
   * concurrency / median served time), which counts only served requests' times, so holes and
   * the fetcher waiting do not move it. Slower answers alone do not lower it: three nodes
   * answered in 0.39 s at 22 at once and in 0.55 s at 64, serving twice as much, and a fill
   * at 128 went faster still (Dec 9; the latency rule then held fills near 22). The most
   * served is the best of the last `bestWindows` windows, so one fast window is forgotten
   * once that many have passed and a source slowing for good is followed down. Before Dec 22
   * it faded by half a percent a window: a fill's first window, at 197 a second while every
   * later one served 40–150, marked nearly every window after it crowded and held the fill
   * between 60 and 93 at once for its whole run.
   * `latencyRise` remains a guard: a median over that many times the lowest seen lowers it.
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
  constructor({ startConcurrency = 6, minConcurrency = 2, maxConcurrency = 64, fixed = false, bytesPerSecondCap = null, requestBytes = 256 * 1024, burstSeconds = 2, windowMs = 5_000, roundsPerWindow = 3, latencyRise = 8, crowdedShare = 0.8, bestWindows = 12, minimumGain = 0.05, historyLength = 64, now = () => performance.now() } = {}) {
    Object.assign(this, { minConcurrency, maxConcurrency, fixed, bytesPerSecondCap, requestBytes, burstSeconds, windowMs, roundsPerWindow, latencyRise, crowdedShare, bestWindows, minimumGain, historyLength, now });
    this.history = []; // { concurrency (before the change), medianMs, servedPerSecond, failing, crowded } a window
    this.recent = []; // { concurrency, servedPerSecond } of the last bestWindows windows that served anything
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
    const servedPerSecond = medianMs ? (this.concurrency * 1000) / medianMs : null;
    // The best of the recent windows, and the concurrency it was seen at.
    const best = this.recent.reduce((most, entry) => (entry.servedPerSecond > most.servedPerSecond ? entry : most), { concurrency: 0, servedPerSecond: 0 });
    // Fewer served counts only at as many in flight as served the most: below that, less is expected.
    // Past it by a quarter with no real gain is crowding too: the extra requests only queue.
    const crowded = servedPerSecond !== null && this.concurrency >= best.concurrency
      && (servedPerSecond < this.crowdedShare * best.servedPerSecond || (this.concurrency >= 1.25 * best.concurrency && servedPerSecond <= (1 + this.minimumGain) * best.servedPerSecond));
    if (servedPerSecond !== null) {
      this.recent.push({ concurrency: this.concurrency, servedPerSecond });
      if (this.recent.length > this.bestWindows) this.recent.shift();
    }
    this.lastServedPerSecond = servedPerSecond;
    // Each window's decision, so a fill's report shows how the pacer moved and why (the last `historyLength`).
    this.history.push({ concurrency: this.concurrency, medianMs, servedPerSecond: servedPerSecond === null ? null : Math.round(servedPerSecond), failing: Math.round(failing * 100) / 100, crowded });
    if (this.history.length > this.historyLength) this.history.shift();
    if (failing >= 0.2 || crowded || (medianMs !== null && medianMs > this.latencyRise * this.lowestMedianMs)) {
      this.concurrency = Math.max(this.minConcurrency, Math.floor(this.concurrency * 0.75));
    } else if (medianMs !== null) {
      this.concurrency = Math.min(this.maxConcurrency, this.concurrency + Math.max(1, Math.floor(this.concurrency / 4)));
    }
    this.lastRate = (this.window.bytes / elapsed) * 1000;
    this.lastMedianMs = medianMs;
    this.window = FetchPacer.emptyWindow(this.now());
  }

  /** The most served a second among the recent windows (Little's law's estimate), 0 before any. */
  get mostServedPerSecond() {
    return Math.max(0, ...this.recent.map((entry) => entry.servedPerSecond));
  }

  /** The last window's download rate in bytes a second, or null before one has passed. */
  get bytesPerSecond() {
    return this.lastRate;
  }
}
