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
   * (spread, since a node allows only 3 /footprints a second or two); `concurrency` asks at
   * once. `random` is injectable for tests. Fewer samples are quicker and noisier.
   */
  constructor({ holdings, nodeUrls, samplesPerPartition = 2, nodesPerSample = 12, concurrency = 32, random = Math.random }) {
    Object.assign(this, { holdings, nodeUrls, samplesPerPartition, nodesPerSample, concurrency, random });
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
    const answers = new Map(); // "partition/footprint" -> [answer]
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(this.concurrency, asks.length) }, async () => {
      while (next < asks.length) {
        const { partition, footprint, nodeUrl } = asks[next++];
        const answer = await this.holdings.answerFor(nodeUrl, { partition, footprint });
        const key = `${partition}/${footprint}`;
        if (!answers.has(key)) answers.set(key, []);
        answers.get(key).push(answer);
      }
    }));
    return partitions.map((partition) => PartitionSurvey.scored(partition, [...answers].filter(([key]) => Number(key.split('/')[0]) === partition).map(([, each]) => each)))
      .sort((left, right) => right.holders - left.holders || right.covered - left.covered);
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
