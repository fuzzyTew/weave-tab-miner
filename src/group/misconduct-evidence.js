// src/group/misconduct-evidence.js — proof that a member misbehaved, which every other member
// (and other groups) can check for themselves instead of trusting whoever accuses.
import { Bytes } from '../core/bytes.js';

export class MisconductEvidence {
  /**
   * Evidence as Cggmp24Engine's MisconductError carries it: { kind:
   * 'bad-partial-signature', accused (key index), signers, presignaturePublic, partials,
   * message (base64url) }. Only public values: the presignature's commitments, not its
   * secret part. `engine` is a Cggmp24Engine (its combining names the signer whose
   * partial fails its commitment).
   */
  static KINDS = ['bad-partial-signature'];

  /** Whether `evidence` proves what it claims: null if it does, else why not. */
  static problem(evidence, engine) {
    if (!MisconductEvidence.KINDS.includes(evidence?.kind)) return `unknown kind of evidence: ${evidence?.kind}`;
    const position = evidence.signers.indexOf(evidence.accused);
    if (position < 0) return 'the accused was not among the signers';
    if (!Array.isArray(evidence.partials) || evidence.partials.length !== evidence.signers.length) return 'the evidence does not hold every signer\'s partial signature';
    const message = Bytes.fromBase64Url(evidence.message);
    try {
      engine.bindings.combinePartialSignatures(JSON.stringify(evidence.presignaturePublic), JSON.stringify(evidence.partials), message);
      return 'the partial signatures combine: nobody cheated';
    } catch (error) {
      const named = /signer position ([\d, ]+)/.exec(String(error.message ?? error));
      if (!named) return `the evidence could not be checked: ${error.message ?? error}`;
      return named[1].split(',').map(Number).includes(position) ? null : 'the partial that fails is not the accused\'s';
    }
  }
}
