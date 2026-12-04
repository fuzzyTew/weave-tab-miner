// test/cloud-share.test.mjs — shares as a cloud records them: a real Miner, on a weave so small
// that every recall range lands on held data, reports shares at its odds; their claims are
// small; a member holding the same chunks verifies them exactly and refuses altered ones;
// one without the chunks counts them unverified; and the tally adds up their value.
import { Bytes } from '../src/core/bytes.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { CloudLog } from '../src/group/cloud-log.js';
import { CloudShare } from '../src/group/cloud-share.js';
import { ShareAudit } from '../src/group/share-audit.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { Difficulty } from '../src/mining/difficulty.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { Miner } from '../src/mining/miner.js';
import { StubH0Hasher } from '../src/mining/mining-math.js';
import { TestCase } from './test-case.mjs';

class CloudShareTest extends TestCase {
  /** Held chunks covering the first `count` chunk positions of the weave, each with its own bytes. */
  static heldWeave(count) {
    const storage = new HeldStorage();
    const chunkSize = ConsensusConstants.DATA_CHUNK_SIZE;
    for (let index = 0; index < count; index++) {
      const chunk = new Uint8Array(chunkSize);
      for (let byte = 0; byte < chunkSize; byte += 997) chunk[byte] = (index * 31 + byte) & 0xff;
      storage.add(BigInt((index + 1) * chunkSize), chunk);
    }
    return storage;
  }

