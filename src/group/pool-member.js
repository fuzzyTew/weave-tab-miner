// src/group/pool-member.js — one member's side of forming a cloud's pool key: keeping primes
// ready, offering to hold a share, proposing a committee, and making its share when named.
import { Bytes } from '../core/bytes.js';
import { Secp256k1Key } from '../wallet/secp256k1-key.js';
import { PoolFormation } from './pool-formation.js';

export class PoolMember {
  /**
   * Driven by the cloud's log (`log`, a CloudLog) and posting through `post(kind, data)`
   * (signed, as GroupPanel.postCloudEvent). `memberId` is this member (its log author id).
   *
   * `keys` keeps secrets on this device (async get/put: IndexedDB in a page): this
   * member's primes, made once (`makePrimes()`, minutes of work: run it in a worker), and
   * each key share it makes, under the formation's id. `makeKeyShare({ formationId,
   * partyIndex, partyCount, threshold, primes, members })` runs key making with the other
   * members (Cggmp24Engine.makeKeyShare over the session's channel for the formation) and
   * resolves this member's share; `publicKeyOf(share)` gives the key's public key (bytes).
   * `shareCounts()` gives each member's shares (for choosing the committee).
   *
   * `offering` says whether this member offers to hold a share; with it off, the member
   * only follows. step() does whatever is due now; call it when the log changes and
   * every `stepEveryMs`. `onStatus(text)` hears what it is doing.
   */
  constructor({ formation = new PoolFormation(), log, post, memberId, keys, makePrimes, makeKeyShare, publicKeyOf, shareCounts = () => new Map(), offering = true, founding = false, onStatus = () => {}, now = () => Date.now() }) {
    Object.assign(this, { formation, log, post, memberId, keys, makePrimes, makeKeyShare, publicKeyOf, shareCounts, offering, founding, onStatus, now });
    this.primes = null;
    this.makingPrimes = null;
    this.lastReadyAt = 0;
    this.joined = new Set(); // formation ids this member has run
    this.stepping = Promise.resolve();
  }

  /** The pool key as the log shows it, or null. */
  get poolKey() {
    return this.formation.poolKey(this.log.events);
  }

  /** This member's share of the pool key, or null when it holds none. */
  async poolKeyShare() {
    const key = this.poolKey;
    return key && key.members.includes(this.memberId) ? (await this.keys.get(`share/${key.formationId}`)) ?? null : null;
  }

  /**
   * Hands over and leaves: says "leaving", so the members staying form a key without this
   * one while its share can still sign the move of the balance, and stops offering. The
   * share stays here until the move is done (handedOver), and after, for a key that
   * comes back.
   */
  async leave() {
    this.offering = false;
    await this.post('leaving', {});
    this.onStatus('pool: leaving; the members staying are forming a key without this one');
  }

  /**
   * Whether this member is handed over: it holds no share of the current key, and
   * `balanceOf(address)` (winston, from the chain) is 0 at every older key it holds a share
   * of, so nothing still waits on its share.
   */
  async handedOver(balanceOf) {
    const keys = this.formation.keys(this.log.events);
    if (keys.at(-1)?.members.includes(this.memberId)) return false;
    for (const key of keys.slice(0, -1)) if (key.members.includes(this.memberId) && (await balanceOf(key.address)) > 0n) return false;
    return true;
  }

  /** Does what is due, one step at a time (a step started while another runs waits for it). */
  step() {
    this.stepping = this.stepping.then(() => this.stepNow()).catch((error) => this.onStatus(`pool: ${error.message}`));
    return this.stepping;
  }

  async stepNow() {
    if (this.offering && !(await this.ensurePrimes())) return;

    // Say "ready" again before the last one goes stale.
    if (this.offering && this.now() - this.lastReadyAt > this.formation.readyFreshMs / 2) {
      this.lastReadyAt = this.now();
      await this.post('ready', this.founding ? { founding: true } : {});
    }

    const proposal = this.offering ? this.formation.proposalFrom(this.memberId, this.log.events, this.shareCounts()) : null;
    if (proposal) {
      this.onStatus(`pool: proposing a key held by ${proposal.members.length}, any ${proposal.threshold} signing`);
      await this.post('propose', proposal);
    }

    const active = this.formation.activeProposal(this.log.events);
    if (active && active.members.includes(this.memberId) && !this.joined.has(active.formationId)) {
      this.joined.add(active.formationId);
      // Not awaited: making a key waits on the others, and the next steps go on meanwhile.
      this.makeShare(active).catch((error) => this.onStatus(`pool: key making for ${active.formationId.slice(0, 8)}… did not finish: ${error.message}`));
    }
  }

  /** This member's primes, made once and kept; null while they are being made. */
  async ensurePrimes() {
    this.primes ??= (await this.keys.get('primes')) ?? null;
    if (this.primes) return this.primes;
    if (!this.makingPrimes) {
      this.onStatus('pool: making this member\'s primes (a few minutes, once)');
      this.makingPrimes = (async () => {
        const primes = await this.makePrimes();
        await this.keys.put('primes', primes);
        this.primes = primes;
        this.onStatus('pool: primes made; offering to hold a share of the pool key');
        this.step();
      })();
      this.makingPrimes.catch((error) => {
        this.makingPrimes = null;
        this.onStatus(`pool: primes could not be made: ${error.message}`);
      });
    }
    return null;
  }

  /** Runs key making for `proposal` and reports the key it found. */
  async makeShare(proposal) {
    if (proposal.members.length === 1) return this.makeFounderKey(proposal);
    const partyIndex = proposal.members.indexOf(this.memberId);
    this.onStatus(`pool: making a key with ${proposal.members.length - 1} other member(s)`);
    const primes = await this.ensurePrimes();
    if (!primes) throw new Error('this member\'s primes are not made yet');
    const share = await this.makeKeyShare({ formationId: proposal.formationId, partyIndex, partyCount: proposal.members.length, threshold: proposal.threshold, primes, members: proposal.members });
    await this.keys.put(`share/${proposal.formationId}`, share);
    const publicKey = this.publicKeyOf(share);
    const address = PoolFormation.addressOf(publicKey);
    await this.post('keymade', { formationId: proposal.formationId, address, publicKey: Bytes.toHex(publicKey) });
    this.onStatus(`pool: share made; the key's address is ${address.slice(0, 8)}…`);
  }

  /**
   * A founder's key: one member alone holds the whole key (no threshold run), kept as
   * `share/<formation id>` = { founderSecretKey (hex) }, so the account backup carries it
   * like any share. Signing with it is a LocalKeyParty's.
   */
  async makeFounderKey(proposal) {
    const key = Secp256k1Key.generate();
    await this.keys.put(`share/${proposal.formationId}`, { founderSecretKey: Bytes.toHex(key.secretKey) });
    const address = PoolFormation.addressOf(key.ownerBytes);
    await this.post('keymade', { formationId: proposal.formationId, address, publicKey: Bytes.toHex(key.ownerBytes) });
    this.onStatus(`pool: founded alone; the founder key's address is ${address.slice(0, 8)}…; it becomes a shared key as others join`);
  }
}
