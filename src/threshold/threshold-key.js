// src/threshold/threshold-key.js — a block key whose private key exists only as shares held
// by several parties (devices), any `threshold` of whom can sign together.
import { Bytes } from '../core/bytes.js';
import { Secp256k1 } from '../core/secp256k1.js';
import { Sha256 } from '../core/sha256.js';
import { getPublicKey, signAsync } from '../../vendor/noble-secp256k1/index.js';

export class ThresholdBlockKey {
  /**
   * The block key shape BlockSigner takes (address, addressBytes, ownerBytes, sign), over
   * a threshold signer: { publicKey (the shared key, 33 bytes compressed), sign(message) →
   * Promise<{ r, s }> (32 bytes each, over SHA-256 of the message) }, where signing runs a
   * protocol among enough parties. Signers get the whole message, never only its hash:
   * with presignatures, signing a hash nobody knows the preimage of can forge signatures. Arweave takes such keys as secp256k1 keys: the reward key is the 33-byte
   * public key, the address its SHA-256, and the signature r ‖ s ‖ recovery id over
   * SHA-256 of the block's preimage. The parties never learn the private key; the recovery
   * id (which of two points the signature names) is found here by trying both.
   */
  constructor({ signer }) {
    this.signer = signer;
    this.ownerBytes = signer.publicKey;
    this.addressBytes = Sha256.hash(this.ownerBytes);
  }

  get address() {
    return Bytes.toBase64Url(this.addressBytes);
  }

  get owner() {
    return Bytes.toBase64Url(this.ownerBytes);
  }

  async sign(message) {
    const { r, s } = await this.signer.sign(message);
    for (const recoveryId of [0, 1]) {
      const signature = Bytes.concat(r, s, new Uint8Array([recoveryId]));
      if (Bytes.equal(Secp256k1.recoverPublicKey(message, signature), this.ownerBytes)) return signature;
    }
    throw new Error('the threshold signature does not recover the shared key: the parties signed something else, or a share is wrong');
  }
}

export class SinglePartySigner {
  /**
   * STUB — one party holding the whole key (a threshold of 1 of 1), so ThresholdBlockKey and
   * everything around it can be built and tested before a real protocol (cggmp21, in
   * WebAssembly) is in. It signs SHA-256 of the message with noble-secp256k1 directly.
   */
  constructor(secretKey) {
    this.secretKey = secretKey;
    this.publicKey = getPublicKey(secretKey, true);
  }

  async sign(message) {
    const compact = await signAsync(Sha256.hash(message), this.secretKey, { prehash: false, format: 'compact' });
    return { r: compact.subarray(0, 32), s: compact.subarray(32, 64) };
  }
}
