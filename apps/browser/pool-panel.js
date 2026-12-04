// apps/browser/pool-panel.js — this tab's part in its cloud's pool key: offering to hold a
// share, following the key's forming, and mining for the key's address once it exists. Its
// methods are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { DoubleSigningGuard } from '../../src/blocks/signing-guard.js';
import { BrowserItemStorage } from '../../src/storage/browser-item-storage.js';
import { BlockSolutionCheck } from '../../src/blocks/solution-check.js';
import { Bytes } from '../../src/core/bytes.js';
import { PoolMember } from '../../src/group/pool-member.js';
import { PoolSigningService, RemoteBlockKey } from '../../src/group/pool-signing.js';
import { PoolLedger } from '../../src/group/pool-ledger.js';
import { PoolCommittees } from '../../src/group/pool-committees.js';
import { PoolSweep } from '../../src/group/pool-sweep.js';
import { LocalKeyParty } from '../../src/network/local-key-party.js';
import { Secp256k1Key } from '../../src/wallet/secp256k1-key.js';
import { WithdrawalPolicy } from '../../src/group/withdrawal-policy.js';
import { EarningsEstimate } from '../../src/mining/earnings-estimate.js';
import { ThresholdBlockParty } from '../../src/network/threshold-block-party.js';
import { CloudShare } from '../../src/group/cloud-share.js';
import { MiningIdentity } from '../../src/mining/identity.js';
import { BrowserObjectStore } from '../../src/storage/browser-object-store.js';
import { ThresholdEngineLoader } from './threshold-engine-loader.js';

export class PoolPanel {
  /**
   * Starts with joining a cloud (startPool). Until the cloud has a pool key, it mines to
   * the shared key, as before (step 1: shares recorded). Once a key is formed (PoolMember,
   * from the log), a tab mining for the shared key moves to the key's address, repacking
   * its data. Secrets (primes, key shares) stay in this browser's IndexedDB, never in the
   * log. STEP_MS: how often it looks for something due besides log changes.
   */
  static STEP_MS = 30_000;
  static KEY_MAKING_TIMEOUT_MS = 15 * 60_000; // aux info's proofs take minutes in WebAssembly
  static SIGNING_TIMEOUT_MS = 120_000;
  static BALANCE_EVERY_MS = 5 * 60_000; // the pool's balance, re-read now and then for the earnings shown // signing without a presignature: every round, seconds each
  static SWEEP_EVERY_MS = 60 * 60_000; // an older key's move, tried again after a failure or once confirmed
  static OFFERING = 'weave-tab-miner.offer-pool-share';
  static FOUNDING = 'weave-tab-miner.offer-founding';
  static SECRETS_DATABASE = 'weave-tab-miner-pool';

  /**
   * Whether this tab offers to found the pool alone when no one else is here: a founder
   * key held whole in this browser (PoolFormation's founder), which members trust until
   * others join and it becomes a shared key. Off unless turned on in Settings.
   */
  get offersFounding() {
    try {
      return localStorage.getItem(PoolPanel.FOUNDING) === 'yes';
    } catch {
      return false;
    }
  }

  set offersFounding(offers) {
    try {
      localStorage.setItem(PoolPanel.FOUNDING, offers ? 'yes' : 'no');
    } catch {
      // this visit only
    }
    if (this.poolMember) this.poolMember.founding = offers;
    this.poolMember?.step();
  }

  /** Whether this tab offers to hold a share of the pool key (making its primes: minutes of one core, in a worker, once). On unless turned off in Settings. */
  get offersPoolShare() {
    try {
      return localStorage.getItem(PoolPanel.OFFERING) !== 'no';
    } catch {
      return true;
    }
  }

  set offersPoolShare(offers) {
    try {
      localStorage.setItem(PoolPanel.OFFERING, offers ? 'yes' : 'no');
    } catch {
      // this visit only
    }
    if (this.poolMember) this.poolMember.offering = offers;
    this.poolMember?.step();
  }

  /**
   * The rules for money across committees (PoolCommittees): healthy older keys keep their
   * balance, up to its maxCommittees, and any healthy key pays withdrawals.
   */
  get poolCommittees() {
    this.poolCommitteesState ??= new PoolCommittees({ formation: this.poolMember.formation });
    return this.poolCommitteesState;
  }

