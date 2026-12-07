// src/network/chunk-latency.js — how long sources take to serve a chunk, and so when a chunk
// request still unanswered is worth racing with another source.
export class ChunkLatency {
  /**
   * Keeps the last `keep` times (ms) sources took to serve a chunk. raceAfterMs() is
   * `slowness` times their median, within [`fewestMs`, `mostMs`]: a request this much slower
   * than usual is likely stuck behind a busy source, and asking a second costs one more
   * request. Until `fewestSamples` are in, it is null (no racing): there is no usual yet.
   */
  constructor({ keep = 64, slowness = 3, fewestMs = 250, mostMs = 5000, fewestSamples = 4 } = {}) {
    Object.assign(this, { keep, slowness, fewestMs, mostMs, fewestSamples });
    this.samples = [];
  }

  add(milliseconds) {
    this.samples.push(milliseconds);
    if (this.samples.length > this.keep) this.samples.shift();
  }

  median() {
    const sorted = [...this.samples].sort((left, right) => left - right);
    return sorted[Math.floor(sorted.length / 2)];
  }

  raceAfterMs() {
    if (this.samples.length < this.fewestSamples) return null;
    return Math.round(Math.min(this.mostMs, Math.max(this.fewestMs, this.slowness * this.median())));
  }
}
