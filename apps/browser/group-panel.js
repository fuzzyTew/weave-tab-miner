// apps/browser/group-panel.js — linking this tab with other devices (PeerSession): invite
// codes, who is linked, and a hello to check the links. Mining together with a group key
// builds on these links. Its methods are mixed into BrowserNodeApp (see app.js), so `this`
// is the app.
import { Bytes } from '../../src/core/bytes.js';
import { CloudLog } from '../../src/group/cloud-log.js';
import { BrowserObjectStore } from '../../src/storage/browser-object-store.js';
import { EarningsEstimate } from '../../src/mining/earnings-estimate.js';
import { CloudShare } from '../../src/group/cloud-share.js';
import { ShareAudit } from '../../src/group/share-audit.js';
import { ChunkPacker, Replica29Layout } from '../../src/mining/packing.js';
import { MiningIdentity } from '../../src/mining/identity.js';
import { CloudLogSync } from '../../src/group/cloud-log-sync.js';
import { PeerSession } from '../../src/peers/peer-session.js';
import { TrysteroMesh } from '../../src/peers/trystero-mesh.js';
import { Secp256k1Key } from '../../src/wallet/secp256k1-key.js';

export class GroupPanel {
  /**
   * Linking with other devices (by invite codes) and joining a mining cloud (through its
   * server): the page's side of PeerSession and CloudLog.
   */
  static MEMBER_KEY = 'weave-tab-miner.member-key';
  static CLOUD_SETTINGS = 'weave-tab-miner.cloud-settings';
  static JOIN_ON_START = 'weave-tab-miner.join-cloud-on-start';
  static CLOUD_DATABASE = 'weave-tab-miner-cloud';
  static CLOUD_LOG = 'weave-tab-miner.cloud-log';
  /** This app's name among Trystero's users: rooms of the same name in other apps are other rooms. */
  static APP_ID = 'fuzzytew.github.io/weave-tab-miner';

  /** Shows where the cloud named in the field meets (TrysteroMesh's meeting place), as the name is typed. */
  showCloudMeetingPlace() {
    const name = this.view.elements.cloudName.value.trim() || 'public';
    this.view.setText('cloudMeetingPlace', TrysteroMesh.meetingPlaceText({ appId: GroupPanel.APP_ID, roomId: name }));
  }
  static STATUS_EVERY_MS = 60_000;
  static LOG_EVERY_MS = 15_000;

  /**
   * This tab's member key: kept in this browser, so coming back is coming back as the same
   * member, with its history. It names this tab to peers and signs what it says; it holds
   * no funds, unlike the mining key. loadMemberKey() reads or makes it; until that has run,
   * a key made here stands in, and loadMemberKey keeps it.
   */
  get memberKey() {
    this.memberKeyHeld ??= Secp256k1Key.generate();
    return this.memberKeyHeld;
  }

  /**
   * Reads this browser's member key, or saves a new one, in IndexedDB (cloudRecords), which
   * commits each write: localStorage lost late writes when the page was opened from disk
   * (docs/TODO.md), and a lost key is a new member. A key an earlier visit kept in
   * localStorage moves across. Runs once; later calls wait on the first.
   */
  loadMemberKey() {
    this.memberKeyLoading ??= (async () => {
      let saved = await this.cloudRecords.get(GroupPanel.MEMBER_KEY);
      let old = null;
      try {
        old = localStorage.getItem(GroupPanel.MEMBER_KEY);
      } catch {
        // storage refused
      }
      saved ??= old;
      // The saved key wins over a stand-in, unless a session already speaks as the stand-in.
      if (saved && !this.peerSessionMade) this.memberKeyHeld = new Secp256k1Key(Bytes.fromHex(saved));
      else if (saved && saved !== Bytes.toHex(this.memberKey.secretKey)) this.view.log('a link was made before the saved member key loaded, so this visit speaks as a new member', 'warn');
      const stored = saved === Bytes.toHex(this.memberKey.secretKey) && !old ? true : await this.cloudRecords.put(GroupPanel.MEMBER_KEY, Bytes.toHex(this.memberKey.secretKey));
      if (stored && old) {
        try {
          localStorage.removeItem(GroupPanel.MEMBER_KEY);
        } catch {
          // left where it was
        }
      }
      if (!stored) this.view.log('this browser would not keep the member key: it is for this visit only', 'warn');
      return this.memberKey;
    })();
    return this.memberKeyLoading;
  }

