// src/blocks/signing-guard.js — refuses to sign a block that would count as double signing, so a
// key shared by many tabs is not banned by an honest mistake.
//
// Arweave bans an address (its locked rewards lost, never to mine again) when anyone shows
// two signatures by its key whose cumulative difficulties satisfy
//   CDiff1 == CDiff2  or  (CDiff1 > PrevCDiff2 and CDiff2 > PrevCDiff1)
// (ar_block.erl get_double_signing_condition; applied in ar_node_utils.erl
// may_be_apply_double_signing_proof). In plain words: two blocks competing for the same
// place in the chain. This guard remembers what a key has signed and refuses a second
// such signature. It deters accidents only: anyone holding the key can still sign
// whatever they like, and other tabs sharing the key keep their own records.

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

export class DoubleSigningGuard {
  /**
   * `storage` is anything with getItem/setItem, plain or returning promises (a
   * BrowserItemStorage in a page, a FileStringStorage in Node, a MemoryStorage in tests).
   * Records are kept per address, newest last, up to `keepRecords`. Tabs of one browser
   * check and record under one Web Lock per address, so two tabs sharing a key cannot both
   * pass the check for rival blocks.
   */
  static STORAGE_PREFIX = 'weave-tab-miner.signed-blocks.';

  constructor({ storage, keepRecords = 1000 }) {
    Object.assign(this, { storage, keepRecords });
  }

  static conflicts(first, second) {
    return first.cumulativeDiff === second.cumulativeDiff
      || (first.cumulativeDiff > second.previousCumulativeDiff && second.cumulativeDiff > first.previousCumulativeDiff);
  }

  async records(address) {
    try {
      return JSON.parse((await this.storage.getItem(DoubleSigningGuard.STORAGE_PREFIX + address)) ?? '[]')
        .map((record) => ({ ...record, cumulativeDiff: BigInt(record.cumulativeDiff), previousCumulativeDiff: BigInt(record.previousCumulativeDiff) }));
    } catch {
      // Unreadable records: treat as none, but the caller is told nothing is remembered.
      return [];
    }
  }

  /**
   * Returns null if signing { height, cumulativeDiff, previousCumulativeDiff, blockHash }
   * is safe by this key's records, or the earlier record it would conflict with. Signing
   * the very same block again (same hash) is allowed: it is one block, not two.
   */
  async conflictFor(address, candidate) {
    return (await this.records(address)).find((record) => record.blockHash !== candidate.blockHash && DoubleSigningGuard.conflicts(record, candidate)) ?? null;
  }

  /**
   * The record of a block this key signed on a parent with `parentCumulativeDiff`, or null.
   * Any other child of that parent would conflict with it (siblings share a cumulative
   * difficulty), so a caller can skip building one at all.
   */
  async signedChildOf(address, parentCumulativeDiff) {
    return (await this.records(address)).find((record) => record.previousCumulativeDiff === BigInt(parentCumulativeDiff)) ?? null;
  }

  /** Remembers a signature. Call only after conflictFor returned null. */
  async record(address, { height, cumulativeDiff, previousCumulativeDiff, blockHash }) {
    const kept = [...(await this.records(address)), { height, cumulativeDiff, previousCumulativeDiff, blockHash }].slice(-this.keepRecords);
    await this.storage.setItem(DoubleSigningGuard.STORAGE_PREFIX + address,
      JSON.stringify(kept.map((entry) => ({ ...entry, cumulativeDiff: entry.cumulativeDiff.toString(), previousCumulativeDiff: entry.previousCumulativeDiff.toString() }))));
  }

  /**
   * Checks `candidate` and, if it is safe, records it, as one step no other tab or caller
   * can split. Returns null when the caller may sign, else the conflicting earlier record.
   */
  async claim(address, candidate) {
    return this.locked(address, async () => {
      const conflict = await this.conflictFor(address, candidate);
      if (!conflict) await this.record(address, candidate);
      return conflict;
    });
  }

  /**
   * Runs `action` holding this address's lock: a Web Lock shared by the browser's tabs
   * where there is one, else a queue within this object (Node keeps one process per state
   * folder, so that is enough there).
   */
  locked(address, action) {
    const locks = globalThis.navigator?.locks;
    if (locks) return locks.request(DoubleSigningGuard.STORAGE_PREFIX + address, action);
    const run = (this.queue ?? Promise.resolve()).then(action, action);
    this.queue = run.catch(() => {});
    return run;
  }
}
