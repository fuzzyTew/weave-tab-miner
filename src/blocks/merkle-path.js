// src/blocks/merkle-path.js — checks a Merkle proof (a block's tx_path, a transaction's
// data_path) as ar_merkle:validate_path does, giving the leaf it proves and its byte bounds.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';

export class MerklePath {
  /**
   * A proof is the path of nodes from a root down to one leaf (DataMerkle builds the
   * trees): each branch is left id ‖ right id ‖ note (32 bytes each, the note being the
   * byte offset where the right side starts), and the leaf is its data hash ‖ end offset.
   * Each node's id is SHA-256 over the SHA-256 of each of its parts, so every node must
   * hash to the id its parent named, starting from the root, and the path follows `dest`
   * (a byte offset) left or right at each note, narrowing the bounds.
   *
   * Approximation: this is the basic ruleset. Nodes after the strict data split threshold
   * also check chunk borders (strict_borders_ruleset), and since 2.7 a branch may start
   * with 32 zero bytes to rebase offsets under it (offset_rebase_support_ruleset). A
   * rebased path is refused here rather than misread, and borders are left to callers.
   */
  static HASH_SIZE = 32;
  static NOTE_SIZE = 32;

  static nodeId(...parts) {
    return Sha256.hash(...parts.map((part) => Sha256.hash(part)));
  }

  /**
   * Follows `path` (bytes) from `rootId` toward byte `dest` within [leftBound,
   * rightBound) (BigInt). Answers { leaf (the proven data hash), start, end } (the leaf's
   * bounds, BigInt) or { problem } saying where the proof fails.
   */
  static validate(rootId, dest, leftBound, rightBound, path) {
    const { HASH_SIZE, NOTE_SIZE } = MerklePath;
    if (rightBound <= 0n) return { problem: 'the proof covers no bytes' };
    if (dest >= rightBound) dest = rightBound - 1n;
    if (dest < 0n) dest = 0n;
    let id = rootId;
    let rest = path;
    for (let depth = 0; ; depth++) {
      if (rest.length === HASH_SIZE + NOTE_SIZE) {
        const [data, endOffset] = [rest.subarray(0, HASH_SIZE), rest.subarray(HASH_SIZE)];
        if (!Bytes.equal(MerklePath.nodeId(data, endOffset), id)) return { problem: `the leaf at depth ${depth} does not hash to the id above it` };
        const end = Bytes.toBigInt(endOffset);
        const clampedEnd = end < rightBound ? end : rightBound;
        return { leaf: data, start: leftBound, end: clampedEnd > leftBound ? clampedEnd : leftBound + 1n };
      }
      if (rest.length < 2 * HASH_SIZE + NOTE_SIZE) return { problem: `the proof ends inside a node at depth ${depth}` };
      const left = rest.subarray(0, HASH_SIZE);
      if (left.every((byte) => byte === 0)) return { problem: 'a rebased branch (offset_rebase_support_ruleset), not supported here' };
      const right = rest.subarray(HASH_SIZE, 2 * HASH_SIZE);
      const noteBytes = rest.subarray(2 * HASH_SIZE, 2 * HASH_SIZE + NOTE_SIZE);
      if (!Bytes.equal(MerklePath.nodeId(left, right, noteBytes), id)) return { problem: `the branch at depth ${depth} does not hash to the id above it` };
      const note = Bytes.toBigInt(noteBytes);
      if (dest < note) {
        id = left;
        if (note < rightBound) rightBound = note;
      } else {
        id = right;
        if (note > leftBound) leftBound = note;
      }
      rest = rest.subarray(2 * HASH_SIZE + NOTE_SIZE);
    }
  }

  /**
   * Which leaf `path` proves, found by following hashes instead of an offset: { rootId
   * (the root it claims), leaf, start, end } (bounds as validate gives them, BigInt), or
   * { problem }. For telling what a proof claims; trust it only after validate() against
   * a root known some other way.
   */
  static walk(path) {
    const { HASH_SIZE, NOTE_SIZE } = MerklePath;
    const rootId = MerklePath.claimedRoot(path);
    let [leftBound, rightBound] = [0n, 1n << 256n];
    for (let rest = path; rest.length > HASH_SIZE + NOTE_SIZE; rest = rest.subarray(2 * HASH_SIZE + NOTE_SIZE)) {
      const next = rest.subarray(2 * HASH_SIZE + NOTE_SIZE);
      const note = Bytes.toBigInt(rest.subarray(2 * HASH_SIZE, 2 * HASH_SIZE + NOTE_SIZE));
      const nextId = MerklePath.claimedRoot(next);
      if (Bytes.equal(nextId, rest.subarray(0, HASH_SIZE))) rightBound = note < rightBound ? note : rightBound;
      else if (Bytes.equal(nextId, rest.subarray(HASH_SIZE, 2 * HASH_SIZE))) leftBound = note > leftBound ? note : leftBound;
      else return { problem: 'a node matches neither side of the branch above it' };
    }
    const proven = MerklePath.validate(rootId, leftBound, leftBound, rightBound, path);
    return proven.problem ? proven : { rootId, ...proven };
  }

  /** The root a path claims: its first node's id. Only meaningful once checked against a known root. */
  static claimedRoot(path) {
    const { HASH_SIZE, NOTE_SIZE } = MerklePath;
    return path.length === HASH_SIZE + NOTE_SIZE
      ? MerklePath.nodeId(path.subarray(0, HASH_SIZE), path.subarray(HASH_SIZE))
      : MerklePath.nodeId(path.subarray(0, HASH_SIZE), path.subarray(HASH_SIZE, 2 * HASH_SIZE), path.subarray(2 * HASH_SIZE, 2 * HASH_SIZE + NOTE_SIZE));
  }
}
