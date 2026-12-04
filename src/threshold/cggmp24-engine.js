// src/threshold/cggmp24-engine.js — threshold ECDSA (cggmp24, built to WebAssembly from
// threshold/cggmp24-wasm) run over a transport: making a shared key, presigning, and signing.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { ProtocolDriver } from './protocol-driver.js';
import { LocalSessionHost } from './session-hosts.js';

export class Cggmp24Engine {
  /**
   * `bindings` are the WebAssembly module's exports once initialized (vendor/threshold-
   * cggmp24: { ThresholdSession, generatePrimes, completeKeyShare, sharedPublicKey,
   * issuePartialSignature, combinePartialSignatures }); how the module is loaded is the
   * caller's (a page and Node load bytes differently).
   *
   * Making a key takes three protocols in turn: auxiliary info (each party's Paillier
   * keys: an encryption whose ciphertexts can be added and scaled without decrypting,
   * which lets parties multiply their secret shares without showing them; its primes
   * take a minute or so per party, so make them ahead with makePrimes, in a worker of
   * their own in a page), key generation,
   * and completing each party's share from the two. Signing takes `threshold`
   * of the parties, each running sign with its own share.
   *
   * Key shares are secret: whoever holds `threshold` of them can sign as the key. Keep each
   * on its own device. Execution ids must never repeat for different runs: they keep one
   * run's messages from being replayed into another.
   *
   * `sessions` runs the protocols' sessions (LocalSessionHost on this thread by default; a
   * WorkerSessionHost keeps a page responsive through key making and signing); the quick
   * calls (public keys, partial signatures) stay on this thread.
   */
  constructor(bindings, { sessions = new LocalSessionHost(bindings) } = {}) {
    this.bindings = bindings;
    this.sessions = sessions;
  }

  /**
   * Loads the wasm-bindgen module (`glue`, the --target web JavaScript) from the
   * WebAssembly bytes it was built with, synchronously: both come from one build.
   */
  static fromModule(glue, wasmBytes, options = {}) {
    glue.initSync({ module: wasmBytes });
    return new Cggmp24Engine(glue, options);
  }

  /**
   * Safe primes for one party's auxiliary info (primes p with (p − 1)/2 also prime, from
   * which its Paillier key is made), resolving as JSON text. Slow: a minute or so, in
   * `sessions` (so a WorkerSessionHost's other sessions wait behind it).
   */
  makePrimes() {
    return this.sessions.call('generatePrimes', []);
  }

  /**
   * Runs auxiliary info and key generation for party `partyIndex` of `partyCount`, any
   * `threshold` of whom can sign, over `transport`. Resolves this party's complete key
   * share (JSON text, secret). `executionId` (bytes or text) names this key's making.
   */
  async makeKeyShare({ executionId, partyIndex, partyCount, threshold, primes, transport, timeoutMs }) {
    const id = Cggmp24Engine.idBytes(executionId);
    const aux = await ProtocolDriver.run({
      machine: await this.sessions.machine('auxInfo', [Bytes.concat(id, new TextEncoder().encode('/aux')), partyIndex, partyCount, primes]),
      transport, timeoutMs,
    });
    const incomplete = await ProtocolDriver.run({
      machine: await this.sessions.machine('keygen', [Bytes.concat(id, new TextEncoder().encode('/keygen')), partyIndex, partyCount, threshold]),
      transport, timeoutMs,
    });
    return this.sessions.call('completeKeyShare', [JSON.stringify(incomplete), JSON.stringify(aux)]);
  }

  /** The shared public key of a key share: 33 bytes, compressed. */
  publicKeyOf(keyShare) {
    return Bytes.fromHex(this.bindings.sharedPublicKey(keyShare));
  }

  /**
   * A threshold signer for ThresholdBlockKey: { publicKey, sign(message) → { r, s } }, as
   * party `partyIndex` (its index at key generation) among `signers` (the indices of the
   * `threshold` parties that sign, in the same order for all of them).
   * `transportFor(executionIdHex, position, signers)` gives the transport for one signing
   * run, in which parties are numbered by their position in `signers`, not their key index.
   * `signal` (an AbortSignal) ends a signing run at once: when another party refuses.
   * The execution id is SHA-256 of the message's digest and the signers: signing one
   * message twice with the same signers repeats it, which the protocol tolerates only as
   * the same run; a caller signing one message again should give `idSuffix` something new.
   * This runs every round of signing (about 15 s in WebAssembly); presignedSigner is the
   * one-round way.
   */
  signer({ keyShare, partyIndex, signers, transportFor, timeoutMs, signal = null, idSuffix = '' }) {
    const engine = this;
    const position = Cggmp24Engine.positionOf(partyIndex, signers);
    return {
      publicKey: engine.publicKeyOf(keyShare),
      async sign(message) {
        const digest = Sha256.hash(message);
        const executionId = Sha256.hash(digest, new TextEncoder().encode(`/sign/${signers.join(',')}${idSuffix}`));
        const transport = transportFor(Bytes.toHex(executionId), position, signers);
        try {
          const { r, s } = await ProtocolDriver.run({
            machine: await engine.sessions.machine('sign', [executionId, position, Uint16Array.from(signers), keyShare, digest]),
            transport, timeoutMs, signal,
          });
          return { r: Bytes.fromHex(r), s: Bytes.fromHex(s) };
        } finally {
          transport.close?.();
        }
      },
    };
  }

