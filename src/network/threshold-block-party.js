// src/network/threshold-block-party.js — one device's part in signing with a key held as
// shares: asking the others to sign a block it mined (or a transaction, such as a payout),
// and signing alongside them when they ask, each checking what it signs for itself.
import { BlockSigner } from '../blocks/signer.js';
import { ThresholdBlockKey } from '../threshold/threshold-key.js';
import { DataTransaction } from '../wallet/transaction.js';

export class ThresholdBlockParty {
  /**
   * Party `partyIndex` (its index at key generation) of a shared block key. `engine` is a
   * Cggmp24Engine and `keyShare` this party's share. `requests` is a transport among all
   * the parties, numbered by key index, carrying requests and refusals;
   * `transportFor(runIdHex, position, signers)` gives the transport for one protocol run,
   * its parties numbered by position in `signers` (ChannelMux.transportFor, between devices).
   * `guard` is this device's DoubleSigningGuard: every party checks it before taking
   * part, so no quorum can sign two blocks for one place in the chain while enough
   * guards are honest. `problemWith(block)` answers (or resolves) why this party will not
   * sign a block (text) or null. There is no default, so each party decides: among one
   * person's own devices `() => null` will do; among strangers use checkingSolutions,
   * since a signed junk block still uses up its height in every honest guard.
   *
   * `presignatures` (a PresignatureStore, or null) holds presignatures made ahead with
   * keepPresigned: with one for the signers, a block is signed in one round (milliseconds)
   * instead of every round (seconds). A block found while none is ready, or that another
   * signer has no copy of, is signed the slow way. Presigning takes at most
   * `presignDutyCycle` of one core (a quarter by default: minutes of work, made ahead,
   * while the device is used as normal); signing a found block takes all it needs.
   *
   * `transactionProblemWith(transactionJson)` answers (or resolves) why this party will not
   * sign a transaction (text) or null; by default it signs none, since a transaction moves
   * the group's money: a payout's policy checks it against this party's own ledger.
   *
   * `onEvidence(evidence)` hears proof of a member's misconduct, found here or sent by
   * another party with its refusal: unverified, so pass it to GroupMembership, which
   * checks it before acting.
   *
   * Messages on `requests`: { kind: 'sign-block', requestId, block, signers,
   * presignatureId (or null) }, the same with kind 'sign-transaction' and `transaction`
   * (DataTransaction.fieldsJson with data) for `block`, { kind: 'presign', requestId,
   * signers } and { kind:
   * 'refused', requestId, reason, evidence (or absent) }. The transport must authenticate senders and should
   * encrypt (docs/ARCHITECTURE.md, "Transports must be authenticated").
   */
  constructor({ engine, keyShare, partyIndex, requests, transportFor, guard, presignatures = null, problemWith, transactionProblemWith = () => 'this party signs no transactions', onEvidence = () => {}, timeoutMs = 60_000, presignDutyCycle = 0.25 }) {
    if (typeof problemWith !== 'function') throw new Error('problemWith is required: () => null to sign every block, or ThresholdBlockParty.checkingSolutions');
    Object.assign(this, { engine, keyShare, partyIndex, requests, transportFor, guard, presignatures, problemWith, transactionProblemWith, onEvidence, timeoutMs, presignDutyCycle });
    this.running = new Map(); // request id -> AbortController of a run this party is in
    requests.onMessage((message) => this.receive(message));
  }

  /** Signs `block` (block JSON, unsigned) with the parties `signers` (key indices, this one among them). */
  async sign(block, signers) {
    const presignatureId = this.presignatures?.firstIdFor(signers) ?? null;
    try {
      return await this.request({ kind: 'sign-block', block, signers, presignatureId });
    } catch (error) {
      // A signer without that presignature: every copy used here is gone, so sign afresh.
      if (!presignatureId || !/holds no presignature/.test(error.message)) throw error;
      return this.request({ kind: 'sign-block', block, signers, presignatureId: null });
    }
  }

  /**
   * Signs `transaction` (DataTransaction.fieldsJson with `data`) with the parties
   * `signers`; resolves the signed transaction's JSON, as POST /tx takes it.
   */
  async signTransaction(transaction, signers) {
    const presignatureId = this.presignatures?.firstIdFor(signers) ?? null;
    try {
      return await this.request({ kind: 'sign-transaction', transaction, signers, presignatureId });
    } catch (error) {
      if (!presignatureId || !/holds no presignature/.test(error.message)) throw error;
      return this.request({ kind: 'sign-transaction', transaction, signers, presignatureId: null });
    }
  }

