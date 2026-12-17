// test/partition-survey.test.mjs — PartitionSurvey over stand-in nodes: a partition most nodes
// hold ranks above one few hold, a partition no node stores scores nothing, the scores count
// holders across every node and coverage per position, and a busy node is asked again. Run: node test/partition-survey.test.mjs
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
    // Node 18 is busy the first time each footprint is asked (says nothing), and answers when asked again.
    // Answers are kept per node and footprint, as SourceHoldings keeps them, and forgetUnknown drops a kept "nothing".
    const kept = new Map();
    const busyOnce = new Set();
    const ask = (node, partition, key) => {
      if (node === 19) return null;
      if (node === 18 && !busyOnce.has(key)) {
        busyOnce.add(key);
        return null;
      }
      if (partition === 1) return new Set(all);
      if (partition === 2) return node < 4 ? new Set(all.slice(0, 512)) : SourceHoldings.NONE;
      return SourceHoldings.NONE;
    };
    const holdings = {
      answerFor: async (nodeUrl, { partition, footprint }) => {
        const key = `${nodeUrl} ${partition}/${footprint}`;
        if (!kept.has(key)) {
          asked.set(nodeUrl, (asked.get(nodeUrl) ?? 0) + 1);
          kept.set(key, ask(Number(nodeUrl.split('.').at(-1).split(':')[0]), partition, key));
        }
        return kept.get(key);
      },
      forgetUnknown: async (nodeUrl, { partition, footprint }) => {
        const key = `${nodeUrl} ${partition}/${footprint}`;
        if (kept.get(key) === null && !nodeUrl.endsWith('.19:1984')) kept.delete(key);
      },
    };
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const scores = await new PartitionSurvey({ holdings, nodeUrls, samplesPerPartition: 2, retryPauseMs: 1, random }).survey([3, 2, 1]);
    this.report('the partition most nodes hold ranks first, then the thinly held one, then the one none stores', scores.map((score) => score.partition).join() === '1,2,3', JSON.stringify(scores));
    const [best, thin, none] = scores;
    this.report('every node is asked by default, so holders count all that hold (19 of 20: one is too old to say)', best.covered === 1 && best.holders === 19 && thin.covered === 0.5 && thin.holders === 2 && none.holders === 0 && none.covered === 0, JSON.stringify(best));
    this.report('a busy node that said nothing is asked again, and counts', asked.get('http://10.0.0.18:1984') === 12, `${asked.get('http://10.0.0.18:1984')} asks of node 18`);
    this.report('each other node is asked once a footprint', [...asked].filter(([url]) => !url.endsWith('.18:1984')).every(([, count]) => count === 6));
    this.finish();
  }
}

await new PartitionSurveyTest().run();
