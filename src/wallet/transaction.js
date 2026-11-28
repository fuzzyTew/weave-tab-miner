// src/wallet/transaction.js — build, sign and serialize Arweave format-2 data transactions,
// so a tab can store data on the network directly, paying the fee in AR from its own key.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { ConsensusConstants } from '../core/constants.js';

export class DataMerkle {
  /**
   * The data_root of a transaction: data is cut into chunks of at most 256 KiB, each
   * leaf commits to its chunk's hash and end offset, and branches commit to their two
   * children and the split point (arweave-js src/common/lib/merkle.ts). If the last
   * piece would be under 32 KiB, the last two chunks are split evenly instead.
   */
  static MIN_CHUNK_SIZE = 32768;

  static chunkRanges(byteLength) {
    const ranges = [];
    let cursor = 0;
    let rest = byteLength;
    while (rest >= ConsensusConstants.DATA_CHUNK_SIZE) {
      let chunkSize = ConsensusConstants.DATA_CHUNK_SIZE;
      const nextChunkSize = rest - ConsensusConstants.DATA_CHUNK_SIZE;
      if (nextChunkSize > 0 && nextChunkSize < DataMerkle.MIN_CHUNK_SIZE) chunkSize = Math.ceil(rest / 2);
      ranges.push([cursor, cursor + chunkSize]);
      cursor += chunkSize;
      rest -= chunkSize;
    }
    ranges.push([cursor, cursor + rest]);
    return ranges;
  }

  static offsetBytes(offset) {
    return Bytes.fromBigInt(BigInt(offset), 32);
  }

  static root(data) {
    return DataMerkle.rootOfLeaves(DataMerkle.chunkRanges(data.length).map(([start, end]) => ({ dataHash: Sha256.hash(data.subarray(start, end)), endOffset: end })));
  }

  /**
   * The root of a Merkle tree over leaves { dataHash, endOffset } in order (ar_merkle:
   * generate_tree). A Merkle tree is a tree of hashes, each node hashing its children,
   * so the root commits to every leaf and any one leaf is proven by the short path of
   * hashes up to it. Here a leaf commits to its data hash and end offset, a branch to its
   * two children and the split point, and an unpaired node passes up as it is. Data roots use
   * chunk hashes as leaves; a block's tx_root uses its transactions' data roots.
   */
  static rootOfLeaves(leaves) {
    let layer = leaves.map(({ dataHash, endOffset }) => ({
      id: Sha256.hash(Sha256.hash(dataHash), Sha256.hash(DataMerkle.offsetBytes(endOffset))),
      maxByteRange: endOffset,
    }));
    while (layer.length > 1) {
      const nextLayer = [];
      for (let index = 0; index < layer.length; index += 2) {
        const [left, right] = [layer[index], layer[index + 1]];
        nextLayer.push(right
          ? { id: Sha256.hash(Sha256.hash(left.id), Sha256.hash(right.id), Sha256.hash(DataMerkle.offsetBytes(left.maxByteRange))), maxByteRange: right.maxByteRange }
          : left);
      }
      layer = nextLayer;
    }
    return layer[0].id;
  }
}

export class DeepHash {
  /**
   * Arweave's structured hash over nested lists of byte strings, using SHA-384
   * (arweave-js src/common/lib/deepHash.ts). It is what a transaction signature covers.
   */
  static async sha384(bytes) {
    return new Uint8Array(await crypto.subtle.digest('SHA-384', bytes));
  }

  static async of(item) {
    const encoder = new TextEncoder();
    if (Array.isArray(item)) {
      let accumulator = await DeepHash.sha384(encoder.encode(`list${item.length}`));
      for (const child of item) accumulator = await DeepHash.sha384(Bytes.concat(accumulator, await DeepHash.of(child)));
      return accumulator;
    }
    const tagHash = await DeepHash.sha384(encoder.encode(`blob${item.length}`));
    return DeepHash.sha384(Bytes.concat(tagHash, await DeepHash.sha384(item)));
  }
}

export class DataTransaction {
  /**
   * A format-2 transaction carrying data, signed by an ArweaveWallet. Small data
   * (one chunk, up to 256 KiB) travels inside the transaction itself; larger data would
   * need the separate chunk-upload route, which this class does not do.
   */
  static MAX_INLINE_DATA_SIZE = ConsensusConstants.DATA_CHUNK_SIZE;