  /**
   * Makes presignatures until this party holds `count` for each set in `signerSets` (key
   * indices, this party in each). Call it when mining starts and after each block: it
   * costs about one signing's work per presignature, while nothing is waiting on it.
   */
  async keepPresigned(signerSets, count = 1) {
    for (const signers of signerSets) {
      while (this.presignatures.countFor(signers) < count) await this.request({ kind: 'presign', signers });
    }
  }

  /** Asks the other signers to run `request` (see the constructor) and runs this party's side. */
  request(request) {
    const payload = { ...request, requestId: crypto.randomUUID() };
    this.requests.send({ to: null, payload });
    return this.joinRun(payload);
  }

  receive({ from, payload }) {
    if (payload?.kind === 'refused') {
      if (payload.evidence) this.onEvidence(payload.evidence);
      this.running.get(payload.requestId)?.abort(new Error(`party ${from} refused: ${payload.reason}`));
      return;
    }
    if (payload?.signers?.includes(this.partyIndex) && ThresholdBlockParty.WORK[payload.kind]) {
      this.joinRun(payload).catch(() => {}); // the refusal, if any, was sent from within
    }
  }

  /** The method that does each kind of request's work here. */
  static WORK = { 'sign-block': 'signBlock', 'sign-transaction': 'signTransactionHere', presign: 'presign' };

  /**
   * Runs this party's side of `request`, telling every other party at once if it fails
   * here, and stopping at once if another party says it failed there.
   */
  async joinRun(request) {
    const refusal = new AbortController();
    this.running.set(request.requestId, refusal);
    try {
      return await this[ThresholdBlockParty.WORK[request.kind]](request, refusal.signal);
    } catch (error) {
      if (error.evidence) this.onEvidence(error.evidence);
      if (!refusal.signal.aborted) this.requests.send({ to: null, payload: { kind: 'refused', requestId: request.requestId, reason: error.message, ...(error.evidence ? { evidence: error.evidence } : {}) } });
      throw refusal.signal.aborted ? refusal.signal.reason : error;
    } finally {
      this.running.delete(request.requestId);
    }
  }

  /** The group key, signing as this party among `signers` (one round with a presignature, else every round). */
  keyFor({ signers, presignatureId }, signal) {
    const shared = { keyShare: this.keyShare, partyIndex: this.partyIndex, signers, transportFor: this.transportFor, timeoutMs: this.timeoutMs, signal };
    const signer = presignatureId
      ? this.engine.presignedSigner({ ...shared, presignatures: this.presignatures, presignatureId })
      : this.engine.signer(shared);
    return new ThresholdBlockKey({ signer });
  }

  async signBlock({ block, signers, presignatureId = null }, signal) {
    const problem = await this.problemWith(block);
    if (problem) throw new Error(problem);
    return new BlockSigner({ key: this.keyFor({ signers, presignatureId }, signal), guard: this.guard }).sign(block);
  }

  async signTransactionHere({ transaction, signers, presignatureId = null }, signal) {
    const problem = await this.transactionProblemWith(transaction);
    if (problem) throw new Error(problem);
    const signed = await DataTransaction.fromJson(transaction).sign(this.keyFor({ signers, presignatureId }, signal));
    return signed.toJson();
  }

  /**
   * A problemWith that checks each block's solution (a BlockSolutionCheck) before signing,
   * refusing any block with a problem or with checks left unrun (its proofs, without a
   * block index). `seedFor(block)` resolves the VDF seed of the block's parent (from the
   * chain this device follows; H0 takes the parent's seed).
   */
  static checkingSolutions({ solutionCheck, seedFor }) {
    return async (block) => {
      const { problem, unchecked } = await solutionCheck.check(block, { seed: await seedFor(block) });
      if (problem) return `its solution fails: ${problem}`;
      return unchecked.length ? `its solution could not be fully checked: ${unchecked.join(', ')} not checked` : null;
    };
  }

  async presign({ requestId, signers }, signal) {
    const presignature = await this.engine.presign({
      keyShare: this.keyShare, partyIndex: this.partyIndex, signers, presignatureId: requestId,
      transport: this.transportFor(requestId, signers.indexOf(this.partyIndex), signers), timeoutMs: this.timeoutMs, signal, dutyCycle: this.presignDutyCycle,
    });
    this.presignatures.add({ id: requestId, signers, presignature });
  }
}
