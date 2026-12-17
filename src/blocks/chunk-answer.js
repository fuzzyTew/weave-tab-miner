// src/blocks/chunk-answer.js — ChunkAnswer: a chunk with its proofs and packing, as an
// Arweave node or gateway answers GET /chunk (JSON) or GET /chunk2 (binary), in one shape.
import { Bytes } from '../core/bytes.js';

export class ChunkAnswer {
  /**
   * A chunk as served: `chunk` (its bytes, in `packing`), `txPath` and `dataPath` (the Merkle
   * proofs, bytes), `packing` (text, as nodes name it: "unpacked", "spora_2_6_<address>",
   * "replica_2_9_<address>", ...), and `absoluteEndOffset` (bigint) where the answer gives it
   * (JSON does; binary does not, and above the strict data split threshold the weave byte
   * asked for fixes the chunk's end anyway: Replica29Layout.storedEndOffset).
   *
   * Two encodings of the same thing, each read as itself (ChunkAnswer.fromJson,
   * ChunkAnswer.fromBinary); which to ask for is the asker's choice (ArweaveGateway.chunk).
   * Binary saves the quarter base64 adds: 1,348 MiB fetched for 1,000 MiB of chunks (Dec 15).
   */
  constructor({ chunk, txPath, dataPath, packing = 'unpacked', absoluteEndOffset = null }) {
    Object.assign(this, { chunk, txPath, dataPath, packing, absoluteEndOffset });
  }

  /** From GET /chunk's JSON: chunk, tx_path and data_path in base64url; packing; absolute_end_offset as a decimal string. */
  static fromJson(reply) {
    return new ChunkAnswer({
      chunk: Bytes.fromBase64Url(reply.chunk),
      txPath: reply.tx_path ? Bytes.fromBase64Url(reply.tx_path) : null,
      dataPath: reply.data_path ? Bytes.fromBase64Url(reply.data_path) : null,
      packing: reply.packing ?? 'unpacked',
      absoluteEndOffset: reply.absolute_end_offset !== undefined ? BigInt(reply.absolute_end_offset) : null,
    });
  }

  /**
   * From GET /chunk2's body, as the node writes it (ar_serialize:poa_map_to_binary): the
   * chunk, tx_path and data_path each after a 3-byte big-endian length, then the packing's
   * text after a 1-byte length. Throws on anything else, saying what was wrong.
   */
  static fromBinary(bytes) {
    let at = 0;
    const field = (lengthBytes, name) => {
      if (at + lengthBytes > bytes.length) throw new Error(`a /chunk2 answer ended inside the length of its ${name} (${bytes.length} bytes)`);
      let length = 0;
      for (let index = 0; index < lengthBytes; index++) length = length * 256 + bytes[at + index];
      at += lengthBytes;
      if (at + length > bytes.length) throw new Error(`a /chunk2 answer's ${name} claims ${length} bytes, past its end (${bytes.length} bytes)`);
      const value = bytes.subarray(at, at + length);
      at += length;
      return value;
    };
    const chunk = field(3, 'chunk');
    // An empty path is a node with no proof to give (a node always sends them): kept as null, as JSON's missing ones are.
    const txPath = field(3, 'tx_path');
    const dataPath = field(3, 'data_path');
    const packing = new TextDecoder().decode(field(1, 'packing'));
    if (at !== bytes.length) throw new Error(`a /chunk2 answer has ${bytes.length - at} bytes after its packing`);
    return new ChunkAnswer({ chunk, txPath: txPath.length ? txPath : null, dataPath: dataPath.length ? dataPath : null, packing });
  }

  /** The /chunk2 encoding of this answer (what fromBinary reads), for tests and for serving one. */
  toBinary() {
    const packing = new TextEncoder().encode(this.packing);
    const lengthPrefixed = (value, lengthBytes) => {
      const prefix = new Uint8Array(lengthBytes);
      for (let index = 0, length = value.length; index < lengthBytes; index++, length = Math.floor(length / 256)) prefix[lengthBytes - 1 - index] = length % 256;
      return Bytes.concat(prefix, value);
    };
    const none = new Uint8Array(0);
    return Bytes.concat(lengthPrefixed(this.chunk, 3), lengthPrefixed(this.txPath ?? none, 3), lengthPrefixed(this.dataPath ?? none, 3), lengthPrefixed(packing, 1));
  }
}
