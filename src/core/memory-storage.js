// src/core/memory-storage.js — localStorage's getItem/setItem in memory, for Node and for pages
// where the browser refuses storage; every layer's stores of small records use it.

export class MemoryStorage {
  /**
   * The getItem/setItem part of localStorage, kept in memory: for Node, and for pages where
   * the browser refuses storage. Records kept here last only as long as the object.
   */
  constructor() {
    this.items = new Map();
  }

  getItem(key) {
    return this.items.get(key) ?? null;
  }

  setItem(key, value) {
    this.items.set(key, String(value));
  }

  /** localStorage when the browser allows it, else a MemoryStorage. */
  static browserOrMemory() {
    try {
      const storage = globalThis.localStorage;
      storage.getItem('weave-tab-miner.storage-check');
      return storage;
    } catch {
      return new MemoryStorage();
    }
  }
}
