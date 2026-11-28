// src/core/secp256k1.js — the secp256k1 elliptic curve, enough to recover a signer's public key
// from a signature, as Arweave nodes do for transactions signed with such keys (their owner
// field is left empty; ar_wallet:recover_key), and for blocks signed with such keys. Plain
// BigInt arithmetic in Jacobian coordinates: a few milliseconds per recovery. It recovers
// keys only; nothing here signs, so timing leaks do not matter.
import { Bytes } from './bytes.js';
import { Sha256 } from './sha256.js';

export class Secp256k1 {
  /** The curve y² = x³ + 7 over the prime field P; G generates the group of prime order N. */
  static P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
  static N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  static G = {
    x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
    y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
  };

  static mod(value, modulus) {
    const result = value % modulus;
    return result >= 0n ? result : result + modulus;
  }

  /** value^exponent mod modulus, by squaring. */
  static power(value, exponent, modulus) {
    let result = 1n;
    let base = Secp256k1.mod(value, modulus);
    for (let rest = exponent; rest > 0n; rest >>= 1n) {
      if (rest & 1n) result = (result * base) % modulus;
      base = (base * base) % modulus;
    }
    return result;
  }

  /**
   * The multiplicative inverse, by the extended Euclidean algorithm: tens of times faster
   * in BigInt than Fermat's little theorem (a 256-step power), which matters because
   * inverses were most of a recovery's time.
   */
  static inverse(value, modulus) {
    let [previous, current] = [Secp256k1.mod(value, modulus), modulus];
    let [previousFactor, currentFactor] = [1n, 0n];
    while (current !== 0n) {
      const quotient = previous / current;
      [previous, current] = [current, previous - quotient * current];
      [previousFactor, currentFactor] = [currentFactor, previousFactor - quotient * currentFactor];
    }
    if (previous !== 1n) throw new Error('no inverse: the value shares a factor with the modulus');
    return Secp256k1.mod(previousFactor, modulus);
  }

  /*
   * Points in Jacobian coordinates, { x, y, z } standing for the affine point (x/z², y/z³):
   * adding and doubling then need no inverse, and one inverse turns the result back
   * (toAffine). null is the point at infinity. Formulas for curves with a = 0, as here
   * (Bernstein and Lange's Explicit-Formulas Database: dbl-2009-l, add-2007-bl).
   */

  static jacobian(point) {
    return point && { x: point.x, y: point.y, z: 1n };
  }

  static toAffine(point) {
    const { P, mod, inverse } = Secp256k1;
    if (!point || point.z === 0n) return null;
    const zInverse = inverse(point.z, P);
    const zInverseSquared = mod(zInverse * zInverse, P);
    return { x: mod(point.x * zInverseSquared, P), y: mod(point.y * zInverseSquared * zInverse, P) };
  }

  static double(point) {
    const { P, mod } = Secp256k1;
    if (!point || point.y === 0n) return null;
    const xSquared = mod(point.x * point.x, P);
    const ySquared = mod(point.y * point.y, P);
    const yFourth = mod(ySquared * ySquared, P);
    const d = mod(2n * ((point.x + ySquared) ** 2n - xSquared - yFourth), P);
    const e = 3n * xSquared;
    const x = mod(e * e - 2n * d, P);
    return { x, y: mod(e * (d - x) - 8n * yFourth, P), z: mod(2n * point.y * point.z, P) };
  }

  static add(left, right) {
    const { P, mod } = Secp256k1;
    if (!left) return right;
    if (!right) return left;
    const leftZSquared = mod(left.z * left.z, P);
    const rightZSquared = mod(right.z * right.z, P);
    const u1 = mod(left.x * rightZSquared, P);
    const u2 = mod(right.x * leftZSquared, P);
    const s1 = mod(left.y * rightZSquared * right.z, P);
    const s2 = mod(right.y * leftZSquared * left.z, P);
    const h = mod(u2 - u1, P);
    const rise = mod(s2 - s1, P);
    if (h === 0n) return rise === 0n ? Secp256k1.double(left) : null;
    const hSquared = mod(h * h, P);
    const hCubed = mod(h * hSquared, P);
    const v = mod(u1 * hSquared, P);
    const x = mod(rise * rise - hCubed - 2n * v, P);
    return { x, y: mod(rise * (v - x) - s1 * hCubed, P), z: mod(left.z * right.z * h, P) };
  }

  /** scalar × point (affine in, Jacobian out), by doubling and adding. */
  static multiply(point, scalar) {
    let result = null;
    let addend = Secp256k1.jacobian(point);
    for (let rest = Secp256k1.mod(scalar, Secp256k1.N); rest > 0n; rest >>= 1n) {
      if (rest & 1n) result = Secp256k1.add(result, addend);
      addend = Secp256k1.double(addend);
    }
    return result;
  }

  /** The 33-byte compressed form: 02 or 03 (y even or odd), then x. */
  static compressed(point) {
    return Bytes.concat(new Uint8Array([point.y & 1n ? 3 : 2]), Bytes.fromBigInt(point.x, 32));
  }

  /**
   * The compressed public key that made `signature` (r ‖ s ‖ recovery id, 65 bytes) over
   * SHA-256 of `message`, as the node's secp256k1_nif:ecrecover. The recovery id's low bit
   * is R's y parity; its second bit (r ≥ N, rarer than 1 in 2^127) is accepted too.
   */
  static recoverPublicKey(message, signature) {
    const { P, N, G, mod, power, inverse } = Secp256k1;
    if (signature.length !== 65) throw new Error(`a secp256k1 signature is 65 bytes, not ${signature.length}`);
    // r and s, as ECDSA names them: r is the x coordinate of a point the signer chose at
    // random, and s ties it to the message and the private key. x and y are point coordinates.
    const r = Bytes.toBigInt(signature.subarray(0, 32));
    const s = Bytes.toBigInt(signature.subarray(32, 64));
    const recoveryId = signature[64];
    if (r === 0n || r >= N || s === 0n || s >= N || recoveryId > 3) throw new Error('not a valid secp256k1 signature');
    const x = recoveryId & 2 ? r + N : r;
    // P ≡ 3 (mod 4), so a square root is the (P + 1)/4 power.
    let y = power(x * x * x + 7n, (P + 1n) / 4n, P);
    if (mod(y * y, P) !== mod(x * x * x + 7n, P)) throw new Error('the signature names no point on the curve');
    if ((y & 1n) !== BigInt(recoveryId & 1)) y = P - y;
    const digest = Bytes.toBigInt(Sha256.hash(message));
    const rInverse = inverse(r, N);
    const key = Secp256k1.toAffine(Secp256k1.add(Secp256k1.multiply({ x, y }, mod(s * rInverse, N)), Secp256k1.multiply(G, mod(-digest * rInverse, N))));
    if (!key) throw new Error('the signature recovers no key');
    return Secp256k1.compressed(key);
  }
}
