// apps/node/disk-entropy-store.mjs — packing entropies kept on disk, EntropyCache's second tier.
import { mkdir, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export class DiskEntropyStore {
  /**
   * Up to `maxEntries` entropies as files in `directory`, the least recently used deleted
   * first. Used as EntropyCache's `spill`: what memory pushes out is written here and read
   * back instead of computed again. Each is written to a temporary name and renamed, so a
   * file that is listed is always whole. The directory is emptied on open: entropies are
   * only worth keeping for one fill.
   */
  constructor({ directory, maxEntries }) {
    Object.assign(this, { directory, maxEntries });
    this.held = new Map(); // key hex -> true, least recently used first
    this.writes = 0;
    this.writing = new Set(); // writes under way, for flushed()
  }

  /** Resolves once every write begun so far has finished (or failed). */
  async flushed() {
    while (this.writing.size) await Promise.allSettled([...this.writing]);
  }

  /** An entropy's size: 8 MiB (replica 2.9). */
  static ENTRY_BYTES = 8 * 2 ** 20;

  /**
   * How many entropies fit on the disk holding `directory`, leaving `reserveBytes` free
   * for everything else (the fill's own files, the system): the limit comes from the
   * host, not a fixed number. Capped at `mostEntries` (8 GiB by default), past which a
   * fill unpacking from many node packings gains little.
   */
  static async autoMaxEntries(directory, { reserveBytes = 4 * 2 ** 30, mostEntries = 1024 } = {}) {
    await mkdir(directory, { recursive: true });
    const { bavail, bsize } = await statfs(directory);
    const free = Number(bavail) * Number(bsize) - reserveBytes;
    return Math.max(0, Math.min(mostEntries, Math.floor(free / DiskEntropyStore.ENTRY_BYTES)));
  }

  static async open({ directory, maxEntries }) {
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    return new DiskEntropyStore({ directory, maxEntries });
  }

  path(keyHex) {
    return join(this.directory, keyHex);
  }

  has(keyHex) {
    return this.held.has(keyHex);
  }

  async read(keyHex) {
    if (!this.held.has(keyHex)) return null;
    this.held.delete(keyHex);
    this.held.set(keyHex, true); // most recently used last
    return new Uint8Array(await readFile(this.path(keyHex)));
  }

  write(keyHex, bytes) {
    const writing = this.writeNow(keyHex, bytes).finally(() => this.writing.delete(writing));
    this.writing.add(writing);
    return writing;
  }

  async writeNow(keyHex, bytes) {
    if (this.maxEntries <= 0 || this.held.has(keyHex)) return;
    const temporary = `${this.path(keyHex)}.writing`;
    await writeFile(temporary, bytes);
    await rename(temporary, this.path(keyHex));
    this.held.set(keyHex, true);
    this.writes++;
    while (this.held.size > this.maxEntries) {
      const oldest = this.held.keys().next().value;
      this.held.delete(oldest);
      await rm(this.path(oldest), { force: true });
    }
  }
}