  /** Puts the last cloud joined back in the cloud fields. */
  restoreCloudField() {
    try {
      const { name = 'public', serverUrl = '', relayUrls = [] } = JSON.parse(localStorage.getItem(GroupPanel.CLOUD_SETTINGS) ?? '{}');
      Object.assign(this.view.elements.cloudName, { value: name });
      Object.assign(this.view.elements.cloudUrl, { value: serverUrl });
      Object.assign(this.view.elements.cloudRelays, { value: relayUrls.join(' ') });
    } catch {
      // nothing remembered
    }
    this.showCloudMeetingPlace();
    this.view.elements.cloudName.addEventListener('input', () => this.showCloudMeetingPlace());
  }

  async forgetMemberKey() {
    try {
      localStorage.removeItem(GroupPanel.MEMBER_KEY);
    } catch {
      // nothing kept there
    }
    await this.cloudRecords.delete(GroupPanel.MEMBER_KEY);
    this.setGroupStatus('This tab\'s member key is forgotten; reload for a new one.');
  }

  /** This tab's peer session, made on first use (or remade to join a cloud, with `relayUrl`). */
  makePeerSession(options = {}) {
    this.peerSessionMade?.close();
    this.peerSessionMade = new PeerSession({ identity: this.memberKey, ...options });
    this.peerSessionMade.onLinksChanged(() => this.refreshGroupPanel());
    this.peerSessionMade.onMessage(({ from, message }) => {
      if (message?.kind === 'hello') this.setGroupStatus(`${GroupPanel.shortId(from)} says hello.`);
    });
    this.view.setText('memberId', GroupPanel.shortId(this.peerSessionMade.selfId));
    return this.peerSessionMade;
  }

  get peerSession() {
    if (!this.peerSessionMade) {
      this.makePeerSession();
    }
    return this.peerSessionMade;
  }

  static shortId(memberId) {
    return `${memberId.slice(0, 10)}…`;
  }

  setGroupStatus(text) {
    this.view.setText('groupStatus', text);
  }

  async makeInviteCode() {
    this.setGroupStatus('Making an invite code (a second or two)…');
    this.view.elements.groupCodeOut.value = await this.peerSession.invite();
    this.setGroupStatus('Send this code to the other device; paste its reply code below.');
  }

  async useGroupCode() {
    const code = this.view.elements.groupCodeIn.value.trim();
    if (!code) return this.setGroupStatus('Paste a code first.');
    try {
      const result = await this.peerSession.useCode(code);
      this.view.elements.groupCodeIn.value = '';
      if (result.reply) {
        this.view.elements.groupCodeOut.value = result.reply;
        this.setGroupStatus('That was an invite: send this reply code back. You link once they paste it.');
      } else {
        this.setGroupStatus(`Linking to ${GroupPanel.shortId(result.linked)}…`);
      }
    } catch (error) {
      this.setGroupStatus(`That code did not work: ${error.message}`);
    }
  }

  async sayHello() {
    if (!this.peerSession.linkedMembers().length) return this.setGroupStatus('No devices linked yet.');
    await this.peerSession.send(null, { kind: 'hello' });
    this.setGroupStatus(`Said hello to ${this.peerSession.linkedMembers().length} linked device(s).`);
  }

  refreshGroupPanel() {
    const linked = this.peerSession.linkedMembers();
    const direct = new Set(this.peerSession.directMembers());
    this.view.setText('groupLinked', linked.length ? linked.map((memberId) => `${GroupPanel.shortId(memberId)}${direct.has(memberId) ? '' : ' (by relay)'}`).join(', ') : 'none yet');
  }

  /**
   * Joins the cloud named in the cloud field: meets its members in a Trystero room through
   * public Nostr relays (or the relays given under advanced options), with no server of
   * ours; reports this tab's mining every minute; and keeps the cloud's log with the other
   * members, each device holding its own copy. A cloud server, if one is given, adds a
   * relay for networks that block direct links and a copy of the log that never sleeps.
   */
  /** Where the member key and clouds' logs are kept in this browser: IndexedDB, which commits each write (localStorage can lose late ones). */
  get cloudRecords() {
    this.cloudRecordsStore ??= new BrowserObjectStore({ databaseName: GroupPanel.CLOUD_DATABASE, storeName: 'records', log: (message) => this.view.log(message, 'warn') });
    return this.cloudRecordsStore;
  }

