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
    const ownKey = Boolean(identity?.wallet) && identity.address !== this.sharedKeyAddress();
    const held = this.storage.byteCount;
    const stepsPerSecond = this.running ? this.pace.stepsPerSecond(SolutionOdds.NETWORK_STEPS_PER_SECOND) : 0;
    const needs = [
      {
        title: 'Your own key', state: ownKey ? 'done' : 'todo',
        text: ownKey ? `blocks pay ${identity.address.slice(0, 8)}…; keep its keyfile safe (Identity: download it)`
          : identity?.wallet ? 'mining for the shared key: its rewards go to an account everyone using this page shares'
            : identity ? 'mining for an address without its key, so a block could not be signed' : 'no key chosen yet',
        action: 'in Identity, generate a key or load your keyfile, and save the keyfile somewhere safe: it is the only way to spend what it earns.',
      },
      {
        title: 'Data held', state: held > 0 ? 'done' : 'todo',
        text: held > 0 ? `${PageView.formatBytes(held)} in ${this.storage.partitionsToMine(this.partitionNumber).length} partition(s); twice the data, half the wait` : 'nothing held yet: no step can try anything',
        action: 'in Hold data, fetch chunks (or press the one-button start above), and set "Storage to use" as high as this device allows.',
      },
      {
        title: 'Mining at the network\'s pace', state: this.running && stepsPerSecond >= GuidePanel.PACE_KEPT ? 'done' : 'todo',
        text: this.running ? `${stepsPerSecond.toFixed(2)} steps a second; the network makes one` : 'not mining',
        action: this.running ? 'in Mine, take VDF steps from a server: computing them here is slower than the network.' : 'press Start in Mine (or the one-button start above), and keep this tab open.',
      },
      {
        title: 'Ready to publish', state: this.publishing.ready ? 'done' : 'todo',
        text: this.publishing.ready ? 'a solution becomes a signed block sent to nodes' : 'the tab cannot yet turn a solution into a block',
        action: 'wait for "Ready to publish" in Mine (it reads all accounts once, a few minutes); if it says why not, follow that.',
      },
    ];
    if (this.session) {
      const partitionNumbers = this.storage.partitionsToMine(this.partitionNumber);
      const seconds = SolutionOdds.expectedSecondsPerSolution({ storage: this.storage, partitionNumbers, session: this.session });
      const forYear = SolutionOdds.storageForWait({ seconds: GuidePanel.YEAR_SECONDS, session: this.session });
      needs.push({
        title: 'The wait', state: 'note',
        text: `about ${PageView.formatDuration(seconds)} for a block here, as held now. A block within a year needs about ${PageView.formatBytes(forYear.bytes)} held (${forYear.partitions.toFixed(1)} whole partitions), each partition mined every step; pooling storage with others (Pool odds) shares smaller payouts sooner.`,
      });
    }
    return needs;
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
      device: 'Another device: this one has reached a limit below, so more storage here would not help as much. Give each device its own key (two devices on one key could sign two blocks at one height, which bans the key).',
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
