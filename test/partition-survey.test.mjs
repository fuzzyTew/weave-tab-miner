// test/partition-survey.test.mjs — PartitionSurvey over stand-in nodes: a partition most nodes
// hold ranks above one few hold, a partition no node stores scores nothing, the scores count
// holders and coverage per position, and asks stay spread over nodes. Run: node test/partition-survey.test.mjs
import { PartitionSurvey } from '../src/network/partition-survey.js';
import { SourceHoldings } from '../src/network/source-holdings.js';
import { TestCase } from './test-case.mjs';

class PartitionSurveyTest extends TestCase {
  async run() {
    // 20 nodes. Partition 1: every node holds every position. Partition 2: nodes 0-3 hold the first half.
    // Partition 3: no node stores it (404). Node 19 is old (400) for everything.
    const asked = new Map();
    const nodeUrls = Array.from({ length: 20 }, (_, index) => `http://10.0.0.${index}:1984`);
    const all = Array.from({ length: 1024 }, (_, position) => position);
    const holdings = { answerFor: async (nodeUrl, { partition }) => {
      asked.set(nodeUrl, (asked.get(nodeUrl) ?? 0) + 1);
      const node = Number(nodeUrl.split('.').at(-1).split(':')[0]);
      if (node === 19) return null;
      if (partition === 1) return new Set(all);
      if (partition === 2) return node < 4 ? new Set(all.slice(0, 512)) : SourceHoldings.NONE;
      return SourceHoldings.NONE;
    } };
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const scores = await new PartitionSurvey({ holdings, nodeUrls, samplesPerPartition: 2, nodesPerSample: 10, random }).survey([3, 2, 1]);
    this.report('the partition most nodes hold ranks first, then the thinly held one, then the one none stores', scores.map((score) => score.partition).join() === '1,2,3', JSON.stringify(scores));
    const [best, thin, none] = scores;
    this.report('scores are holders per position and the share of positions covered', best.covered === 1 && best.holders > 8 && thin.covered === 0.5 && thin.holders < 2 && none.holders === 0 && none.covered === 0);
    this.report('asks are spread over the nodes', Math.max(...asked.values()) <= 6, `at most ${Math.max(...asked.values())} asks of one node`);
    this.finish();
  }
}

await new PartitionSurveyTest().run();
