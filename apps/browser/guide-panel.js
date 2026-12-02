// apps/browser/guide-panel.js — the page's two guides: what is needed to earn AR here (with
// what to do next, and whether more storage or another device would help), and how a step is
// mined, told with the numbers of the latest step.
// Its methods are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { Bytes } from '../../src/core/bytes.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { CapacityAdvice } from '../../src/mining/capacity-advice.js';
import { Difficulty } from '../../src/mining/difficulty.js';
import { SolutionOdds } from '../../src/mining/odds.js';
import { PageView } from './page-view.js';

export class GuidePanel {
  static YEAR_SECONDS = 365.25 * 86400;
  /** Steps a second counted as keeping the network's pace (one), allowing for measuring noise. */
  static PACE_KEPT = 0.85;
  /** A wait for a block longer than this, alone, is told as "in practice, nothing". */
  static SOLO_UNLIKELY_YEARS = 5;

  /**
   * The earning checklist: each need with its state ('done', 'todo' or 'note') and what
   * to do, then the first unmet one as "Next". Shown in #earnSteps and #earnNext.
   */
  refreshGuide() {
    const needs = this.earningNeeds();
    const list = this.view.elements.earnSteps;
    list.replaceChildren();
    for (const need of needs) {
      const item = document.createElement('li');
      item.className = `earn-${need.state}`;
      const mark = document.createElement('span');
      mark.className = 'earn-mark';
      mark.textContent = { done: '✓', todo: '→', note: '·' }[need.state];
      const title = document.createElement('strong');
      title.textContent = need.title;
      item.append(mark, title, ` — ${need.text}`);
      list.append(item);
    }
    const next = needs.find((need) => need.state === 'todo');
    this.view.setText('earnNext', next ? `Next: ${next.action}` : 'Everything here is in place; what remains is the wait, which more storage shortens (below).');
    this.refreshCapacityAdvice();
  }

  /** What earning needs, in order, from the app's state. */
  earningNeeds() {
    const identity = this.identity;
    const held = this.storage.byteCount;
    const stepsPerSecond = this.running ? this.pace.stepsPerSecond(SolutionOdds.NETWORK_STEPS_PER_SECOND) : 0;
    const partitionNumbers = this.storage.partitionsToMine(this.partitionNumber);
    const wait = this.session ? {
      seconds: SolutionOdds.expectedSecondsPerSolution({ storage: this.storage, partitionNumbers, session: this.session }),
      forYear: SolutionOdds.storageForWait({ seconds: GuidePanel.YEAR_SECONDS, session: this.session }),
    } : null;
    const needs = [
      {
        title: 'Who blocks pay', state: identity?.wallet ? 'done' : 'todo',
        text: this.keyChoiceText(identity, wait),
        action: 'in Wallet, under Identity, choose a key: your own (generate one, or load your keyfile, and keep the keyfile safe: it is the only way to spend what it earns), or the shared key, which pools your storage with everyone else mining for it.',
      },
      {
        title: 'Data held', state: held > 0 ? 'done' : 'todo',
        text: held > 0 ? `${PageView.formatBytes(held)} in ${this.storage.partitionsToMine(this.partitionNumber).length} partition(s); twice the data, half the wait` : 'nothing held yet: no step can try anything',
        action: 'in Storage, fetch chunks (or press Start at the top), and set this browser\'s amount (under "Where chunks are kept") as high as this device allows, or add a bucket.',
      },
      {
        title: 'Mining at the network\'s pace', state: this.running && stepsPerSecond >= GuidePanel.PACE_KEPT ? 'done' : 'todo',
        text: this.running ? `${stepsPerSecond.toFixed(2)} steps a second; the network makes one` : 'not mining',
        action: this.running ? 'in Settings, under Mining, take VDF steps from a server: computing them here is slower than the network.' : 'press Start at the top, and keep this tab open.',
      },
      {
        title: 'Ready to publish', state: this.publishing.ready ? 'done' : 'todo',
        text: this.publishing.ready ? 'a solution becomes a signed block sent to nodes' : 'the tab cannot yet turn a solution into a block',
        action: 'wait for "Ready to publish" in Mining (it reads all accounts once, a few minutes); if it says why not, follow that.',
      },
    ];
    if (wait) {
      needs.push({
        title: 'The wait', state: 'note',
        text: `about ${PageView.formatDuration(wait.seconds)} for a block here, as held now. A block within a year needs about ${PageView.formatBytes(wait.forYear.bytes)} held (${wait.forYear.partitions.toFixed(1)} whole partitions), each partition mined every step; pooling storage with others (Pool odds, in Mining) shares smaller payouts sooner.`,
      });
    }
    return needs;
  }