  /** This browser's pool secrets (primes, key shares, the account backup's key), in IndexedDB. */
  get poolSecrets() {
    this.poolSecretsStore ??= new BrowserObjectStore({ databaseName: PoolPanel.SECRETS_DATABASE, storeName: 'secrets', log: (message) => this.view.log(message, 'warn') });
    return this.poolSecretsStore;
  }

  startPool() {
    if (this.poolMember || !this.cloud) return;
    this.engineLoader ??= new ThresholdEngineLoader();
    const secrets = this.poolSecrets;
    const channels = this.peerSession.channels;
    this.poolMember = new PoolMember({
      log: this.cloud.log, memberId: this.peerSession.selfId, keys: secrets, offering: this.offersPoolShare, founding: this.offersFounding,
      post: (kind, data) => this.postCloudEvent(kind, data),
      makePrimes: () => this.engineLoader.makePrimes(),
      makeKeyShare: async ({ formationId, partyIndex, partyCount, threshold, primes, members }) => {
        this.thresholdEngine = await this.engineLoader.engine();
        return this.thresholdEngine.makeKeyShare({
          executionId: formationId, partyIndex, partyCount, threshold, primes,
          transport: channels.transport(`pool/${formationId}`, members), timeoutMs: PoolPanel.KEY_MAKING_TIMEOUT_MS,
        });
      },
      publicKeyOf: (share) => this.thresholdEngine.publicKeyOf(share),
      shareCounts: () => new Map([...CloudShare.tally(this.cloud.log.events)].map(([id, entry]) => [id, entry.verified + entry.unverified])),
      onStatus: (text) => this.showPoolStatus(text),
    });
    setInterval(() => this.stepPool(), PoolPanel.STEP_MS);
    this.stepPool();
  }

  /** On each change to the log, and now and then: forming steps, then following the key. */
  async stepPool() {
    if (!this.poolMember) return;
    await this.poolMember.step();
    this.showPool();
    await this.preparePoolSigning().catch((error) => this.showPoolStatus(`pool: signing could not be set up: ${error.message}`));
    await this.sweepOlderKeys().catch((error) => this.showPoolStatus(`pool: older keys: ${error.message}`));
    await this.renewAccountBackup().catch((error) => this.view.log(`the account backup could not be renewed: ${error.message}`, 'warn'));
    await this.showHandOver();
    if (this.poolKeyAddress && Date.now() - (this.poolBalanceReadAt ?? 0) > PoolPanel.BALANCE_EVERY_MS) {
      this.poolBalanceReadAt = Date.now();
      await this.readPoolBalance().catch((error) => this.view.log(`the pool's balance could not be read: ${error.message}`, 'warn'));
    }
    this.showPayout();
    // Every key this tab holds a share of answers members asking it to sign (older keys pay withdrawals too).
    const services = [this.poolSigningService, ...[...(this.olderKeySignings?.values() ?? [])].map((signing) => signing.service)].filter(Boolean);
    for (const member of this.cloud.log.view().members) for (const service of services) service.listen(member.id);
    await this.followPoolKey();
  }

  /**
   * Gets ready to sign blocks with the current pool key: as a holder, a ThresholdBlockParty
   * among the holders and the service finders ask; for any member, the key it publishes
   * with (RemoteBlockKey), which asks the holders.
   */
  async preparePoolSigning() {
    const key = this.poolMember?.poolKey;
    if (!key || this.poolSigningFor === key.formationId) return;
    this.poolSigningFor = key.formationId;
    const share = await this.poolMember.poolKeyShare();
    const { service, remoteKey } = await this.signingFor(key, share, {
      problemWith: (block) => this.poolBlockProblem(block),
      ...this.withdrawalSigning(),
    });
    this.poolSigningService = service;
    this.poolBlockKey = remoteKey;
  }

