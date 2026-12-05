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
   */
  constructor({ bucket, prefix = '', partition, writer }) {
    Object.assign(this, { bucket, prefix, partition, writer });
    this.known = new Set();
    this.mine = new Set();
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
    return this.known.size;
  }

  /** Whether `weaveByte` is a known hole (ChunkFiller's skip test). */
  has(weaveByte) {
    return this.known.has(String(weaveByte));
  }

  add(weaveByte) {
    this.known.add(String(weaveByte));
    this.mine.add(String(weaveByte));
  }

  /** Saves the holes this writer found (all of them, each time: one small object). */
  async save() {
    if (!this.mine.size) return;
    await this.bucket.put(`${this.folder}${this.writer}.json`, new TextEncoder().encode(JSON.stringify([...this.mine])));
  }
}
