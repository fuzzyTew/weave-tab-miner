// src/network/partition-survey.js — which partitions the nodes we can reach hold best, so a fill
// can go where its chunks are easy to fetch.
import { ConsensusConstants } from '../core/constants.js';

export class PartitionSurvey {
  /**
   * Mining power comes from how many chunks are held, not which, so a fill does as much
   * good in a partition many nodes hold as in one few hold, and finishes sooner and
   * cheaper there. This asks nodes (`nodeUrls`) what they hold of a few footprints of each
   * partition (GET /footprints through `holdings`, a SourceHoldings: a node that stores
   * none of a partition, or does not know the request, is asked once) and scores each:
   *
   *   holders  — over the sampled footprints' 1024 positions each, the mean number of the
   *              asked nodes holding a position: how many sources a chunk will have;
   *   covered  — the fraction of positions at least one asked node holds.
   *
   * `samplesPerPartition` footprints, each asked of `nodesPerSample` nodes chosen at random
   * (every node, by default); asks go round the nodes in turn, since a node allows only 3
   * /footprints a second or two, `concurrency` at once; answers that said nothing (a
   * timeout, a busy node) are asked again `retries` times, after `retryPauseMs`. Asking 12
   * nodes of each footprint read partition 61 as 5.5 holders a chunk one day and 2.5 the
   * next, and a fill moved partition on that noise (Dec 15–16); every node a survey reaches
   * costs about one ask per node and partition (a node storing none of a partition says so
   * once, a 404, and is not asked of its other footprints). `random` is injectable for tests.
   */
  constructor({ holdings, nodeUrls, samplesPerPartition = 2, nodesPerSample = Infinity, concurrency = 128, retries = 1, retryPauseMs = 1000, random = Math.random }) {
    Object.assign(this, { holdings, nodeUrls, samplesPerPartition, nodesPerSample, concurrency, retries, retryPauseMs, random });
  }

  // As Replica29Layout.footprintLocation counts them: footprints per partition, and positions (chunks) per footprint.
  static FOOTPRINTS_PER_PARTITION = Number(ConsensusConstants.REPLICA_2_9_ENTROPY_COUNT / BigInt(ConsensusConstants.SUB_CHUNK_COUNT));
  static POSITIONS = Number(ConsensusConstants.subChunksPerEntropy);

  /** `count` distinct items of `items` at random. */
  pick(items, count) {
    const copy = items.slice();
    for (let index = copy.length - 1; index > 0; index--) {
      const other = Math.floor(this.random() * (index + 1));
      [copy[index], copy[other]] = [copy[other], copy[index]];
    }
    return copy.slice(0, count);
  }

  /** Scores for `partitions`, best first: [{ partition, holders, covered, answered }] (answered: node answers that said something). */
  async survey(partitions) {
    const asks = [];
    for (const partition of partitions) {
      for (let sample = 0; sample < this.samplesPerPartition; sample++) {
        const footprint = Math.floor(this.random() * PartitionSurvey.FOOTPRINTS_PER_PARTITION);
        for (const nodeUrl of this.pick(this.nodeUrls, this.nodesPerSample)) asks.push({ partition, footprint, nodeUrl });
      }
    }
    let unanswered = await this.ask(asks);
    for (let retry = 0; retry < this.retries && unanswered.length; retry++) {
      await new Promise((resolve) => setTimeout(resolve, this.retryPauseMs));
      await Promise.all(unanswered.map(({ nodeUrl, partition, footprint }) => this.holdings.forgetUnknown(nodeUrl, { partition, footprint })));
      unanswered = await this.ask(unanswered);
    }
    const answers = new Map(); // "partition/footprint" -> [answer]
    for (const { partition, footprint, nodeUrl } of asks) {
      const key = `${partition}/${footprint}`;
      if (!answers.has(key)) answers.set(key, []);
      answers.get(key).push(await this.holdings.answerFor(nodeUrl, { partition, footprint }));
    }
    return partitions.map((partition) => PartitionSurvey.scored(partition, [...answers].filter(([key]) => Number(key.split('/')[0]) === partition).map(([, each]) => each)))
      .sort((left, right) => right.holders - left.holders || right.covered - left.covered);
  }

  /** Asks `asks` ({ partition, footprint, nodeUrl }), `concurrency` at once; answers those that said nothing. */
  async ask(asks) {
    const unanswered = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(this.concurrency, asks.length) }, async () => {
      while (next < asks.length) {
        const ask = asks[next++];
        if ((await this.holdings.answerFor(ask.nodeUrl, ask)) === null) unanswered.push(ask);
      }
    }));
    return unanswered;
  }

  /** One partition's score from its footprints' answers (each a list of SourceHoldings answers). */
  static scored(partition, footprintAnswers) {
    let holderSum = 0;
    let coveredSum = 0;
    let answered = 0;
    for (const answers of footprintAnswers) {
      const counts = new Array(PartitionSurvey.POSITIONS).fill(0);
      for (const answer of answers) {
        if (answer instanceof Set) for (const position of answer) counts[position]++;
        if (answer !== null) answered++;
      }
      holderSum += counts.reduce((sum, count) => sum + count, 0) / PartitionSurvey.POSITIONS;
      coveredSum += counts.filter((count) => count > 0).length / PartitionSurvey.POSITIONS;
    }
    const samples = Math.max(1, footprintAnswers.length);
    return { partition, holders: holderSum / samples, covered: coveredSum / samples, answered };
  }
}