  /**
   * Runs presigning as party `partyIndex` among `signers` over `transport` (parties
   * numbered by position in `signers`), resolving this party's presignature (JSON text;
   * secret, and for one message only). Every round of signing but the last: about as slow
   * as signing itself, run ahead while there is time. `presignatureId` (text) names this
   * presignature among all of them, and so must never repeat. `dutyCycle` caps its share of
   * one core (ProtocolDriver): presigning is made ahead, so it need not hurry.
   */
  async presign({ keyShare, partyIndex, signers, presignatureId, transport, timeoutMs, signal = null, dutyCycle = 1 }) {
    const position = Cggmp24Engine.positionOf(partyIndex, signers);
    const executionId = new TextEncoder().encode(`/presign/${presignatureId}`);
    const presignature = await ProtocolDriver.run({
      machine: await this.sessions.machine('presign', [executionId, position, Uint16Array.from(signers), keyShare]),
      transport, timeoutMs, signal, dutyCycle,
    });
    return JSON.stringify(presignature);
  }

  /**
   * A one-round signer for ThresholdBlockKey, from presignature `presignatureId` that
   * party `partyIndex` and the rest of `signers` made together: sign(message) takes the
   * presignature out of `presignatures` (a PresignatureStore) for good, sends this
   * party's partial signature to the others over `transportFor(runIdHex, position, signers)`, and
   * combines everyone's. A partial that does not match its signer's commitment fails the
   * signing with that signer named (cheating, or broken).
   */
  presignedSigner({ keyShare, partyIndex, signers, presignatures, presignatureId, transportFor, timeoutMs, signal = null }) {
    const engine = this;
    const position = Cggmp24Engine.positionOf(partyIndex, signers);
    return {
      publicKey: engine.publicKeyOf(keyShare),
      async sign(message) {
        const presignature = presignatures.take(presignatureId);
        if (!presignature) throw new Error(`party ${partyIndex} holds no presignature ${presignatureId}`);
        const partial = JSON.parse(engine.bindings.issuePartialSignature(presignature, message));
        const transport = transportFor(Bytes.toHex(Sha256.hash(new TextEncoder().encode(`/presigned/${presignatureId}`))), position, signers);
        let partialsSeen = null;
        try {
          partialsSeen = await ProtocolDriver.run({ machine: new PartialSignatureExchange({ position, signerCount: signers.length, partial }), transport, timeoutMs, signal });
          const { r, s } = JSON.parse(engine.bindings.combinePartialSignatures(presignature, JSON.stringify(partialsSeen), message));
          return { r: Bytes.fromHex(r), s: Bytes.fromHex(s) };
        } catch (error) {
          const cheat = /signer position (\d+)/.exec(error.message ?? String(error));
          if (!cheat) throw error;
          // Proof anyone can check: the presignature's public part (never its secret
          // part), every partial, and the message (MisconductEvidence verifies it).
          throw new MisconductError(`party ${signers[Number(cheat[1])]} sent a bad partial signature: cheating or broken`, {
            kind: 'bad-partial-signature', accused: signers[Number(cheat[1])], signers,
            presignaturePublic: JSON.parse(presignature).public, partials: partialsSeen, message: Bytes.toBase64Url(message),
          });
        } finally {
          transport.close?.();
        }
      },
    };
  }

  static positionOf(partyIndex, signers) {
    const position = signers.indexOf(partyIndex);
    if (position < 0) throw new Error(`party ${partyIndex} is not among the signers ${signers.join(', ')}`);
    return position;
  }

  static idBytes(executionId) {
    return typeof executionId === 'string' ? new TextEncoder().encode(executionId) : executionId;
  }
}

export class MisconductError extends Error {
  /** A protocol run that failed because a named party misbehaved; `evidence` proves it (MisconductEvidence). */
  constructor(message, evidence) {
    super(message);
    this.evidence = evidence;
  }
}

export class PartialSignatureExchange {
  /**
   * The one round of signing with a presignature, as a ProtocolDriver machine: sends this
   * signer's partial signature to every other signer, and outputs all `signerCount`
   * partials in signing order once they are in.
   */
  constructor({ position, signerCount, partial }) {
    Object.assign(this, { position, signerCount });
    this.partials = new Array(signerCount).fill(null);
    this.partials[position] = partial;
    this.sent = false;
  }

  proceed() {
    if (!this.sent) {
      this.sent = true;
      return { send: { to: null, payload: { partial: this.partials[this.position] } } };
    }
    return this.partials.every(Boolean) ? { output: this.partials } : { wait: true };
  }

  receive({ from, payload }) {
    if (from >= 0 && from < this.signerCount && from !== this.position) this.partials[from] = payload.partial;
  }
}
