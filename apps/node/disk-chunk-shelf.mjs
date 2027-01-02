// apps/node/disk-chunk-shelf.mjs — DiskChunkShelf: packed chunks parked on disk while their run fills,
// so a fill machine needs 16 GiB of disk for whole runs, not 16 GiB of memory.
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';

export class DiskChunkShelf {
  /**
   * One file of fixed slots of `slotBytes` (a packed chunk: 256 KiB) in `directory`. put()
   * writes a chunk into a free slot and answers the slot's number; take() reads it back and
   * frees the slot for the next put. Freed slots are reused, lowest first, so the file grows
   * only to the most chunks parked at once. The directory is emptied on open: parked chunks
   * are only worth keeping for one fill (a fill that stops is filled again from the bucket's
   * index, which never names a parked chunk).
   */
  constructor({ file, slotBytes }) {
    Object.assign(this, { file, slotBytes });
    this.freeSlots = []; // freed slot numbers, kept sorted so the lowest is reused first
    this.nextSlot = 0; // the file's length in slots
    this.parked = 0;
    this.mostParked = 0;
  }

  static SLOT_BYTES = 256 * 1024;

  static async open({ directory, slotBytes = DiskChunkShelf.SLOT_BYTES }) {
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    const file = await open(join(directory, 'chunks.shelf'), 'w+');
    return new DiskChunkShelf({ file, slotBytes });
  }

  /** Parks `bytes` (at most slotBytes); answers its slot. */
  async put(bytes) {
    if (bytes.length > this.slotBytes) throw new Error(`a chunk of ${bytes.length} bytes does not fit a ${this.slotBytes}-byte slot`);
    const slot = this.freeSlots.length ? this.freeSlots.shift() : this.nextSlot++;
    await this.file.write(bytes, 0, bytes.length, slot * this.slotBytes);
    this.parked++;
    this.mostParked = Math.max(this.mostParked, this.parked);
    return { slot, length: bytes.length };
  }

  /** The chunk parked at `place` (what put answered), its slot freed. */
  async take({ slot, length }) {
    const bytes = new Uint8Array(length);
    const { bytesRead } = await this.file.read(bytes, 0, length, slot * this.slotBytes);
    if (bytesRead !== length) throw new Error(`slot ${slot} gave ${bytesRead} of ${length} bytes`);
    const at = this.freeSlots.findIndex((free) => free > slot);
    this.freeSlots.splice(at < 0 ? this.freeSlots.length : at, 0, slot);
    this.parked--;
    return bytes;
  }

  async close() {
    await this.file.close();
  }
}