  constructor({ data, tags = [], anchor, rewardWinston, target = '', quantityWinston = 0n }) {
    if (data.length > DataTransaction.MAX_INLINE_DATA_SIZE) throw new Error(`data is ${data.length} bytes; this class sends at most ${DataTransaction.MAX_INLINE_DATA_SIZE}`);
    const encoder = new TextEncoder();
    this.data = data;
    this.tags = tags.map(([name, value]) => [encoder.encode(name), encoder.encode(value)]);
    this.anchor = anchor;
    this.rewardWinston = BigInt(rewardWinston);
    this.target = target;
    this.quantityWinston = BigInt(quantityWinston);
    this.dataRoot = data.length > 0 ? DataMerkle.root(data) : new Uint8Array(0);
    this.signature = null;
    this.owner = null;
  }

  /** A transaction from its fields as transaction JSON (fieldsJson's, with `data` base64url): to sign one another party drew up. */
  static fromJson(json) {
    const text = (encoded) => new TextDecoder().decode(Bytes.fromBase64Url(encoded));
    return new DataTransaction({
      data: Bytes.fromBase64Url(json.data ?? ''), anchor: json.last_tx, rewardWinston: BigInt(json.reward), target: json.target ?? '',
      quantityWinston: BigInt(json.quantity ?? 0), tags: (json.tags ?? []).map((tag) => [text(tag.name), text(tag.value)]),
    });
  }

  /** A 33-byte owner is a compressed secp256k1 key; RSA owners are 512-byte moduli. */
  static isSecp256k1(ownerBytes) {
    return ownerBytes.length === 33;
  }

  async signatureData(ownerBytes) {
    const encoder = new TextEncoder();
    if (DataTransaction.isSecp256k1(ownerBytes)) return DataTransaction.ownerlessSignatureData(this.fieldsJson());
    return DeepHash.of([
      encoder.encode('2'), ownerBytes, Bytes.fromBase64Url(this.target),
      encoder.encode(this.quantityWinston.toString()), encoder.encode(this.rewardWinston.toString()),
      Bytes.fromBase64Url(this.anchor), this.tags,
      encoder.encode(String(this.data.length)), this.dataRoot,
    ]);
  }

  /**
   * What a secp256k1-signed transaction's signature covers, from its JSON
   * (ar_tx:signature_data_segment_v2_no_public_key): the format-2 fields without the
   * owner, deep-hashed, with the denomination first when there is one. The owner is left
   * empty, and nodes recover the key from the 65-byte signature (r ‖ s ‖ recovery id)
   * over SHA-256 of this (docs.arweave.org, "ECDSA Keys").
   */
  static ownerlessSignatureData(json) {
    const text = (value) => new TextEncoder().encode(String(value));
    const fields = [
      text(json.format), Bytes.fromBase64Url(json.target ?? ''), text(json.quantity || 0), text(json.reward || 0),
      Bytes.fromBase64Url(json.last_tx ?? ''), (json.tags ?? []).map((tag) => [Bytes.fromBase64Url(tag.name), Bytes.fromBase64Url(tag.value)]),
      text(json.data_size || 0), Bytes.fromBase64Url(json.data_root ?? ''),
    ];
    if (Number(json.denomination ?? 0) > 0) fields.unshift(text(json.denomination));
    return DeepHash.of(fields);
  }

  /**
   * Signs with `key`: an ArweaveWallet (RSA), or any block key (BlockSigner's shape:
   * ownerBytes, sign) such as Secp256k1Key or ThresholdBlockKey, whose transactions leave
   * the owner empty.
   */
  async sign(key) {
    const secp256k1 = DataTransaction.isSecp256k1(key.ownerBytes);
    this.owner = secp256k1 ? '' : Bytes.toBase64Url(key.ownerBytes);
    this.signature = await key.sign(await this.signatureData(key.ownerBytes));
    this.id = Bytes.toBase64Url(Sha256.hash(this.signature));
    return this;
  }

  /** The signed-over fields as transaction JSON (no owner, signature or id). */
  fieldsJson() {
    return {
      format: 2, last_tx: this.anchor, target: this.target, quantity: this.quantityWinston.toString(), reward: this.rewardWinston.toString(),
      tags: this.tags.map(([name, value]) => ({ name: Bytes.toBase64Url(name), value: Bytes.toBase64Url(value) })),
      data_size: String(this.data.length), data_root: Bytes.toBase64Url(this.dataRoot),
    };
  }

  /** The JSON the node's POST /tx accepts. */
  toJson() {
    if (!this.signature) throw new Error('sign the transaction before serializing it');
    return { ...this.fieldsJson(), id: this.id, owner: this.owner, data: Bytes.toBase64Url(this.data), signature: Bytes.toBase64Url(this.signature) };
  }
}
