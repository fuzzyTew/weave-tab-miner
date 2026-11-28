// src/threshold/cggmp24-engine.js — threshold ECDSA (cggmp24, built to WebAssembly from
// threshold/cggmp24-wasm) run over a transport: making a shared key, and signing with it.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { ProtocolDriver } from './protocol-driver.js';

export class Cggmp24Engine {
  /**
   * `bindings` are the WebAssembly module's exports once initialized (vendor/threshold-
   * cggmp24: { ThresholdSession, generatePrimes, completeKeyShare, sharedPublicKey }); how
   * the module is loaded is the caller's (a page and Node load bytes differently).
   *
   * Making a key takes three protocols in turn: auxiliary info (each party's Paillier keys;
   * its primes take a minute or so per party, so make them ahead with makePrimes), key
   * generation, and completing each party's share from the two. Signing takes `threshold`
   * of the parties, each running sign with its own share.
   *
   * Key shares are secret: whoever holds `threshold` of them can sign as the key. Keep each
   * on its own device. Execution ids must never repeat for different runs: they keep one
   * run's messages from being replayed into another.
   */
  constructor(bindings) {
    this.bindings = bindings;
  }

  /**
   * Loads the wasm-bindgen module (`glue`, the --target web JavaScript) from the
   * WebAssembly bytes it was built with, synchronously: both come from one build.
   */
  static fromModule(glue, wasmBytes) {
    glue.initSync({ module: wasmBytes });
    return new Cggmp24Engine(glue);
  }

  /** A session as a ProtocolDriver machine: steps and payloads as JSON values. */
  static machine(session) {
    return {
      proceed: () => JSON.parse(session.proceed()),
      receive: ({ from, payload }) => session.receive(from, JSON.stringify(payload)),
    };
  }

  /** Safe primes for one party's auxiliary info, as JSON text. Slow: a minute or so. */
  makePrimes() {
    return this.bindings.generatePrimes();
  }

  /**
   * Runs auxiliary info and key generation for party `partyIndex` of `partyCount`, any
   * `threshold` of whom can sign, over `transport`. Resolves this party's complete key
   * share (JSON text, secret). `executionId` (bytes or text) names this key's making.
   */
  async makeKeyShare({ executionId, partyIndex, partyCount, threshold, primes, transport, timeoutMs }) {
    const id = Cggmp24Engine.idBytes(executionId);
    const aux = await ProtocolDriver.run({
      machine: Cggmp24Engine.machine(this.bindings.ThresholdSession.auxInfo(Bytes.concat(id, new TextEncoder().encode('/aux')), partyIndex, partyCount, primes)),
      transport, timeoutMs,
    });
    const incomplete = await ProtocolDriver.run({
      machine: Cggmp24Engine.machine(this.bindings.ThresholdSession.keygen(Bytes.concat(id, new TextEncoder().encode('/keygen')), partyIndex, partyCount, threshold)),
      transport, timeoutMs,
    });
    return this.bindings.completeKeyShare(JSON.stringify(incomplete), JSON.stringify(aux));
  }

  /** The shared public key of a key share: 33 bytes, compressed. */
  publicKeyOf(keyShare) {
    return Bytes.fromHex(this.bindings.sharedPublicKey(keyShare));
  }

  /**
   * A threshold signer for ThresholdBlockKey: { publicKey, sign(digest) → { r, s } }, as
   * party `partyIndex` (its index at key generation) among `signers` (the indices of the
   * `threshold` parties that sign, in the same order for all of them).
   * `transportFor(executionIdHex, position)` gives the transport for one signing run, in
   * which parties are numbered by their position in `signers`, not their key index.
   * `signal` (an AbortSignal) ends a signing run at once: when another party refuses.
   * The execution id is SHA-256 of the digest and the signers: signing one digest twice
   * with the same signers repeats it, which the protocol tolerates only as the same run;
   * a caller signing one digest again should give `idSuffix` something new.
   */
  signer({ keyShare, partyIndex, signers, transportFor, timeoutMs, signal = null, idSuffix = '' }) {
    const engine = this;
    const position = signers.indexOf(partyIndex);
    if (position < 0) throw new Error(`party ${partyIndex} is not among the signers ${signers.join(', ')}`);
    return {
      publicKey: engine.publicKeyOf(keyShare),
      async sign(digest) {
        const executionId = Sha256.hash(digest, new TextEncoder().encode(`/sign/${signers.join(',')}${idSuffix}`));
        const transport = transportFor(Bytes.toHex(executionId), position);
        try {
          const { r, s } = await ProtocolDriver.run({
            machine: Cggmp24Engine.machine(engine.bindings.ThresholdSession.sign(executionId, position, Uint16Array.from(signers), keyShare, digest)),
            transport, timeoutMs, signal,
          });
          return { r: Bytes.fromHex(r), s: Bytes.fromHex(s) };
        } finally {
          transport.close?.();
        }
      },
    };
  }

  static idBytes(executionId) {
    return typeof executionId === 'string' ? new TextEncoder().encode(executionId) : executionId;
  }
}
