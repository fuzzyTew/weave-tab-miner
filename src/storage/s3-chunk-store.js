// src/storage/s3-chunk-store.js — packed chunks in an S3-compatible bucket (AWS, Backblaze B2,
// R2, MinIO): one object per chunk, and the saved-chunk index beside them.
import { BucketedChunkStore } from './bucketed-chunk-store.js';
import { HeldStorage } from '../mining/held-storage.js';

export class S3ChunkStore extends BucketedChunkStore {
  /**
   * A BucketedChunkStore over `client` (S3Client), under `prefix` in its bucket:
   *
   *   <prefix><address>/chunks/<bucket number>   one packed chunk (256 KiB)
   *   <prefix><address>/index/page-<n>.bits      BucketSet pages saying which are saved
   *   <prefix><address>/index/pages.json         which pages exist (S3 has no cheap listing)
   *
   * Objects cannot be written into, so each chunk is its own object, uploaded
   * `concurrency` at a time. Reading one costs a request: tens of milliseconds, more like
   * a hard drive's seek than a disk read, so ScheduledMiner (which learns a medium's
   * speed) suits it, and a bucket suits holding more than mining every chunk each step.
   */
  constructor({ client, prefix = '', concurrency = 8, log = () => {} }) {
    super({ log });
    Object.assign(this, { client, prefix: S3ChunkStore.folder(prefix), concurrency });
  }

  /** A prefix as a folder: "weave" and "weave/" are one folder (so the page and the Node miner find each other's chunks); "" is the bucket's top. */
  static folder(prefix) {
    const trimmed = prefix.trim().replace(/^\/+/, '');
    return trimmed && !trimmed.endsWith('/') ? `${trimmed}/` : trimmed;
  }

  key(address, rest) {
    return `${this.prefix}${address}/${rest}`;
  }

  async readIndexPages(address) {
    const listed = await this.client.get(this.key(address, 'index/pages.json'));
    if (!listed) return [];
    const pages = [];
    for (const page of JSON.parse(new TextDecoder().decode(listed))) {
      const bytes = await this.client.get(this.key(address, `index/page-${page}.bits`));
      if (bytes) pages.push([page, bytes]);
    }
    return pages;
  }

  /** The pages, then the list naming them: a reader never finds a listed page missing. */
  async writeIndexPages(address, pages) {
    for (const [page, bytes] of pages) await this.client.put(this.key(address, `index/page-${page}.bits`), bytes);
    const known = new Set((await this.readListedPages(address)) ?? []);
    pages.forEach(([page]) => known.add(page));
    await this.client.put(this.key(address, 'index/pages.json'), new TextEncoder().encode(JSON.stringify([...known].sort((left, right) => left - right))));
  }

  async readListedPages(address) {
    const listed = await this.client.get(this.key(address, 'index/pages.json'));
    return listed ? JSON.parse(new TextDecoder().decode(listed)) : null;
  }

  async writeChunks(address, chunks) {
    const queue = [...chunks];
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [end, chunk] = next;
        await this.client.put(this.key(address, `chunks/${HeldStorage.bucketNumber(end)}`), chunk);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, worker));
  }

  readChunk(address, end) {
    return this.client.get(this.key(address, `chunks/${HeldStorage.bucketNumber(end)}`));
  }

  async listAddresses() {
    const { prefixes } = await this.client.list({ prefix: this.prefix, delimiter: '/' });
    return prefixes.map((folder) => folder.slice(this.prefix.length, -1)).filter((address) => /^[A-Za-z0-9_-]{43}$/.test(address));
  }

  /** The chunks first, then the index, so an interrupted delete leaves no index naming deleted chunks. */
  async deleteEverything(address) {
    const { keys } = await this.client.list({ prefix: this.key(address, '') });
    await this.deleteKeys(keys.filter((key) => !key.includes('/index/')));
    await this.deleteKeys(keys.filter((key) => key.includes('/index/')));
  }

  async deleteKeys(keys) {
    const queue = [...keys];
    const worker = async () => {
      for (let key = queue.shift(); key; key = queue.shift()) await this.client.delete(key);
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(this.concurrency, queue.length)) }, worker));
  }
}