  /** Earlier visits kept the log in localStorage: moves it across once, if IndexedDB has none yet. */
  async moveCloudLogToIndexedDb(storageKey) {
    try {
      const old = localStorage.getItem(storageKey);
      if (old === null) return;
      if (!(await this.cloudRecords.get(storageKey)) && (await this.cloudRecords.put(storageKey, JSON.parse(old)))) localStorage.removeItem(storageKey);
    } catch (error) {
      this.view.log(`the earlier copy of the cloud's log could not be moved: ${error.message}`, 'warn');
    }
  }

  /** Whether each start also joins the public cloud: yes unless the person said no (the welcome, or Settings). */
  get joinsCloudOnStart() {
    try {
      return localStorage.getItem(GroupPanel.JOIN_ON_START) !== 'no';
    } catch {
      return true;
    }
  }

  set joinsCloudOnStart(joins) {
    this.view.elements.cloudOnStartInput.checked = joins;
    try {
      localStorage.setItem(GroupPanel.JOIN_ON_START, joins ? 'yes' : 'no');
    } catch {
      // applies to this visit
    }
  }

  /** On a start: joins the cloud, when that is the choice and it is not joined already. */
  joinCloudOnStart() {
    if (this.joinsCloudOnStart && !this.cloud && !this.cloudJoining) this.joinCloud();
  }

