// test/group-share.test.mjs — GroupShare: the share difficulty passes about sharesPerBlock times
// as often as the network's (and the sample block's hash, too weak for a harder network,
// still makes a share there); a share for another address, too old, from the future, or
// counted twice is refused. The solution itself is BlockSolutionCheck's, tested on its own;
// here a stand-in answers for it.
// Run: node test/group-share.test.mjs
import { readFileSync } from 'node:fs';
import { GroupShare } from '../src/group/group-share.js';
import { Bytes } from '../src/core/bytes.js';
import { Difficulty } from '../src/mining/difficulty.js';
import { TestCase } from './test-case.mjs';

class GroupShareTest extends TestCase {
  async run() {
    const sample = JSON.parse(readFileSync(new URL('../data/sample-block.json', import.meta.url), 'utf8'));
    const networkDiff = BigInt(sample.diff);
    const share = new GroupShare({ solutionCheck: null, groupAddress: sample.reward_addr, sharesPerBlock: 1000 });

    for (const oneChunk of [true, false]) {
      const ratio = Difficulty.passProbability(share.shareDiff(networkDiff), oneChunk) / Difficulty.passProbability(networkDiff, oneChunk);
      this.report(`a ${oneChunk ? 'one' : 'two'}-chunk share passes about 1000 times as often as a block`, Math.abs(ratio / 1000 - 1) < 0.01, ratio.toFixed(1));
    }
    const harder = Difficulty.scaleDiff(networkDiff, 100n, 1n); // a network 100 times harder than the sample's
    const hash = Bytes.fromBase64Url(sample.hash);
    this.report('on a network 100 times harder the sample\'s hash makes no block, but does make a share', !Difficulty.passes(hash, false, harder) && Difficulty.passes(hash, false, share.shareDiff(harder)));

    // The share's own rules, over a stand-in solution check that records what it was asked.
    const asked = [];
    const checking = new GroupShare({
      solutionCheck: { check: async (block, { diff }) => { asked.push(diff); return { problem: null, unchecked: [] }; } },
      groupAddress: sample.reward_addr, stepWindow: 30,
    });
    const step = Number(sample.nonce_limiter_info.global_step_number);
    const context = { seed: new Uint8Array(48), networkDiff, latestStep: step + 5 };
    this.report('a fresh share for the group is accepted, checked at the share difficulty', (await checking.problem(sample, context)) === null && asked[0] === checking.shareDiff(networkDiff));
    this.report('the same share again is refused', (await checking.problem(sample, context)) === 'it was already counted');
    this.report('a share for another address is refused', /another address/.test(await checking.problem({ ...sample, reward_addr: 'x'.repeat(43) }, context)));
    this.report('a share older than the window is refused', /past the window/.test(await checking.problem({ ...sample, nonce: 'Ag' }, { ...context, latestStep: step + 31 })));
    this.report('a share from a step not yet seen is refused', /ahead of the latest/.test(await checking.problem({ ...sample, nonce: 'Aw' }, { ...context, latestStep: step - 1 })));
    this.finish();
  }
}

await new GroupShareTest().run();
