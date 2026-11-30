// src/wallet/secp256k1-key.js — an Arweave secp256k1 key held in memory, signing with the
// audited noble-secp256k1 (vendor/noble-secp256k1), as nodes accept since 2.9.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { getPublicKey, getSharedSecret, signAsync, utils } from '../../vendor/noble-secp256k1/index.js';

export class Secp256k1Key {
  /**
   * A block key (see BlockSigner) on the secp256k1 curve. The owner (reward_key) is the
   * 33-byte compressed public key and the address is its SHA-256, as the localnet's own
   * blocks show. Signatures are ECDSA over SHA-256 of the message, 65 bytes: r ‖ s ‖
   * recovery id, the layout nodes recover the key from (secp256k1_nif:ecrecover, and
   * Secp256k1.recoverPublicKey here). "Recovery id" means which of the curve points
   * sharing r was used, so the key can be worked out from the signature alone.
   * Nothing here is saved anywhere.
   */
  constructor(secretKey) {
    this.secretKey = secretKey;
    this.ownerBytes = getPublicKey(secretKey, true);
    this.addressBytes = Sha256.hash(this.ownerBytes);
  }

  /** A new key from the browser's or Node's secure random source. */
  static generate() {
    return new Secp256k1Key(utils.randomSecretKey());
  }

  get address() {
    return Bytes.toBase64Url(this.addressBytes);
  }

  get owner() {
    return Bytes.toBase64Url(this.ownerBytes);
  }

  /**
   * A secret this key shares with the holder of `otherOwnerBytes` (ECDH: each side
   * multiplies the other's public point by its own secret, reaching the same point),
   * hashed with `purpose` so one pair's secret for one use says nothing about another:
   * SHA-256(purpose ‖ x of the shared point), 32 bytes.
   */
  sharedSecret(otherOwnerBytes, purpose) {
    const point = getSharedSecret(this.secretKey, otherOwnerBytes, true);
    return Sha256.hash(new TextEncoder().encode(purpose), point.subarray(1));
  }

  /** Signs SHA-256 of `message` (hashed inside, with WebCrypto): r ‖ s ‖ recovery id. */
  async sign(message) {
    // noble's "recovered" form puts the recovery id first; nodes expect it last.
    const recovered = await signAsync(message, this.secretKey, { format: 'recovered', prehash: true });
    return Bytes.concat(recovered.subarray(1), recovered.subarray(0, 1));
  }
}
