// test/tip-follower.test.mjs — TipFollower hands on each higher block once, keeps polling,
// and after checkNow with an awaited hash polls faster until that block is the tip.
// Time is scaled down: polls in milliseconds.
import { TipFollower } from '../src/network/tip-follower.js';
import { TestCase } from './test-case.mjs';

class TipFollowerTest extends TestCase {
  static pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async run() {
    let chain = { height: 10, indep_hash: 'a' };
    let checks = 0;
    const tips = [];
    const follower = new TipFollower({
      currentBlock: async () => { checks++; return chain; }, onNewTip: (block) => tips.push(block.height),
      height: 9, pollMs: 40, awaitPollMs: 4, awaitMs: 60,
    });
    follower.start();
    await TipFollowerTest.pause(10);
    this.report('the first check hands on the current block', tips.join() === '10', tips.join());
    await TipFollowerTest.pause(50);
    this.report('the same block is not handed on twice', tips.join() === '10', `${tips.join()} after ${checks} checks`);
    chain = { height: 11, indep_hash: 'b' };
    follower.checkNow();
    await TipFollowerTest.pause(5);
    this.report('checkNow sees a new block at once', tips.join() === '10,11', tips.join());
    const before = checks;
    follower.checkNow({ awaitedHash: 'mine' });
    await TipFollowerTest.pause(30);
    this.report('awaiting its own block, it polls every awaitPollMs', checks - before >= 4, `${checks - before} checks in 30 ms`);
    chain = { height: 12, indep_hash: 'mine' };
    await TipFollowerTest.pause(10);
    const settled = checks;
    await TipFollowerTest.pause(25);
    this.report('once its block is the tip, it goes back to pollMs', tips.join() === '10,11,12' && checks - settled <= 1, `${tips.join()}; ${checks - settled} checks in 25 ms`);
    let failures = 0;
    const failing = new TipFollower({ currentBlock: async () => { throw new Error('offline\nmore'); }, onNewTip: () => {}, log: () => failures++, pollMs: 5 });
    failing.start();
    await TipFollowerTest.pause(20);
    failing.stop();
    follower.stop();
    this.report('a failed check is logged and polling carries on', failures >= 2, `${failures} failures`);
    this.finish();
  }
}

await new TipFollowerTest().run();
