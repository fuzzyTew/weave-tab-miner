// src/storage/storage-scale.js — the amounts a storage slider offers, the same for every place:
// none, then doubling steps, then (for a browser) "all it allows".

export class StorageScale {
  /**
   * Positions 0, 1, 2… name amounts: 0 bytes when `withNone`, then `smallestBytes`
   * doubling up to `largestBytes`, then "max" when `withMax` (all a browser allows, which
   * only it knows). Doubling keeps a short slider useful from a little to a lot: a linear
   * one over terabytes could not pick a gigabyte.
   */
  constructor({ smallestBytes = 2 ** 28, largestBytes = 2 ** 42, withNone = true, withMax = false } = {}) {
    const doublings = Math.round(Math.log2(largestBytes / smallestBytes));
    this.choices = [
      ...(withNone ? [0] : []),
      ...Array.from({ length: doublings + 1 }, (_, doubling) => smallestBytes * 2 ** doubling),
      ...(withMax ? ['max'] : []),
    ];
  }

  get lastPosition() {
    return this.choices.length - 1;
  }

  /** The amount at `position`: bytes, or "max". */
  amountAt(position) {
    return this.choices[Math.max(0, Math.min(this.lastPosition, Math.round(position)))];
  }

  /** The position showing `amount` ("max", or bytes: the largest choice at or below it). */
  positionOf(amount) {
    if (amount === 'max') return this.lastPosition; // "max", or the largest amount where there is no "max"
    let position = 0;
    this.choices.forEach((choice, index) => { if (choice !== 'max' && choice <= amount) position = index; });
    return position;
  }
}
