// test/run-watch.test.mjs — RunWatch's stop checks on simulated reports, in scaled time (a minute is a clock step, no waiting).
import { RunWatch, SustainedCondition } from '../apps/node/run-watch.mjs';
import { TestCase } from './test-case.mjs';

class RunWatchTest extends TestCase {
  /** A watch on a clock moved by hand, planned at 400 chunks/s together and $100. */
  static watch(checks = {}) {
    const clock = { ms: 0 };
    const watch = new RunWatch({ plan: { chunksPerSecond: 400, dollars: 100 }, checks, now: () => clock.ms });
    return { watch, clock };
  }

  /** Reports every machine each minute at its rate (chunks/s) for `minutes`, with optional ask and bucket counts per minute. */
  static runMinutes({ watch, clock }, rates, minutes, { failedPerMinute = 0, slowDownsPerMinute = 0 } = {}) {
    let verdict = null;
    const replaced = []; // every replacement named over the minutes, not only the last minute's
    for (let minute = 0; minute < minutes; minute++) {
      clock.ms += RunWatch.MINUTE;
      for (const [id, rate] of Object.entries(rates)) {
        const before = watch.machines.get(id)?.last ?? { chunks: 0, asks: { served: 0, failed: 0 }, bucket: { requests: 0, slowDowns: 0, droppedPacks: 0 } };
        watch.observeMachine(id, {
          chunks: before.chunks + rate * 60, at: clock.ms,
          asks: { served: before.asks.served + rate * 60, failed: before.asks.failed + failedPerMinute },
          bucket: { requests: before.bucket.requests + 100, slowDowns: before.bucket.slowDowns + slowDownsPerMinute, droppedPacks: 0 },
        });
      }
      verdict = watch.verdict();
      replaced.push(...verdict.replace);
    }
    return { ...verdict, replace: replaced };
  }

  async run() {
    const held = new SustainedCondition(10);
    this.report('a sustained condition holds only after its time unbroken, and resets on a break', !held.observe(true, 0) && !held.observe(true, 5) && held.observe(true, 10) && !held.observe(false, 11) && !held.observe(true, 12));

    const healthy = RunWatchTest.watch();
    const fine = RunWatchTest.runMinutes(healthy, { a: 100, b: 100, c: 100, d: 100 }, 60);
    this.report('four machines on plan for an hour: no stop, no replacement', fine.stop === null && fine.replace.length === 0 && Math.round(fine.togetherChunksPerSecond) === 400, JSON.stringify(fine));

    const oneSlow = RunWatchTest.watch();
    const early = RunWatchTest.runMinutes(oneSlow, { a: 100, b: 100, c: 100, slow: 20 }, 9);
    const late = RunWatchTest.runMinutes(oneSlow, { a: 100, b: 100, c: 100, slow: 20 }, 3);
    this.report('a machine under 30 chunks/s is left its ten minutes, then replaced once', early.replace.length === 0 && late.replace.length === 1 && late.replace[0].id === 'slow' && late.stop === null, JSON.stringify(late.replace));
    const after = RunWatchTest.runMinutes(oneSlow, { a: 100, b: 100, c: 100, slow: 20 }, 1);
    this.report('and not named again', after.replace.length === 0);

    const silent = RunWatchTest.watch();
    RunWatchTest.runMinutes(silent, { a: 100, quiet: 100 }, 5);
    const silentVerdict = RunWatchTest.runMinutes(silent, { a: 100 }, 10);
    this.report('a machine silent ten minutes is replaced', silentVerdict.replace.some((entry) => entry.id === 'quiet'), JSON.stringify(silentVerdict.replace));

    const slowAll = RunWatchTest.watch();
    const at29 = RunWatchTest.runMinutes(slowAll, { a: 45, b: 45, c: 45, d: 45 }, 39);
    const at31 = RunWatchTest.runMinutes(slowAll, { a: 45, b: 45, c: 45, d: 45 }, 2);
    this.report('all together under half the plan stops after 30 minutes (counted from the machines\' grace)', at29.stop === null && /under 50%/.test(at31.stop ?? ''), at31.stop);

    const refusing = RunWatchTest.watch();
    const refused = RunWatchTest.runMinutes(refusing, { a: 100, b: 100, c: 100, d: 100 }, 17, { failedPerMinute: 4000 }); // rates start from the second report
    this.report('chunk asks failing over 30% for 15 minutes stops the run', /chunk asks failing/.test(refused.stop ?? ''), refused.stop);

    const throttled = RunWatchTest.watch();
    const slowedDown = RunWatchTest.runMinutes(throttled, { a: 100, b: 100, c: 100, d: 100 }, 12, { slowDownsPerMinute: 20 });
    this.report('bucket 503s over 10% for 10 minutes stops the run', /answered 503/.test(slowedDown.stop ?? ''), slowedDown.stop);

    const dropped = RunWatchTest.watch();
    dropped.watch.observeMachine('a', { chunks: 10, at: 0, bucket: { requests: 1, slowDowns: 0, droppedPacks: 1 } });
    this.report('a dropped pack stops the run at once', /dropped 1 pack/.test(dropped.watch.verdict().stop ?? ''));

    const spending = RunWatchTest.watch();
    spending.watch.observeSpend(124);
    const under = spending.watch.verdict().stop;
    spending.watch.observeSpend(126);
    this.report('spending past 125% of the plan stops the run, not before', under === null && /spent \$126/.test(spending.watch.verdict().stop ?? ''));

    const mining = RunWatchTest.watch();
    for (let minute = 0; minute <= 10; minute++) { mining.clock.ms += RunWatch.MINUTE; mining.watch.observeMining({ stepsPerSecond: 0.7, lateReadShare: 0.1 }); }
    const miningVerdict = mining.watch.verdict();
    this.report('VDF under 0.8 a second for 10 minutes stops; late reads ask for a reader', /VDF steps/.test(miningVerdict.stop ?? '') && miningVerdict.addReader, miningVerdict.stop);
    this.finish();
  }
}

new RunWatchTest().run();
