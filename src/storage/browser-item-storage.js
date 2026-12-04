// src/storage/browser-item-storage.js — getItem/setItem kept in IndexedDB, which the browser
// keeps longer and more reliably than localStorage, falling back when IndexedDB is refused.
import { MemoryStorage } from '../blocks/signing-guard.js';
import { BrowserObjectStore } from './browser-object-store.js';

export class BrowserItemStorage {
  /**
   * Strings by key, as localStorage holds them, but in one IndexedDB store. `fallback`
   * (localStorage where allowed, else memory) is read for keys IndexedDB has never held,
   * so records saved there by older versions still count. When IndexedDB will not open
   * (private windows, blocked site data) the fallback holds everything instead. Once
   * IndexedDB has opened, a refused write throws rather than splitting records between
   * two places, so a signing guard stops rather than forgets.
   */
  constructor({ databaseName = 'weave-tab-miner.items', storeName = 'items', fallback = MemoryStorage.browserOrMemory(), log = () => {} } = {}) {
    Object.assign(this, { fallback });
    this.objectStore = new BrowserObjectStore({ databaseName, storeName, log });
  }

  /** Whether IndexedDB opened; decided once, on first use. */
  usesIndexedDb() {
    this.indexedDbPromise ??= this.objectStore.open().then(() => true, () => false);
    return this.indexedDbPromise;
  }

  /** The string under `key`, or null. */
  async getItem(key) {
    if (!(await this.usesIndexedDb())) return this.fallback.getItem(key);
    return (await this.objectStore.get(key)) ?? this.fallback.getItem(key);
  }

  async setItem(key, value) {
    if (!(await this.usesIndexedDb())) {
      this.fallback.setItem(key, value);
      return;
    }
    if (!(await this.objectStore.put(key, String(value)))) throw new Error(`browser storage refused to save ${key}`);
  }
}
