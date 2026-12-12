// src/mining/entropy-cache.js — keeps the last few 8 MiB packing entropies, so filling a
// partition computes each once rather than once per batch.
import { Bytes } from '../core/bytes.js';
import { EntropySlices } from './randomx.js';

export class EntropyCache {
  /**
   * Wraps an entropy source (`entropy(key)` resolving 8 MiB of replica 2.9 entropy) and
   * keeps the `maxEntries` most recently used. Filling asks for the same 32 entropies for
   * every batch of one position set (1024 chunks share them, packed 128 at a time), so
   * keeping 32 (256 MiB) computes them once instead of eight times. With fewer than 32 kept,
   * a batch's 32 keys would push each other out, so 0 is the useful alternative.
   *
   * `spill` (optional) is a second, larger tier, such as a disk (DiskEntropyStore):
   * { has(keyHex), read(keyHex) → Promise of bytes or null, write(keyHex, bytes) → Promise }.
   * An entropy pushed out of memory is written there, and one missing from memory is read
   * back from there before it is computed again: reading 8 MiB from a disk takes
   * hundredths of a second, computing it with RandomX whole seconds, so a machine with
   * little memory can still unpack from several node packings.
   */
  constructor({ source, maxEntries = 32, spill = null }) {
    Object.assign(this, { source, maxEntries, spill });
    this.entries = new Map(); // key hex -> Promise of entropy, oldest first
    this.computed = 0;
    this.reused = 0;
    this.readBack = 0;
    this.spillFailures = 0;
    // Every key asked for, to tell a source's recomputing (made over this) from what the
    // chunks need (this: 32 a footprint for each packing involved). About 70 bytes a key.
    this.distinctKeys = new Set();
  }

  /** How many different entropies were asked for: the least any source could have made. */
  get distinct() {
    return this.distinctKeys.size;
  }

  /**
   * How many entropies the source works on at once (a RandomxHostPool's threads), passed
   * through so a packer keeps them all busy: without it, packing behind this cache asked
   * for one at a time and left a 12-thread pool 11 idle (a fill of 2026-12-05).
   */
  get parallelism() {
    return this.source.parallelism ?? 1;
  }

  /** Whether the source keeps entropies and slices them itself (a native packer): then slices pass straight through. */
  get slicesNatively() {
    return Boolean(this.source.slicesNatively);
  }

  /** `length` bytes at each of `starts` of the entropy for `key`: through to a slicing source, else cut from a cached entropy. */
  async entropySlices(key, starts, length) {
    if (this.slicesNatively) {
      this.computed++; // made or kept by the source; counted as asked for
      this.distinctKeys.add(Bytes.toHex(key));
      return this.source.entropySlices(key, starts, length);
    }
    return EntropySlices.cut(await this.entropy(key), starts, length);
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
    this.distinctKeys.add(keyHex);
    const held = this.entries.get(keyHex);
    if (held) {
      this.reused++;
      this.entries.delete(keyHex);
      this.entries.set(keyHex, held); // most recently used last
      return held;
    }
    const pending = this.spill?.has(keyHex) ? this.readSpilled(key, keyHex) : this.compute(key);
    pending.catch(() => this.entries.delete(keyHex)); // a failure is not kept
    this.entries.set(keyHex, pending);
    while (this.entries.size > this.maxEntries) this.evictOldest();
    return pending;
  }

  compute(key) {
    this.computed++;
    return Promise.resolve(this.source.entropy(key));
  }

  /** An entropy read back from the spill tier, computed after all if it cannot be read. */
  async readSpilled(key, keyHex) {
    const bytes = await this.spill.read(keyHex).catch(() => null);
    if (!bytes) return this.compute(key);
    this.readBack++;
    return bytes;
  }

  /** Drops the least recently used entropy from memory, writing it to the spill tier if there is one. */
  evictOldest() {
    const [keyHex, pending] = this.entries.entries().next().value;
    this.entries.delete(keyHex);
    if (!this.spill || this.spill.has(keyHex)) return;
    pending.then((bytes) => this.spill.write(keyHex, bytes)).catch(() => { this.spillFailures++; });
  }
}