  /**
   * The parts of signing that let a key pay withdrawals: each checked against this holder's
   * own ledger, read fresh each time (WithdrawalPolicy), and recorded paid in the log.
   * `otherwise` judges every other transaction.
   */
  withdrawalSigning(otherwise) {
    return {
      transactionProblemWith: new WithdrawalPolicy({ ledger: { withdrawable: (member) => this.poolLedger().withdrawable(member) }, walletOf: (member) => this.poolLedger().walletOf(member), ...(otherwise ? { otherwise } : {}) }).check,
      beforeTransaction: () => this.readPoolBalance(),
      onPaid: (record) => this.postCloudEvent('paid', record),
    };
  }

  /**
   * Signing with an older pool key (`key`), made once: as a holder, with this member's
   * share, signing withdrawals and the key's sweep (PoolSweep) but no blocks; for any
   * member, the RemoteBlockKey that asks its holders.
   */
  async olderKeySigning(key) {
    this.olderKeySignings ??= new Map(); // formation id -> { service, remoteKey }
    if (!this.olderKeySignings.has(key.formationId)) {
      const share = key.members.includes(this.peerSession.selfId) ? await this.poolMember.keys.get(`share/${key.formationId}`) : null;
      const sweep = new PoolSweep({ targetFor: (formationId) => this.poolCommittees.sweepTarget(this.cloud.log.events, this.poolMember.formation.keys(this.cloud.log.events).find((other) => other.formationId === formationId))?.address });
      this.olderKeySignings.set(key.formationId, await this.signingFor(key, share ?? null, {
        problemWith: () => 'an older pool key signs no blocks',
        ...this.withdrawalSigning(sweep.check),
      }));
    }
    return this.olderKeySignings.get(key.formationId);
  }

  /** Whether a member is reachable now: this tab, or one linked to it. */
  isMemberOnline(member) {
    return member === this.peerSession.selfId || this.peerSession.linkedMembers().includes(member);
  }

  /**
   * Signing with one key (`key`, from PoolFormation.keys): with this member's `share` of it,
   * a ThresholdBlockParty and a PoolSigningService under the given policies; for any
   * member, a RemoteBlockKey that asks the holders. Resolves { service (null without a
   * share), remoteKey }.
   */
  async signingFor(key, share, { problemWith, transactionProblemWith, beforeTransaction = async () => {}, onPaid = async () => {} }) {
    const selfId = this.peerSession.selfId;
    const channels = this.peerSession.channels;
    const isOnline = (member) => this.isMemberOnline(member);
    let service = null;
    if (share?.founderSecretKey) {
      // A founder key, held whole here: signed locally, under the same checks a committee's would make.
      const party = new LocalKeyParty({ key: new Secp256k1Key(Bytes.fromHex(share.founderSecretKey)), guard: new DoubleSigningGuard({ storage: new BrowserItemStorage({ databaseName: 'weave-tab-miner.signed-blocks' }) }), problemWith, transactionProblemWith });
      service = new PoolSigningService({ party, keyAddress: key.address, selfId, members: key.members, threshold: key.threshold, channels, isOnline, onStatus: (text) => this.showPoolStatus(text), beforeTransaction, onPaid });
    } else if (share) {
      this.thresholdEngine ??= await this.engineLoader.engine();
      const party = new ThresholdBlockParty({
        engine: this.thresholdEngine, keyShare: share, partyIndex: key.members.indexOf(selfId),
        requests: channels.transport(`pool/requests/${key.formationId}`, key.members), transportFor: channels.transportFor(key.members),
        guard: new DoubleSigningGuard({ storage: new BrowserItemStorage({ databaseName: 'weave-tab-miner.signed-blocks' }) }), problemWith, transactionProblemWith,
        timeoutMs: PoolPanel.SIGNING_TIMEOUT_MS,
      });
      service = new PoolSigningService({ party, keyAddress: key.address, selfId, members: key.members, threshold: key.threshold, channels, isOnline, onStatus: (text) => this.showPoolStatus(text), beforeTransaction, onPaid });
    }
    const remoteKey = new RemoteBlockKey({
      publicKey: Bytes.fromHex(key.publicKey), addressBytes: Bytes.fromBase64Url(key.address), selfId, channels, localService: service,
      holderOrder: () => [...key.members].sort((a, b) => Number(isOnline(b)) - Number(isOnline(a))),
    });
    return { service, remoteKey };
  }

