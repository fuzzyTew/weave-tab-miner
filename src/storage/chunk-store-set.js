// src/storage/chunk-store-set.js — several places packed chunks are kept, used as one store:
// saves go where there is room, reads go to whichever place holds the chunk.
import { BucketSet } from '../mining/bucket-set.js';
import { HeldStorage } from '../mining/held-storage.js';
import { ConsensusConstants } from '../core/constants.js';

export class ChunkStoreSet {
  /**
   * The chunk-store interface (save, loadOne, loadSome, savedIndex, offsets, addresses,
   * deleteAddress) over StoragePlaces, in order: a save fills the first place with room
   * (its targetBytes), then the next, so the order says which to fill first. A chunk is
   * kept in one place; a read asks the place whose index has it. Chunks below the strict
   * data split threshold go only to places that keep them (keepsUnalignedChunks).
   * Call countHeld after building it (and after places change outside it), so each
   * place's room is known.
   */
  constructor({ places = [], log = () => {} } = {}) {
    Object.assign(this, { places: [...places], log });
  }

  /** Recounts what every place holds. */
  async countHeld() {
    await Promise.all(this.places.map((place) => place.countHeld()));
  }

  place(name) {
    return this.places.find((place) => place.name === name) ?? null;
  }

  /** Bytes the places may still take, together. */
  get roomBytes() {
    return this.places.reduce((total, place) => total + place.roomBytes, 0);
  }

  get heldBytes() {
    return this.places.reduce((total, place) => total + place.heldBytes, 0);
  }

  /**
   * How fast mining may read, in bytes a second, so no place's own read budget is passed.
   * A step's reads spread over the chunks held, so a place holding share h of them gets
   * share h of the reads: reading R in all reads R·h from it, which must stay within its
   * rate r, so R ≤ r / h, and the lowest of these over the places is the set's rate.
   * (Exact when reads are spread evenly; recall ranges are random, so on average they are.)
   */
  get readBytesPerSecond() {
    const total = this.heldBytes;
    let rate = Number.POSITIVE_INFINITY;
    for (const place of this.places) {
      if (!place.heldBytes) continue;
      rate = Math.min(rate, place.readBytesPerSecond * (total / place.heldBytes));
    }
    return rate;
  }

  /** Whether `entry` ({ buckets, unalignedEnds }) holds the chunk ending at `end`. */
  static indexHas({ buckets, unalignedEnds }, end) {
    const bucketNumber = HeldStorage.bucketNumber(BigInt(end));
    return bucketNumber === null ? unalignedEnds.has(String(end)) : buckets.has(bucketNumber);
  }

  /** The address's saved-chunk index over every place: { buckets: BucketSet, unalignedEnds: Set of text }. */
  async savedIndex(address) {
    const merged = { buckets: new BucketSet(), unalignedEnds: new Set() };
    for (const place of this.places) {
      const { buckets, unalignedEnds } = await place.store.savedIndex(address);
      merged.buckets.addAll(buckets);
      for (const end of unalignedEnds) merged.unalignedEnds.add(String(end));
    }
    return merged;
  }

  /** The place holding the chunk ending at `end` for `address`, or null. */
  async placeHolding(address, end) {
    for (const place of this.places) if (ChunkStoreSet.indexHas(await place.store.savedIndex(address), end)) return place;
    return null;
  }

  /**
   * Saves packed chunks ([[endOffset, packedChunk]]) into the places with room, in order;
   * resolves whether every one was saved (false when the places are full or one refused).
   */
  async save(address, entries) {
    const chunk = ConsensusConstants.DATA_CHUNK_SIZE;
    let remaining = entries.map(([end, packed]) => [BigInt(end), packed]);
    let allSaved = true;
    for (const place of this.places) {
      if (!remaining.length) break;
      const fits = Math.floor(place.roomBytes / chunk);
      if (!fits) continue;
      const taken = [];
      const left = [];
      // Chunks below the threshold first where they are kept, since some places cannot take them.
      const unalignedFirst = [...remaining].sort(([left], [right]) => Number(HeldStorage.bucketNumber(left) !== null) - Number(HeldStorage.bucketNumber(right) !== null));
      for (const entry of place.keepsUnalignedChunks ? unalignedFirst : remaining) {
        if (taken.length < fits && (place.keepsUnalignedChunks || HeldStorage.bucketNumber(entry[0]) !== null)) taken.push(entry);
        else left.push(entry);
      }
      if (!taken.length) continue;
      const before = place.heldBytes;
      let saved = false;
      try {
        saved = await place.store.save(address, taken);
      } catch (error) {
        this.log(`${place.name} could not save ${taken.length} chunk(s): ${error.message}`);
        // A provider's cap (B2's storage or daily caps) refuses every write until someone acts: kept for callers that must stop.
        if (error.capExceeded) this.capError = error;
      }
      if (!saved) {
        allSaved = false;
        this.log(`${place.name} did not save ${taken.length} chunk(s)`);
        await place.countHeld().catch((error) => this.log(`${place.name} could not be recounted: ${error.message}`));
      } else {
        place.heldBytes = before + taken.length * chunk;
      }
      remaining = left;
    }
    if (remaining.length) this.log(`${remaining.length} chunk(s) not saved: every storage place is full`);
    return allSaved && remaining.length === 0;
  }

