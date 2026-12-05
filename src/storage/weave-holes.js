// src/storage/weave-holes.js — positions in the weave where no source has a chunk, remembered in a
// bucket, so a fill run again does not ask every source for them again (each a wait for timeouts).

export class WeaveHoles {
  /**
   * The holes of partition `partition` that fills have found, kept in `bucket` (an
   * S3Client: list, get, put) under `prefix`fill-holes/partition-<n>/<writer>.json: each
   * writer its own file, so machines filling at once never overwrite each other's; load()
   * joins them all. A position is a hole when every source asked answered that it lacks
   * the chunk (HTTP 4xx), not when any timed out (ChunkFetcher.isMissingEverywhere).
   * Holes are weave bytes, as text.
   */
  constructor({ bucket, prefix = '', partition, writer }) {
    Object.assign(this, { bucket, prefix, partition, writer });
    this.known = new Set();
    this.mine = new Set();
  }

  get folder() {
    return `${this.prefix}fill-holes/partition-${this.partition}/`;
  }

  /** Reads every writer's holes for the partition; resolves how many are known. */
  async load() {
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