  /**
   * Older pool keys this member holds a share of (a key from before the current one, such
   * as a group's that came back after another formed its own) move their balance to the
   * current key (PoolSweep): each holder signs only that. One holder starts it, the lowest
   * id online, at most every SWEEP_EVERY_MS per key; the others' parties sign when asked.
   */
  async sweepOlderKeys() {
    const keys = this.poolMember?.formation.keys(this.cloud.log.events) ?? [];
    if (keys.length < 2) return;
    const selfId = this.peerSession.selfId;
    this.sweepTriedAt ??= new Map(); // formation id -> when this tab last tried
    for (const key of keys.slice(0, -1)) {
      if (!key.members.includes(selfId)) continue;
      if (!(await this.olderKeySigning(key)).service) continue; // its share is not on this device
      const target = this.poolCommittees.sweepTarget(this.cloud.log.events, key);
      if (!target) continue; // a healthy older key keeps its balance (PoolCommittees)
      if (PoolSweep.initiator(key.members, (member) => this.isMemberOnline(member)) !== selfId) continue;
      if (Date.now() - (this.sweepTriedAt.get(key.formationId) ?? 0) < PoolPanel.SWEEP_EVERY_MS) continue;
      this.sweepTriedAt.set(key.formationId, Date.now());
      try {
        const balance = await this.gateway.balanceWinston(key.address);
        if (balance === 0n) continue;
        const [anchor, fee] = await Promise.all([this.gateway.transactionAnchor(), this.gateway.priceWinston(0, target.address)]);
        const transaction = PoolSweep.transaction({ formationId: key.formationId, toAddress: target.address, balanceWinston: balance, feeWinston: fee, anchor });
        if (!transaction) continue;
        this.showPoolStatus(`pool: moving ${balance} winston from an older key ${key.address.slice(0, 8)}… to the current one`);
        const signed = await this.olderKeySignings.get(key.formationId).remoteKey.signTransaction(transaction);
        await this.gateway.postTransaction(signed);
        this.view.log(`moved ${signed.quantity} winston from the older pool key ${key.address} to ${target.address} (transaction ${signed.id})`, 'good');
      } catch (error) {
        this.view.log(`the older pool key ${key.address.slice(0, 8)}… could not move its balance yet: ${error.message}`, 'warn');
      }
    }
  }

  /**
   * The pool's balance, as the chain says now (each holder reads its own): every standing
   * key's, kept by address in poolBalances, and their sum.
   */
  async readPoolBalance() {
    const keys = this.poolMember?.formation.keys(this.cloud.log.events) ?? [];
    if (!keys.length) return this.poolBalanceWinston ?? 0n;
    const balances = await Promise.all(keys.map(async (key) => [key.address, await this.gateway.balanceWinston(key.address)]));
    this.poolBalances = new Map(balances);
    this.poolBalanceWinston = this.poolCommittees.totalBalance(this.cloud.log.events, this.poolBalances);
    return this.poolBalanceWinston;
  }

  /**
   * The ledger this tab's log gives (PoolLedger): shares for the shared key (before the
   * first pool key) and for every pool key count; holders' "paid" records count.
   */
  poolLedger() {
    const keys = this.poolMember?.formation.keys(this.cloud.log.events) ?? [];
    return PoolLedger.fromLog(this.cloud.log.events, {
      countedAddresses: new Set([this.sharedKeyAddress(), ...keys.map((key) => key.address)]),
      holderIds: new Set(keys.flatMap((key) => key.members)),
      balanceWinston: this.poolBalanceWinston ?? 0n,
    });
  }

