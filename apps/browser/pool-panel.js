// apps/browser/pool-panel.js — this tab's part in its cloud's pool key: offering to hold a
// share, following the key's forming, and mining for the key's address once it exists. Its
// methods are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { DoubleSigningGuard, MemoryStorage } from '../../src/blocks/signing-guard.js';
import { BlockSolutionCheck } from '../../src/blocks/solution-check.js';
import { Bytes } from '../../src/core/bytes.js';
import { PoolMember } from '../../src/group/pool-member.js';
import { PoolSigningService, RemoteBlockKey } from '../../src/group/pool-signing.js';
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
  static SIGNING_TIMEOUT_MS = 120_000; // signing without a presignature: every round, seconds each
  static OFFERING = 'weave-tab-miner.offer-pool-share';
  static SECRETS_DATABASE = 'weave-tab-miner-pool';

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

  startPool() {
    if (this.poolMember || !this.cloud) return;
    this.engineLoader ??= new ThresholdEngineLoader();
    const secrets = new BrowserObjectStore({ databaseName: PoolPanel.SECRETS_DATABASE, storeName: 'secrets', log: (message) => this.view.log(message, 'warn') });
    const channels = this.peerSession.channels;
    this.poolMember = new PoolMember({
      log: this.cloud.log, memberId: this.peerSession.selfId, keys: secrets, offering: this.offersPoolShare,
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
    for (const member of this.cloud.log.view().members) this.poolSigningService?.listen(member.id);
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
    const selfId = this.peerSession.selfId;
    const channels = this.peerSession.channels;
    const isOnline = (member) => member === selfId || this.peerSession.linkedMembers().includes(member);
    this.poolSigningService = null;
    const share = await this.poolMember.poolKeyShare();
    if (share) {
      this.thresholdEngine ??= await this.engineLoader.engine();
      const party = new ThresholdBlockParty({
        engine: this.thresholdEngine, keyShare: share, partyIndex: key.members.indexOf(selfId),
        requests: channels.transport(`pool/requests/${key.formationId}`, key.members), transportFor: channels.transportFor(key.members),
        guard: new DoubleSigningGuard({ storage: MemoryStorage.browserOrMemory() }), problemWith: (block) => this.poolBlockProblem(block),
        timeoutMs: PoolPanel.SIGNING_TIMEOUT_MS,
      });
      this.poolSigningService = new PoolSigningService({ party, selfId, members: key.members, threshold: key.threshold, channels, isOnline, onStatus: (text) => this.showPoolStatus(text) });
    }
    const publicKey = Bytes.fromHex(key.publicKey);
    this.poolBlockKey = new RemoteBlockKey({
      publicKey, addressBytes: Bytes.fromBase64Url(key.address), selfId, channels, localService: this.poolSigningService,
      holderOrder: () => [...key.members].sort((a, b) => Number(isOnline(b)) - Number(isOnline(a))),
    });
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
    this.view.setText('poolAddress', key ? `${key.address} — held by ${key.members.length}, any ${key.threshold} signing${holding ? '; this tab holds a share' : ''}` : 'not formed yet: the cloud mines to the shared key, recording each member\'s shares');
  }
}
