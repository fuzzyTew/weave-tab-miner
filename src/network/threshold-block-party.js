// src/network/threshold-block-party.js — one device's part in signing blocks with a key held
// as shares: asking the others to sign a block it mined, and signing alongside them when
// they ask, each checking the block against its own record of what the key has signed.
import { BlockSigner } from '../blocks/signer.js';
import { ThresholdBlockKey } from '../threshold/threshold-key.js';

export class ThresholdBlockParty {
  /**
   * Party `partyIndex` (its index at key generation) of a shared block key. `engine` is a
   * Cggmp24Engine and `keyShare` this party's share. `requests` is a transport among all
   * the parties, numbered by key index, carrying requests to sign and refusals;
   * `transportFor(executionIdHex, position)` gives the transport for one signing run.
   * `guard` is this device's DoubleSigningGuard: every party checks it before taking
   * part, so no quorum can sign two blocks for one place in the chain while enough
   * guards are honest. `problemWith(block)` answers why this party will not sign a block
   * (text) or null; by default it accepts every block, and a co-signer among strangers
   * should check the block's solution, since a signed junk block still uses up its
   * height in every honest guard.
   *
   * Messages on `requests`: { kind: 'sign-block', requestId, block, signers } and
   * { kind: 'refused', requestId, reason }. The transport must authenticate senders and
   * should encrypt (docs/ARCHITECTURE.md, "Transports must be authenticated").
   */
  constructor({ engine, keyShare, partyIndex, requests, transportFor, guard, problemWith = () => null, timeoutMs = 60_000 }) {
    Object.assign(this, { engine, keyShare, partyIndex, requests, transportFor, guard, problemWith, timeoutMs });
    this.running = new Map(); // request id -> AbortController of a signing run this party is in
    requests.onMessage((message) => this.receive(message));
  }

  /** Signs `block` (block JSON, unsigned) with the parties `signers` (key indices, this one among them). */
  async sign(block, signers) {
    const requestId = crypto.randomUUID();
    this.requests.send({ to: null, payload: { kind: 'sign-block', requestId, block, signers } });
    return this.signAlongside({ requestId, block, signers });
  }

  receive({ from, payload }) {
    if (payload?.kind === 'refused') {
      this.running.get(payload.requestId)?.abort(new Error(`party ${from} refused to sign: ${payload.reason}`));
      return;
    }
    if (payload?.kind !== 'sign-block' || !payload.signers.includes(this.partyIndex)) return;
    this.signAlongside(payload).catch(() => {}); // the refusal, if any, was sent from within
  }

  /** Takes part in one signing run, telling every other party at once if it will not. */
  async signAlongside({ requestId, block, signers }) {
    const refusal = new AbortController();
    this.running.set(requestId, refusal);
    try {
      const problem = this.problemWith(block);
      if (problem) throw new Error(problem);
      const signer = this.engine.signer({ keyShare: this.keyShare, partyIndex: this.partyIndex, signers, transportFor: this.transportFor, timeoutMs: this.timeoutMs, signal: refusal.signal });
      return await new BlockSigner({ key: new ThresholdBlockKey({ signer }), guard: this.guard }).sign(block);
    } catch (error) {
      if (!refusal.signal.aborted) this.requests.send({ to: null, payload: { kind: 'refused', requestId, reason: error.message } });
      throw refusal.signal.aborted ? refusal.signal.reason : error;
    } finally {
      this.running.delete(requestId);
    }
  }
}
