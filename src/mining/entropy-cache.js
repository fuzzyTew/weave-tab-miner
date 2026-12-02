// src/mining/entropy-cache.js — keeps the last few 8 MiB packing entropies, so filling a
// partition computes each once rather than once per batch.
import { Bytes } from '../core/bytes.js';

export class EntropyCache {
  /**
   * Wraps an entropy source (`entropy(key)` resolving 8 MiB of replica 2.9 entropy) and
   * keeps the `maxEntries` most recently used. Filling asks for the same 32 entropies for
   * every batch of one position set (1024 chunks share them, packed 128 at a time), so
   * keeping 32 (256 MiB) computes them once instead of eight times. With fewer than 32 kept,
   * a batch's 32 keys would push each other out, so 0 is the useful alternative.
   */
  constructor({ source, maxEntries = 32 }) {
    Object.assign(this, { source, maxEntries });
    this.entries = new Map(); // key hex -> Promise of entropy, oldest first
    this.computed = 0;
    this.reused = 0;
  }

  /** Whether the source is a stand-in (its entropies are not the network's). */
  get isStub() {
    return Boolean(this.source.isStub);
  }

  /** Entropy for `key`, from the cache or the source; a request already in flight is shared. */
  entropy(key) {
    if (this.maxEntries <= 0) {
      this.computed++;
      return this.source.entropy(key);
    }
    const keyHex = Bytes.toHex(key);
    const held = this.entries.get(keyHex);
    if (held) {
      this.reused++;
      this.entries.delete(keyHex);
      this.entries.set(keyHex, held); // most recently used last
      return held;
    }
    this.computed++;
    const pending = Promise.resolve(this.source.entropy(key));
    pending.catch(() => this.entries.delete(keyHex)); // a failure is not kept
    this.entries.set(keyHex, pending);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    return pending;
  }
}