  async run() {
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const chunksPerRange = ConsensusConstants.noncesPerRecallRange / ConsensusConstants.SUB_CHUNK_COUNT;
    // A weave of four chunks: both recall ranges start inside it, and the held chunks reach past every range's end.
    const storage = CloudShareTest.heldWeave(chunksPerRange + 4);
    const address = new Uint8Array(32).fill(7);
    const poolAddress = Bytes.toBase64Url(address);
    const session = { height: 100, seed: new Uint8Array(48).fill(3), partitionUpperBound: 4n * chunkSize, networkDiff: ConsensusConstants.MAX_DIFF - 1n };
    const h0Hasher = new StubH0Hasher();
    const shares = new CloudShare();
    const miner = new Miner({ identity: { addressBytes: address }, partitionNumbers: [0], storage, h0Hasher, shareOdds: shares.minimumOdds });

    const vdfOutput = new Uint8Array(32).fill(9);
    const report = await miner.mineStep(session, 500, vdfOutput);
    this.report('a step over held data reports shares at its odds, capped, and no solution at an impossible difficulty', report.shares.length === miner.maxSharesPerStep && !report.solution, `${report.shares.length} shares from ${report.noncesTried + report.h2Tried} hashes`);
    const claims = report.shares.map((share) => CloudShare.claim({ share, session, address: poolAddress, rewardWinston: 2_000_000_000n }));
    this.report('a claim is small enough to log', JSON.stringify(claims[0]).length < 1000, `${JSON.stringify(claims[0]).length} characters`);

    const knower = { poolAddress, latestStep: 505, vdfOutputFor: (step) => (step === 500 ? vdfOutput : null), session, storage, h0Hasher };
    const outcomes = await Promise.all(claims.map((claim) => shares.check(claim, knower)));
    this.report('a member holding the chunks verifies every share exactly', outcomes.every((outcome) => outcome.verified === true && !outcome.problem), JSON.stringify(outcomes[0]));

    const altered = async (change) => (await shares.check({ ...claims[0], ...change }, knower)).problem ?? 'accepted';
    this.report('an altered hash is refused', /not a share|does not match/.test(await altered({ hash: Bytes.toHex(new Uint8Array(32).fill(0xff)) })));
    this.report('another nonce is refused', /does not match|recall bytes/.test(await altered({ nonce: claims[0].nonce + 1 })));
    this.report('another address is refused', /another address/.test(await altered({ address: Bytes.toBase64Url(new Uint8Array(32)) })));
    this.report('a step outside the window is refused', /window/.test(await altered({ step: 100 })));
    this.report('odds that are not a power of two are refused', /power of two/.test(await altered({ odds: 100 })));
    this.report('a wrong VDF output is refused', /VDF output/.test(await altered({ vdfOutput: Bytes.toHex(new Uint8Array(32)) })));

    const stranger = await shares.check(claims[0], { poolAddress, latestStep: 505 });
    this.report('a member without the chunks or the step counts it unverified', stranger.verified === false && !stranger.problem);

    // At a difficulty where one hash in about 2^40 wins (the test's own is impossible, so worth nothing).
    const realistic = { ...claims[0], networkDiff: String(ConsensusConstants.MAX_DIFF - ConsensusConstants.MAX_DIFF / 2n ** 40n) };
    const value = CloudShare.valueWinston(realistic);
    const expected = 2e9 * Difficulty.passProbability(BigInt(realistic.networkDiff), realistic.kind === 'H1') * realistic.odds;
    this.report('a share is worth the reward times its chance of a block times its odds', value > 0 && Math.abs(value - expected) <= expected * 1e-9, `${value.toPrecision(3)} winston (${realistic.kind}, odds ${realistic.odds})`);
    this.report('odds grow with the hashes a step, to about one share in 20 steps', shares.oddsFor(10) === 256 && shares.oddsFor(1600) === 32768 && shares.oddsFor(1) === 64, `${shares.oddsFor(10)}, ${shares.oddsFor(1600)}`);

    const events = [
      { claims: { kind: 'share', author: 'a', data: claims[0] }, verified: true },
      { claims: { kind: 'share', author: 'a', data: claims[1] }, verified: false },
      { claims: { kind: 'status', author: 'a', data: {} }, verified: false },
    ];
    const tally = CloudShare.tally(events).get('a');
    const log = new CloudLog({ checkShare: async (event) => shares.check(JSON.parse(event.signed).data, { poolAddress, latestStep: 505 }) });
    const member = Secp256k1Key.generate();
    const accepted = await log.add(await CloudLog.sign(member, { seq: 1, kind: 'share', data: claims[0] }));
    const refused = await log.add(await CloudLog.sign(member, { seq: 2, kind: 'share', data: { ...claims[1], address: 'elsewhere' } }));
    const counted = log.view().members[0];
    this.report('the cloud log holds a share it cannot fully check as unverified, and refuses a bad one', accepted === null && /another address/.test(refused) && counted.unverifiedShares === 1 && counted.shares === 0, `${refused}`);

    // Audits: a member without the chunks fetches and packs them itself (here: reads the held ones).
    const audit = new ShareAudit({ h0Hasher, chunkFor: async (weaveByte) => { await storage.ensureLoaded([weaveByte]); return storage.chunkForByte(weaveByte); } });
    this.report('an audit passes a genuine share', (await audit.audit(claims[0])).problem === null);
    const madeUp = { ...claims[0], hash: Bytes.toHex(new Uint8Array(32)) };
    this.report('an audit catches a made-up hash, which only a holder of the chunks could check before', /does not match/.test((await audit.audit(madeUp)).problem ?? ''));
    const nowhere = new ShareAudit({ h0Hasher, chunkFor: async () => null });
    this.report('a chunk no one serves leaves the audit unavailable, not failed', (await nowhere.audit(claims[0])).unavailable !== undefined);

    const heard = [];
    const auditedLog = new CloudLog({ checkShare: async (event) => shares.check(JSON.parse(event.signed).data, { poolAddress, latestStep: 505 }), onAdded: (entry) => heard.push(entry.claims.kind) });
    const cheat = Secp256k1Key.generate();
    await auditedLog.add(await CloudLog.sign(cheat, { seq: 1, kind: 'share', data: claims[0] }));
    auditedLog.refute(Bytes.toHex(cheat.ownerBytes));
    await auditedLog.add(await CloudLog.sign(cheat, { seq: 2, kind: 'share', data: claims[1] }));
    const caught = auditedLog.view().members[0];
    this.report('a refuted member is shown caught, and its shares before and after count for nothing', caught.caught && caught.shares + caught.unverifiedShares === 0 && CloudShare.tally(auditedLog.events).size === 0 && heard.join() === 'share,share');
    this.report('the tally counts verified and unverified shares and their value apart', tally.verified === 1 && tally.unverified === 1 && tally.verifiedWinston === CloudShare.valueWinston(claims[0]));
    this.finish();
  }
}

await new CloudShareTest().run();
