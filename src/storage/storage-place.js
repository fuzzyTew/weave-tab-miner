// src/storage/storage-place.js — one place packed chunks are kept (this browser, a folder, an
// S3-compatible bucket), with how much it may hold and how fast mining may read it.
import { ConsensusConstants } from '../core/constants.js';
import { ReadBudget } from '../mining/read-budget.js';

export class StoragePlace {
  /**
   * A chunk store (PackedChunkStore, FileChunkStore, S3ChunkStore: save, loadOne, loadSome,
   * savedIndex, offsets, addresses, deleteAddress) with its own limits:
   *   targetBytes  how much it may hold, over every address (Infinity: no limit of its own);
   *                the page moves the browser's as its allowance grows, so it is a field
   *   readBudget   how fast mining may read it: "free", "unlimited" or MiB a second
   *                (ReadBudget.rateFor); "free" follows what the place holds
   * `name` tells places apart in a ChunkStoreSet and in messages; `kind` ("browser",
   * "folder", "s3") lets a page show each kind's own settings.
   */
  constructor({ name, store, kind = 'other', targetBytes = Number.POSITIVE_INFINITY, readBudget = 'unlimited' }) {
    Object.assign(this, { name, store, kind, targetBytes, readBudget });
    ReadBudget.rateFor(readBudget, 0); // throws now, naming what it takes, rather than mid-mining
    this.heldBytes = 0; // over every address, from countHeld and kept current by ChunkStoreSet
  }

  /** Whether the store keeps chunks below the strict data split threshold (bucket-grid stores do not). */
  get keepsUnalignedChunks() {
    return this.store.keepsUnalignedChunks ?? true;
  }

  /** Recounts what the place holds, over every address, from its store's index. */
  async countHeld() {
    const saved = await this.store.addresses();
    this.heldBytes = saved.reduce((total, { chunkCount }) => total + chunkCount, 0) * ConsensusConstants.DATA_CHUNK_SIZE;
    return this.heldBytes;
  }

  /** Bytes it may still take before reaching its target. */
  get roomBytes() {
    return Math.max(0, this.targetBytes - this.heldBytes);
  }

  /** How fast mining may read it, in bytes a second (Infinity: no limit). */
  get readBytesPerSecond() {
    return ReadBudget.rateFor(this.readBudget, this.heldBytes);
  }

  /**
   * A place as written on a command line or in a setting: a location, then options after
   * "?" as in a URL: "s3://bucket/folder?target=2TiB&read=free" or "/data/weave?target=500GB".
   * A bucket may also name its &endpoint= and &region= (never its key, which a command line
   * shows to every user of the machine), and &writer= (this host's name among several
   * filling one bucket at once, so each keeps its own index: S3ChunkStore). Resolves { location, targetBytes, readBudget,
   * endpoint, region }, each option null when not given (the caller's default for the kind
   * applies). Throws naming what it takes.
   */
  static parse(spec) {
    const [location, query = ''] = String(spec).split(/\?(.*)$/s);
    const options = new URLSearchParams(query);
    for (const key of options.keys()) if (!StoragePlace.OPTIONS.includes(key)) throw new Error(`a storage place takes ?${StoragePlace.OPTIONS.join('=, &')}=, not ${key} (in ${spec})`);
    const target = options.get('target');
    if (target !== null) StoragePlace.parseBytes(target); // throws now, naming what it takes
    return { location, targetBytes: target === null ? Number.POSITIVE_INFINITY : StoragePlace.parseBytes(target), readBudget: options.get('read'), endpoint: options.get('endpoint'), region: options.get('region'), writerId: options.get('writer') };
  }

  static OPTIONS = ['target', 'read', 'endpoint', 'region', 'writer'];

  static UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 2 ** 10, mib: 2 ** 20, gib: 2 ** 30, tib: 2 ** 40 };

  /** "2TiB", "500 GB", "1e9": bytes. Decimal (GB) and binary (GiB) units both, as drives and browsers differ. */
  static parseBytes(text) {
    const match = /^\s*([\d.]+(?:e\d+)?)\s*([a-z]*)\s*$/i.exec(String(text));
    const unit = StoragePlace.UNITS[(match?.[2] || 'b').toLowerCase()];
    const bytes = match && unit ? Number(match[1]) * unit : NaN;
    if (!(bytes >= 0)) throw new Error(`an amount of storage is a number with B, KB, MB, GB, TB, KiB, MiB, GiB or TiB, not ${JSON.stringify(text)}`);
    return Math.floor(bytes);
  }
}