  /** Registers this member's payout wallet in the log: withdrawals go there only. */
  async registerPayoutWallet() {
    const address = this.view.elements.payoutWalletInput.value.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(address)) {
      this.view.setText('payoutStatus', 'A wallet address is 43 letters, digits, - and _.');
      return;
    }
    await this.postCloudEvent('wallet', { address });
    this.view.setText('payoutStatus', `Withdrawals will go to ${address}.`);
    this.showPayout();
  }

  /**
   * Withdraws what this member may: drawn up here, paid by a healthy pool key that holds
   * enough, or in part by the one holding most (PoolCommittees.payment), signed by that
   * key's holders (each checking its own ledger), posted to Arweave.
   */
  async withdrawEarnings() {
    const selfId = this.peerSession.selfId;
    const ledger = this.poolLedger();
    const wallet = ledger.walletOf(selfId);
    try {
      if (!this.poolKeyAddress || !this.poolBlockKey) throw new Error('the cloud has no pool key yet: until it forms, its mining goes to the shared key, which anyone can spend');
      if (!wallet) throw new Error('register a payout wallet first');
      await this.readPoolBalance();
      const fresh = this.poolLedger();
      const [anchor, fee] = await Promise.all([this.gateway.transactionAnchor(), this.gateway.priceWinston(0, wallet)]);
      // A little under the limit: holders read the balance a few blocks apart.
      const wanted = (fresh.withdrawable(selfId) * 99n) / 100n;
      if (wanted <= fee) throw new Error(`what you may withdraw now (${wanted} winston) does not cover the network's fee`);
      const payment = this.poolCommittees.payment(this.cloud.log.events, wanted, this.poolBalances ?? new Map(), fee);
      if (!payment || payment.winston <= 0n) throw new Error('no healthy pool key holds enough to pay a withdrawal yet');
      const winston = payment.winston;
      const signingKey = payment.key.formationId === this.poolMember.poolKey.formationId ? this.poolBlockKey : (await this.olderKeySigning(payment.key)).remoteKey;
      const part = winston < wanted ? ` (part of ${EarningsEstimate.microAr(Number(wanted)).toFixed(3)} µAR: no one key holds it all; withdraw again for the rest)` : '';
      this.view.setText('payoutStatus', `Asking the holders of pool key ${payment.key.address.slice(0, 8)}… to sign a withdrawal of ${EarningsEstimate.microAr(Number(winston)).toFixed(3)} µAR${part}…`);
      const signed = await signingKey.signTransaction(PoolLedger.withdrawalTransaction({ memberId: selfId, wallet, winston, anchor, rewardWinston: fee }));
      await this.gateway.postTransaction(signed);
      this.view.setText('payoutStatus', `Sent ${EarningsEstimate.microAr(Number(winston)).toFixed(3)} µAR to ${wallet}: transaction ${signed.id}.`);
      this.view.log(`withdrew ${winston} winston to ${wallet} (transaction ${signed.id})`, 'good');
    } catch (error) {
      this.view.setText('payoutStatus', `Not withdrawn: ${error.message}`);
    }
    this.showPayout();
  }

  /** This member's earnings, as this tab's ledger shows them. */
  showPayout() {
    if (!this.cloud) return;
    const ledger = this.poolLedger();
    const selfId = this.peerSession.selfId;
    const microAr = (winston) => `${EarningsEstimate.microAr(Number(winston)).toFixed(3)} µAR`;
    const earned = ledger.earned.get(selfId) ?? 0;
    const withdrawn = ledger.withdrawn.get(selfId) ?? 0n;
    this.view.setText('payoutSummary', `Earned ${microAr(earned)} (the expected value of your shares); withdrawn ${microAr(withdrawn)}; ${this.poolKeyAddress ? `you may withdraw ${microAr(ledger.withdrawable(selfId))} now, from a pool balance of ${microAr(this.poolBalanceWinston ?? 0n)}` : 'withdrawals open once the cloud has formed its pool key'}.`);
    const wallet = ledger.walletOf(selfId);
    if (wallet && !this.view.elements.payoutWalletInput.value) this.view.elements.payoutWalletInput.value = wallet;
  }

  /**
   * Why this holder will not sign a block found for the pool: its solution fails a check
   * this tab can make (BlockSolutionCheck, with the seed of the block it is on). Parts it
   * cannot check (a parent it has not seen, say) do not stop it: the cloud trusts its
   * members to follow the protocol for now, and every holder's guard still refuses a
   * second block at one height.
   */
  async poolBlockProblem(block) {
    if (!this.session || block.previous_block !== this.block?.indep_hash) return null;
    this.poolSolutionCheck ??= new BlockSolutionCheck({ h0Hasher: this.h0Hasher, entropySource: this.entropySource, rules: this.network.rules });
    const { problem } = await this.poolSolutionCheck.check(block, { seed: this.session.seed });
    return problem ? `its solution fails: ${problem}` : null;
  }

  /** The pool key's address once formed (the cloud's own), else null. */
  get poolKeyAddress() {
    return this.poolMember?.poolKey?.address ?? null;
  }

  /**
   * Moves mining to the pool key's address when this tab mines for the cloud through the
   * shared key, or for an earlier pool key: the shared key's chunks are repacked for it.
   */
  async followPoolKey() {
    const address = this.poolKeyAddress;
    if (!address || this.identity?.address === address || this.followingPoolKey) return;
    const minedFor = this.identity?.address;
    const formerPool = minedFor === this.sharedKeyAddress() || this.poolMember.formation.keys(this.cloud.log.events).some((key) => key.address === minedFor);
    if (!formerPool) return; // mining for an address of its own: left alone
    this.followingPoolKey = true;
    try {
      const wasRunning = this.running;
      if (wasRunning) this.stop();
      await this.setIdentity(MiningIdentity.fromAddress(address), 'the cloud\'s pool key: held in shares by its committee, any majority of whom can sign');
      this.view.log(`mining moves to the cloud's pool key, ${address}; repacking this tab's data for it`);
      await this.repackFrom(minedFor);
      if (wasRunning) await this.start();
    } finally {
      this.followingPoolKey = false;
    }
  }

  showPoolStatus(text) {
    this.view.setText('poolStatus', text);
    this.view.log(text);
  }

  showPool() {
    const key = this.poolMember?.poolKey;
    const holding = key?.members.includes(this.peerSession.selfId);
    const health = this.poolMember?.formation.health(this.cloud.log.events);
    const state = health ? `; ${health.readyHolders} of its holders are here now (${health.state}${health.state === 'healthy' ? '' : health.state === 'at risk' ? ': with a better committee ready, a new key forms while this one can still sign the move' : ': it cannot sign until enough holders return'})` : '';
    const founder = key?.members.length === 1 ? `; a founder key: members trust ${holding ? 'this tab' : 'its founder'} until others join and it becomes a shared key` : '';
    this.view.setText('poolAddress', key ? `${key.address} — held by ${key.members.length}, any ${key.threshold} signing${holding ? '; this tab holds a share' : ''}${founder}${state}` : 'not formed yet: the cloud mines to the shared key, recording each member\'s shares');
  }

  /**
   * "Hand over and leave (no penalty)": the members staying form a key without this one,
   * and this tab stays to sign the move of the balance; it says when the tab may close.
   * A holder that just closes its tab instead is chosen for committees only after others,
   * for a while (PoolFormation's vanished holders). It stops offering a share, here and on
   * later visits (Settings turns it back on).
   */
  async handOverAndLeave() {
    if (!this.poolMember) {
      this.view.setText('leaveStatus', 'This tab is not in a cloud: it can close now.');
      return;
    }
    this.offersPoolShare = false;
    this.view.elements.offerPoolShareInput.checked = false;
    await this.poolMember.leave();
    this.leavingSince = Date.now();
    this.view.setText('leaveStatus', 'Handing over: waiting for the members staying to form a key without this tab, then for the balance to move to it. Keep this tab open until this says it can close.');
    await this.stepPool();
  }

  /** While leaving: whether the hand-over is done, said in the leave status. */
  async showHandOver() {
    if (!this.leavingSince || !this.poolMember) return;
    const done = await this.poolMember.handedOver((address) => this.gateway.balanceWinston(address)).catch(() => false);
    if (done) {
      this.view.setText('leaveStatus', 'Handed over: nothing waits on this tab\'s share any more. It can close now, with no penalty.');
    } else if (!this.poolMember.formation.committee(this.cloud.log.events, new Map())) {
      this.view.setText('leaveStatus', `Not enough members are here to take over yet (at least ${this.poolMember.formation.minMembers} must be ready besides this tab). Closing now leaves the pool key's balance waiting until enough of its holders return; staying open lets others take over as they arrive.`);
    }
  }
}