  /** Finishes every place's writes still under way (S3ChunkStore's packs in parts); a place that fails is logged and the rest still finish. */
  async flush() {
    for (const place of this.places) {
      try {
        await place.store.flush?.();
      } catch (error) {
        this.log(`${place.name} could not finish its writes: ${error.message}`);
        if (error.capExceeded) this.capError = error;
      }
    }
  }

  /** The packed chunk ending at `end`, or null when no place has it. */
  async loadOne(address, end) {
    const place = await this.placeHolding(address, end);
    return place ? place.store.loadOne(address, end) : null;
  }

  /** Some of an address's chunks: [[endOffset, packedChunk]] for those saved, each place asked for its own, ascending. */
  async loadSome(address, offsets) {
    const byPlace = new Map();
    for (const offset of offsets) {
      const place = await this.placeHolding(address, offset);
      if (!place) continue;
      if (!byPlace.has(place)) byPlace.set(place, []);
      byPlace.get(place).push(offset);
    }
    const found = (await Promise.all([...byPlace].map(([place, wanted]) => place.store.loadSome(address, wanted)))).flat();
    return found.map(([end, packed]) => [BigInt(end), packed]).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  }

  /** The end offsets saved for an address, over every place: [BigInt], ascending. */
  async offsets(address) {
    const ends = new Set();
    for (const place of this.places) for (const end of await place.store.offsets(address)) ends.add(BigInt(end));
    return [...ends].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }

  /** Every address with saved chunks, and how many over every place: [{ address, chunkCount }], by address. */
  async addresses() {
    const counts = new Map();
    for (const place of this.places) {
      for (const { address, chunkCount } of await place.store.addresses()) counts.set(address, (counts.get(address) ?? 0) + chunkCount);
    }
    return [...counts].map(([address, chunkCount]) => ({ address, chunkCount })).sort((left, right) => (left.address < right.address ? -1 : 1));
  }

  /**
   * Copies an address's chunks that `from` holds and `to` does not into `to` (StoragePlaces
   * of this set, or not), `batchSize` at a time, so this browser's chunks can be put in a
   * bucket, or the reverse. Chunks below the strict data split threshold are skipped where
   * `to` cannot keep them. `onProgress(copied, total)` hears each batch. Resolves
   * { copied, skipped }; throws (with what was copied so far) if `to` refuses a batch.
   */
  async copyChunks({ from, to, address, batchSize = 32, onProgress = () => {} }) {
    const already = await to.store.savedIndex(address);
    const wanted = (await from.store.offsets(address)).map(BigInt).filter((end) => !ChunkStoreSet.indexHas(already, end)
      && (to.keepsUnalignedChunks || HeldStorage.bucketNumber(end) !== null));
    let copied = 0;
    for (let start = 0; start < wanted.length; start += batchSize) {
      const entries = await from.store.loadSome(address, wanted.slice(start, start + batchSize));
      if (entries.length && !(await to.store.save(address, entries))) {
        throw Object.assign(new Error(`${to.name} did not keep a batch of ${entries.length} chunk(s) after ${copied} copied`), { copied });
      }
      copied += entries.length;
      to.heldBytes += entries.length * ConsensusConstants.DATA_CHUNK_SIZE;
      onProgress(copied, wanted.length);
    }
    return { copied, skipped: wanted.length - copied };
  }

  /** Removes every chunk saved for an address, from every place. Resolves whether each place did. */
  async deleteAddress(address) {
    const results = await Promise.all(this.places.map((place) => place.store.deleteAddress(address)));
    await this.countHeld();
    return results.every(Boolean);
  }
}
