// apps/node/file-stores.mjs — the page's two small stores, as files, for the Node miner: one
// for objects (the chain state, which IndexedDB keeps in a page) and one for strings (the
// double-signing records, which localStorage keeps in a page).
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';

export class DurableFile {
  /**
   * Writes a whole file so a crash leaves either the old contents or the new, never half:
   * a temporary file, flushed to disk (fsync), then renamed over the old one.
   */
  static write(path, bytes) {
    const temporary = `${path}.writing`;
    const descriptor = openSync(temporary, 'w');
    try {
      writeSync(descriptor, bytes);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, path);
  }
}

export class FileObjectStore {
  /**
   * get/put like BrowserObjectStore, one file per key in `directory`. Values go through
   * v8's serializer, the same structured clone IndexedDB uses, so BigInts and byte arrays
   * come back as they went in.
   */
  constructor({ directory, log = () => {} }) {
    Object.assign(this, { directory, log });
    mkdirSync(directory, { recursive: true });
  }

  pathFor(key) {
    return join(this.directory, `${encodeURIComponent(key)}.v8`);
  }

  /** The value under `key`, or undefined (also when the file is unreadable, which is logged). */
  async get(key) {
    const path = this.pathFor(key);
    if (!existsSync(path)) return undefined;
    try {
      return deserialize(readFileSync(path));
    } catch (error) {
      this.log(`could not read ${path}: ${error.message}`);
      return undefined;
    }
  }

  /** Stores `value` under `key`; resolves whether it was saved. */
  async put(key, value) {
    try {
      DurableFile.write(this.pathFor(key), serialize(value));
      return true;
    } catch (error) {
      this.log(`could not save ${this.pathFor(key)}: ${error.message}`);
      return false;
    }
  }
}

export class FileStringStorage {
  /**
   * The getItem/setItem part of localStorage, in one JSON file. setItem returns only once
   * the file is on disk, since the double-signing guard records a block before signing it:
   * a record lost to a crash could let a restarted miner sign a second block at one height,
   * which the network punishes (double-signing proofs). A file that exists but cannot be read stops the miner
   * rather than starting over with no records.
   */
  constructor({ path }) {
    this.path = path;
    this.items = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  }

  getItem(key) {
    return this.items[key] ?? null;
  }

  setItem(key, value) {
    this.items[key] = String(value);
    DurableFile.write(this.path, JSON.stringify(this.items));
  }
}
