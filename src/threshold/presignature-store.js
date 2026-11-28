// src/threshold/presignature-store.js — one party's stock of presignatures, each taken out
// (and forgotten, durably) before it signs, so none can ever sign twice.

export class PresignatureStore {
  /**
   * A presignature is the slow part of a threshold signature made ahead, for one set of
   * signers, before the message is known; with it, signing is one quick round. One that
   * signs two different messages gives away the private key, so take() removes it from
   * `storage` before handing it out: a crash after that loses a presignature, never
   * reuses one.
   *
   * `storage` is anything with getItem/setItem (localStorage, MemoryStorage). `keyName`
   * names the shared key and party (say its public key in hex and the party's index), so
   * one storage can hold several. Presignatures are secrets, like the key share: whoever
   * reads both this party's stock and enough others' can sign.
   */
  static STORAGE_PREFIX = 'weave-tab-miner.presignatures.';

  constructor({ storage, keyName }) {
    Object.assign(this, { storage, keyName });
    this.storageKey = PresignatureStore.STORAGE_PREFIX + keyName;
  }

  records() {
    try {
      return JSON.parse(this.storage.getItem(this.storageKey) ?? '[]');
    } catch {
      return [];
    }
  }

  save(records) {
    this.storage.setItem(this.storageKey, JSON.stringify(records));
  }

  /** Keeps a presignature (JSON text) made under `id` by `signers` (key indices, in signing order). */
  add({ id, signers, presignature }) {
    this.save([...this.records().filter((record) => record.id !== id), { id, signers, presignature }]);
  }

  static sameSigners(left, right) {
    return left.length === right.length && left.every((index, position) => index === right[position]);
  }

  /** How many presignatures this party holds for `signers`. */
  countFor(signers) {
    return this.records().filter((record) => PresignatureStore.sameSigners(record.signers, signers)).length;
  }

  /** The id of the oldest presignature for `signers`, or null: offered to the others to sign with. */
  firstIdFor(signers) {
    return this.records().find((record) => PresignatureStore.sameSigners(record.signers, signers))?.id ?? null;
  }

  /** Removes presignature `id` and returns it (JSON text), or null if this party has none by that id. */
  take(id) {
    const records = this.records();
    const taken = records.find((record) => record.id === id);
    if (!taken) return null;
    this.save(records.filter((record) => record !== taken));
    return taken.presignature;
  }
}