  async joinCloud() {
    const name = this.view.elements.cloudName.value.trim() || 'public';
    const serverUrl = this.view.elements.cloudUrl.value.trim().replace(/\/+$/, '');
    const relayUrls = this.view.elements.cloudRelays.value.split(/[\s,]+/).filter(Boolean);
    if (serverUrl && !/^https?:\/\//.test(serverUrl)) return this.setCloudStatus('A cloud server\'s address starts https://');
    if (!globalThis.Trystero) return this.setCloudStatus('Trystero did not load, so clouds cannot be joined from this page.');
    try {
      localStorage.setItem(GroupPanel.CLOUD_SETTINGS, JSON.stringify({ name, serverUrl, relayUrls }));
    } catch {
      // not remembered; nothing else changes
    }
    this.setCloudStatus(`Joining ${name}…`);
    this.cloudJoining = true;
    try {
      await this.loadMemberKey();
      const info = serverUrl ? await (await fetch(`${serverUrl}/cloud/info`)).json() : { iceServers: [] };
      const room = new TrysteroMesh({
        joinRoom: globalThis.Trystero.joinRoom, appId: GroupPanel.APP_ID, roomId: name, password: name,
        relayUrls: relayUrls.length ? relayUrls : undefined, use: [globalThis.Trystero.scale()],
        rtcConfig: info.iceServers?.length ? { iceServers: info.iceServers } : undefined, selfId: Bytes.toHex(this.memberKey.ownerBytes),
      });
      const session = this.makePeerSession({ links: room, relayUrl: serverUrl || null, openToAll: true });
      this.cloud = { name, serverUrl, log: new CloudLog({ checkShare: (event) => this.checkCloudShare(event), onAdded: (entry) => this.auditIfDue(entry) }), seenOnServer: 0 };
      const storageKey = `${GroupPanel.CLOUD_LOG}.${name}`;
      await this.moveCloudLogToIndexedDb(storageKey);
      this.cloud.sync = new CloudLogSync({ log: this.cloud.log, session, objects: this.cloudRecords, storageKey, onChange: () => { this.showCloud(); this.stepPool(); } });
      await this.cloud.sync.start();
      this.startPool();
      await this.postCloudEvent('joined', {});
      clearInterval(this.cloudTimers?.status);
      clearInterval(this.cloudTimers?.log);
      this.cloudTimers = {
        status: setInterval(() => this.postCloudStatus(), GroupPanel.STATUS_EVERY_MS),
        log: serverUrl ? setInterval(() => this.readServerLog(), GroupPanel.LOG_EVERY_MS) : null,
      };
      await this.postCloudStatus();
      if (serverUrl) await this.readServerLog();
      this.setCloudStatus(`Joined ${name}${serverUrl ? `, with ${info.name ?? 'its server'}` : ''}.`);
    } catch (error) {
      this.setCloudStatus(`Could not join: ${error.message}`);
    } finally {
      this.cloudJoining = false;
    }
  }

  setCloudStatus(text) {
    this.view.setText('cloudStatus', text);
  }

  /** Signs an event, adds it to the log the members keep, and gives the server a copy if there is one. */
  async postCloudEvent(kind, data) {
    // The time, unless this tab already used it: several shares can come in one millisecond, and a repeated seq is a duplicate.
    this.lastCloudSeq = Math.max(Date.now(), (this.lastCloudSeq ?? 0) + 1);
    const event = await CloudLog.sign(this.memberKey, { seq: this.lastCloudSeq, kind, data });
    await this.cloud.sync.publish(event);
    if (this.cloud.serverUrl) {
      const response = await fetch(`${this.cloud.serverUrl}/cloud/log`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) });
      if (!response.ok) this.setCloudStatus(`The cloud server refused the ${kind} event: ${(await response.json()).error}`);
    }
  }

  /**
   * The address the cloud pools its mining to: its pool key's, once formed (PoolPanel), and
   * until then the shared key that comes with the page (shares recorded, not yet paid).
   */
  get poolAddress() {
    return this.poolKeyAddress ?? this.sharedKeyAddress();
  }

  /** Whether this tab's mining counts for the cloud: joined, and mining for the pool's address. */
  get miningForPool() {
    return Boolean(this.cloud) && this.identity?.address === this.poolAddress;
  }

  /**
   * After each mined step: sets this tab's share odds from its hashes a step (a moving
   * average, so a lucky step does not swing them), and logs the step's shares to the
   * cloud when its mining counts for the pool. The miner picks up new odds next step.
   */
  recordShares(report) {
    this.cloudShares ??= new CloudShare();
    const hashes = report.noncesTried + report.h2Tried;
    this.hashesPerStep = this.hashesPerStep === undefined ? hashes : 0.9 * this.hashesPerStep + 0.1 * hashes;
    this.shareOdds = this.miningForPool ? this.cloudShares.oddsFor(this.hashesPerStep) : null;
    if (!this.miningForPool) return;
    for (const share of report.shares) {
      const claim = CloudShare.claim({ share, session: this.session, address: this.poolAddress, rewardWinston: this.tipRewardWinston ?? 0n });
      this.postCloudEvent('share', claim).catch((error) => this.view.log(`a share was not logged: ${error.message}`, 'warn'));
    }
  }

  /** Checks another member's share with what this tab knows: its VDF steps, its block, and the chunks it holds (CloudShare.check). */
  /**
   * Audits shares this tab could not check (ShareAudit): a sample of other members'
   * unverified shares, and any share another member says failed its audit (believed only
   * once this tab's own audit agrees). One audit runs at a time.
   */
  auditIfDue(entry) {
    const selfId = this.peerSessionMade?.selfId;
    const { kind, author, data } = entry.claims;
    if (author === selfId) return;
    let share = null;
    if (kind === 'share' && !entry.verified && !entry.refuted && this.shareAudit.shouldAudit()) share = entry;
    if (kind === 'audit') share = this.cloud?.log.entry(data.share);
    if (!share || share.refuted) return;
    const announce = kind === 'share';
    this.auditQueue = (this.auditQueue ?? Promise.resolve()).then(() => this.auditShare(share, announce));
  }

  /** The page's ShareAudit: each claim's chunks fetched from a gateway and packed for the pool's address here. */
  get shareAudit() {
    this.shareAuditState ??= new ShareAudit({ h0Hasher: { hash: (preimage) => this.h0Hasher.hash(preimage) }, chunkFor: (weaveByte) => this.packedPoolChunk(weaveByte) });
    return this.shareAuditState;
  }

  /** The chunk holding `weaveByte`, from a gateway, packed for the pool's address. */
  async packedPoolChunk(weaveByte) {
    if (!this.entropySource || !this.poolAddress) throw new Error('this tab cannot pack chunks yet');
    const reply = await this.gateway.chunkJson(weaveByte + 1n);
    const packer = new ChunkPacker(MiningIdentity.fromAddress(this.poolAddress), this.entropySource);
    return packer.packChunk(Bytes.fromBase64Url(reply.chunk), Replica29Layout.storedEndOffset(reply, weaveByte));
  }

  /** Audits one share entry; a made-up one refutes its author here, and, when this tab found it, is announced. */
  async auditShare(share, announce) {
    // Only real hashes and entropy can judge a share: a stand-in would fail honest ones.
    if (!this.usingRealRandomx) return;
    const { problem, unavailable } = await this.shareAudit.audit(share.claims.data);
    const key = `${share.claims.author}/${share.claims.seq}`;
    if (unavailable !== undefined) {
      this.view.log(`could not audit share ${key.slice(0, 12)}…: ${unavailable}`, 'warn');
      return;
    }
    if (!problem) return;
    this.cloud.log.refute(share.claims.author);
    this.view.log(`member ${share.claims.author.slice(0, 8)}… sent a share whose hash ${problem}: its shares no longer count here`, 'error');
    if (announce) await this.postCloudEvent('audit', { share: key, problem });
    this.showCloud();
  }

  checkCloudShare(event) {
    this.cloudShares ??= new CloudShare();
    const claim = JSON.parse(event.signed).data;
    const latestStep = this.session?.latestStepNumber ?? claim.step;
    return this.cloudShares.check(claim, {
      poolAddress: this.poolAddress, latestStep, session: this.session,
      vdfOutputFor: (step) => this.vdfSteps.outputsByStep.get(step) ?? null,
      // Only chunks packed for the pool's address hash the same.
      storage: this.identity?.address === this.poolAddress ? this.storage : null, h0Hasher: this.h0Hasher,
    });
  }

  /** What this tab reports of its own mining (self-reported: the dashboard says so). */
  async postCloudStatus() {
    const storage = this.storage;
    await this.postCloudEvent('status', {
      chunksHeld: storage?.chunkCount ?? 0,
      partitions: storage?.partitionsHeld?.length ?? 0,
      mining: Boolean(this.running),
    }).catch((error) => this.setCloudStatus(error.message));
  }

  /** Catches up from the cloud server's copy of the log, if there is a server. */
  async readServerLog() {
    const { events } = await (await fetch(`${this.cloud.serverUrl}/cloud/log?since=${this.cloud.seenOnServer}`)).json();
    this.cloud.seenOnServer += events.length;
    await this.cloud.sync.take(events); // each checked here, not trusted to the server
    this.showCloud();
  }

  /** The cloud's members, from the record the members keep: a summary line and one table row each. */
  showCloud() {
    const { members, events } = this.cloud.log.view();
    const linked = new Set(this.peerSession.linkedMembers());
    const direct = new Set(this.peerSession.directMembers());
    const tally = CloudShare.tally(this.cloud.log.events);
    const relayCount = (this.vdfRelayState?.relayingMembers().size ?? 0) + (this.vdfRelayState?.sharingNow ? 1 : 0);
    const total = [...tally.values()].reduce((sum, entry) => sum + entry.verifiedWinston + entry.unverifiedWinston, 0);
    this.view.setText('cloudMembers', `${members.length} member(s), ${events} log events, ${relayCount} passing VDF steps. Held data and mining are as each member reports; shares are checked by this tab where it can (it holds the same chunks, or knows the step), and a sample of the rest is audited by packing their chunks here. Owed is each member's work at its expected value, ${EarningsEstimate.microAr(total).toFixed(3)} µAR in all: recorded, not yet paid out, while the cloud mines to the shared key.`);
    // Who passes VDF steps (VdfRelay) and who holds a share of the pool key: the cloud's working parts.
    const relaying = this.vdfRelayState?.relayingMembers() ?? new Set();
    const holders = new Set(this.poolMember?.poolKey?.members ?? []);
    const rows = members.map((member) => {
      const self = member.id === this.peerSession.selfId;
      const link = self ? 'this tab' : !linked.has(member.id) ? 'not linked' : direct.has(member.id) ? 'direct' : 'by relay';
      const steps = self ? (this.vdfRelayState?.sharingNow ? 'sharing its servers\' steps' : '—') : relaying.has(member.id) ? 'relaying to this tab' : '—';
      const cells = [
        member.name ?? GroupPanel.shortId(member.id), link,
        member.status ? `${member.status.chunksHeld.toLocaleString()} chunks` : 'no report yet',
        member.status ? (member.status.mining ? 'yes' : 'no') : '—',
        member.caught ? 'caught making up a share: none count' : `${tally.get(member.id)?.verified ?? 0} + ${tally.get(member.id)?.unverified ?? 0}`,
        `${EarningsEstimate.microAr((tally.get(member.id)?.verifiedWinston ?? 0) + (tally.get(member.id)?.unverifiedWinston ?? 0)).toFixed(6)} µAR`,
        steps,
        holders.has(member.id) ? 'holds a share' : '—',
        new Date(member.lastAt).toLocaleTimeString(),
      ];
      const row = document.createElement('tr');
      for (const text of cells) row.append(Object.assign(document.createElement('td'), { textContent: text }));
      return row;
    });
    this.view.elements.cloudMemberRows.replaceChildren(...rows);
  }
}
