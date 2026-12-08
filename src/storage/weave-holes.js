// src/storage/weave-holes.js — positions in the weave where no source has a chunk, remembered in a
// bucket, so a fill run again does not ask every source for them again (each a wait for timeouts).

export class WeaveHoles {
  /**
   * The holes of partition `partition` that fills have found, kept in `bucket` (an
   * S3Client: list, get, put, delete) under `prefix`fill-holes/v2/partition-<n>/<writer>.json: each
   * writer its own file, so machines filling at once never overwrite each other's; load()
   * joins them all. A position is a hole when every source asked answered that it lacks
   * the chunk (HTTP 4xx), not when any timed out (ChunkFetcher.isMissingEverywhere).
   * Holes are weave bytes, as text.
   *
   * Version 2 (2026-12-05): before it, a node's 404 could make a chunk a hole, and nodes
   * store only parts of the weave, so the first lists (fill-holes/partition-<n>/) may name
   * real chunks. load() deletes them rather than trusting them (pruneOldLists).
   *
   * Beside the holes, positions every source asked said it lacks when only nodes were
   * asked (markUnavailable): not proof of a hole, since nodes hold parts, but the same
   * positions failed at the start of every fill of a partition (Dec 8: about 1,000
   * requests and 30 s each time). They are kept with when they were seen, under
   * fill-unavailable/partition-<n>/<writer>.json, and skipped for `retryAfterMs` (three
   * days by default: nodes sync, and the chunk may come), then asked again.
   */
  constructor({ bucket, prefix = '', partition, writer, retryAfterMs = 3 * 24 * 3600 * 1000, now = () => Date.now() }) {
    Object.assign(this, { bucket, prefix, partition, writer, retryAfterMs, now });
    this.known = new Set();
    this.mine = new Set();
    this.unavailableSince = new Map(); // weave byte (text) -> ms when seen, latest of any writer
    this.mineUnavailable = new Map();
  }

  get unavailableFolder() {
    return `${this.prefix}fill-unavailable/partition-${this.partition}/`;
  }

  static VERSION = 2;

  get folder() {
    return `${this.prefix}fill-holes/v${WeaveHoles.VERSION}/partition-${this.partition}/`;
  }

  /** Deletes the first lists (any partition's), which may name real chunks; resolves how many went. */
  async pruneOldLists() {
    const { keys } = await this.bucket.list({ prefix: `${this.prefix}fill-holes/partition-` }).catch(() => ({ keys: [] }));
    for (const key of keys) await this.bucket.delete(key);
    return keys.length;
  }

  /** Reads every writer's holes for the partition, after pruning the old lists; resolves how many are known. */
  async load() {
    const pruned = await this.pruneOldLists().catch(() => 0);
    if (pruned) this.prunedOldLists = pruned;
    const { keys } = await this.bucket.list({ prefix: this.folder }).catch(() => ({ keys: [] }));
    for (const key of keys) {
      const body = await this.bucket.get(key).catch(() => null);
      if (!body) continue;
      for (const weaveByte of JSON.parse(new TextDecoder().decode(body))) this.known.add(String(weaveByte));
    }
    const unavailable = await this.bucket.list({ prefix: this.unavailableFolder }).catch(() => ({ keys: [] }));
    for (const key of unavailable.keys) {
      const body = await this.bucket.get(key).catch(() => null);
      if (!body) continue;
      for (const [weaveByte, seenAt] of Object.entries(JSON.parse(new TextDecoder().decode(body)))) {
        if (key.endsWith(`/${this.writer}.json`)) this.mineUnavailable.set(weaveByte, seenAt);
        this.unavailableSince.set(weaveByte, Math.max(seenAt, this.unavailableSince.get(weaveByte) ?? 0));
      }
    }
    return this.known.size;
  }

  /** How many positions are skipped for now as unavailable (not holes). */
  get unavailableCount() {
    const now = this.now();
    return [...this.unavailableSince.values()].filter((seenAt) => now - seenAt < this.retryAfterMs).length;
  }

  /** Whether `weaveByte` is skipped: a known hole, or unavailable within `retryAfterMs` (ChunkFiller's skip test). */
  has(weaveByte) {
    const key = String(weaveByte);
    if (this.known.has(key)) return true;
    const seenAt = this.unavailableSince.get(key);
    return seenAt !== undefined && this.now() - seenAt < this.retryAfterMs;
  }

  /** `weaveByte` was asked of sources that all said they lack it, nodes only: skipped for a while, not for good. */
  markUnavailable(weaveByte) {
    const key = String(weaveByte);
    const now = this.now();
    this.unavailableSince.set(key, now);
    this.mineUnavailable.set(key, now);
  }

  add(weaveByte) {
    this.known.add(String(weaveByte));
    this.mine.add(String(weaveByte));
  }

  /** Saves the holes this writer found (all of them, each time: one small object). */
  async save() {
    if (this.mine.size) await this.bucket.put(`${this.folder}${this.writer}.json`, new TextEncoder().encode(JSON.stringify([...this.mine])));
    // This writer's unavailable positions, those older than retryAfterMs left out (they will be asked again).
    const now = this.now();
    const current = Object.fromEntries([...this.mineUnavailable].filter(([, seenAt]) => now - seenAt < this.retryAfterMs));
    if (Object.keys(current).length) await this.bucket.put(`${this.unavailableFolder}${this.writer}.json`, new TextEncoder().encode(JSON.stringify(current)));
  }
}