  /**
   * Own key or shared key, as a trade: an own key's blocks are its own but come only as
   * often as this device's storage allows; a shared key's storage adds up across everyone
   * mining for it, so blocks come sooner, but to an account the group shares.
   */
  keyChoiceText(identity, wait) {
    const ownKey = Boolean(identity?.wallet) && identity.address !== this.sharedKeyAddress();
    const alone = wait ? ` On your own, as held now, a block comes about every ${PageView.formatDuration(wait.seconds)}${wait.seconds > GuidePanel.SOLO_UNLIKELY_YEARS * GuidePanel.YEAR_SECONDS ? ': in practice, nothing, unless your storage pools with others' : ''}; within a year needs about ${PageView.formatBytes(wait.forYear.bytes)}.` : '';
    const trade = ' A shared key pools storage: every device mining for it adds to the chance, so blocks come sooner, but they pay an account the group shares.';
    if (ownKey) return `your own key: blocks pay ${identity.address.slice(0, 8)}… alone; keep its keyfile safe (Identity: download it).${alone}${trade}`;
    if (identity?.wallet) return `the shared key: your storage adds to everyone else's mining for it. Its keyfile comes with this page, so anyone can spend what it earns: a demonstration, not savings. Group keys whose spending needs several members (threshold keys) are being built.${alone}`;
    return `${identity ? 'mining for an address without its key, so a block could not be signed' : 'no key chosen yet'}.${alone}${trade}`;
  }

  /** More storage here, or another device? (CapacityAdvice from what was measured here.) */
  refreshCapacityAdvice() {
    const allowance = this.storageAllowance;
    const allowanceLeftBytes = allowance.usableBytes === null ? null : allowance.quotaFloats ? 1 : allowance.usableBytes - this.storage.byteCount;
    const timings = this.running ? this.pace.averageTimings() : null;
    const { checks, advice } = CapacityAdvice.assess({
      allowanceLeftBytes, msPerStep: timings?.totalMs ?? null,
      partitionsMined: this.storage.partitionsToMine(this.partitionNumber).length, waitingRangeReads: this.waitingRangeReads ?? 0,
    });
    this.view.setText('capacityNote', {
      storage: 'More storage, here: this device has room, time and read speed to spare, so each byte added shortens the wait.',
      device: 'Another device: this one has reached a limit below, so more storage here would not help as much. Mining there for the same address adds its storage to this one\'s (hold different partitions on each), but two devices holding one key could sign competing blocks at one height, which bans the key; threshold keys, being built, rule that out. A key of its own instead keeps its rewards apart, with a wait set by its storage alone.',
      unknown: 'Start mining to measure this: it depends on how long this device takes per step and whether its storage keeps up.',
    }[advice]);
    this.view.fillLabeledList('capacityChecks', checks.map((check) => ({
      label: `${check.ok === null ? '?' : check.ok ? '✓' : '✗'} ${check.name}`, text: check.text, className: check.ok === false ? 'limit-reached' : '',
    })));
  }

  /**
   * "How a step is mined", told with a mined step's own numbers (a Miner report): the VDF,
   * H0, the two ranges, the tries and the difficulty.
   */
  showLesson(report) {
    const hex = (bytes) => `${Bytes.toHex(bytes).slice(0, 12)}…`;
    const partitionOf = (byte) => Number(byte / ConsensusConstants.PARTITION_SIZE);
    const diff = this.session?.networkDiff;
    const oneIn = (isOneChunk) => (diff ? Math.round(1 / Difficulty.passProbability(diff, isOneChunk)).toExponential(1) : '—');
    const partitions = report.partitionReports?.length ?? 1;
    const steps = [
      ['The clock', `the network's VDF gave step ${report.stepNumber.toLocaleString()}: a 32-byte output nobody could compute sooner than about a second after the last.`],
      ['H0', `for each partition held (${partitions} this step), H0 = RandomX(step output, partition, seed, your address). For partition ${report.partitionNumber}: ${hex(report.h0)}`],
      ['Two ranges', `H0 picks range 1 inside that partition (byte ${report.range1Start.toLocaleString()}) and range 2 anywhere in the weave (byte ${report.range2Start.toLocaleString()}, partition ${partitionOf(report.range2Start)}): ${ConsensusConstants.recallRangeSize / ConsensusConstants.DATA_CHUNK_SIZE} chunks each, ${ConsensusConstants.noncesPerRecallRange} nonces.`],
      ['Tries', `each nonce names an 8 KiB sub-chunk of range 1. Held: H1 = hash(H0, nonce, sub-chunk), ${report.noncesTried} this step. Its partner in range 2 held too: H2 = hash(H1, that sub-chunk), ${report.h2Tried} this step.`],
      ['The difficulty', `an H1 passes about 1 in ${oneIn(true)}, an H2 about 1 in ${oneIn(false)} (100 times as often). ${report.solution ? `This step found one: ${report.solution.kind}.` : 'None passed this step.'}`],
      ['A block', 'a passing hash becomes a block: built on the tip, signed with your key and sent to nodes. It must arrive before anyone else\'s next block (about two minutes on average).'],
      ['Why your own copy', 'held data is packed: mixed with entropy made by RandomX from your address, so each miner must hold its own copy. That is why fetching is followed by packing.'],
      ['When storage is slow', 'if storage cannot read every range in a step, the ranges likely to pay most are read first: range 2 only with its range 1, two-chunk chances before one-chunk ones, near reads before far (docs/SLOW-STORAGE-MINING.md).'],
    ];
    this.view.fillLabeledList('lessonSteps', steps.map(([label, text]) => ({ label, text })));
  }
}
