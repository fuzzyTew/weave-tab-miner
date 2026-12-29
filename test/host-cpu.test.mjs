// test/host-cpu.test.mjs — HostCpu reads a control group's CPU quota (v2 and v1); NativeEntropyHost.tuneParallelism
// keeps the number at once that makes entropies fastest, timed on a stand-in whose speed is set (time scaled down).
import { HostCpu } from '../apps/node/host-cpu.mjs';
import { NativeEntropyHost } from '../apps/node/native-entropy.mjs';
import { TestCase } from './test-case.mjs';

class HostCpuTest extends TestCase {
  static cpu(files, visible = 64) {
    return new HostCpu({ read: (path) => files[path] ?? null, visible: () => visible });
  }

  async run() {
    const v2 = HostCpuTest.cpu({ '/sys/fs/cgroup/cpu.max': '1066666 100000\n' });
    this.report('a v2 quota of 10.7 cores is read, and 11 are usable of 64', Math.abs(v2.quotaCores - 10.67) < 0.01 && v2.usable() === 11 && v2.summary() === '10.7 of 64 cores (quota)', v2.summary());
    const none = HostCpuTest.cpu({ '/sys/fs/cgroup/cpu.max': 'max 100000' });
    this.report('"max" is no quota: every visible core', none.quotaCores === null && none.usable() === 64 && none.summary() === '64 cores');
    const v1 = HostCpuTest.cpu({ '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '400000', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000' }, 8);
    this.report('a v1 quota of 4 cores', v1.usable() === 4);
    const v1none = HostCpuTest.cpu({ '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000' }, 8);
    this.report('v1 -1 is no quota', v1none.usable() === 8);
    const bigQuota = HostCpuTest.cpu({ '/sys/fs/cgroup/cpu.max': '1600000 100000' }, 8);
    this.report('a quota past the visible cores changes nothing', bigQuota.usable() === 8 && bigQuota.summary() === '8 cores');

    // A stand-in packer on 4 cores' worth of time: up to 4 at once each take 1 ms; past that, each extra one
    // slows them all (as threads over a quota are throttled and fight over cache), so 4 at once is fastest.
    const host = Object.create(NativeEntropyHost.prototype);
    let inFlight = 0;
    host.entropySlices = async () => {
      inFlight++;
      const milliseconds = inFlight <= 4 ? 1 : inFlight * 0.4;
      await new Promise((resolve) => setTimeout(resolve, milliseconds));
      inFlight--;
      return new Uint8Array(8);
    };
    const tuning = await host.tuneParallelism([4, 32], { perRound: 64 });
    this.report('the faster number at once is kept as parallelism', tuning.chosen === 4 && host.parallelism === 4 && tuning.perSecond[4] > tuning.perSecond[32], JSON.stringify(tuning.perSecond));
    const single = await host.tuneParallelism([8, 8]);
    this.report('one candidate is not timed', single.chosen === 8 && Object.keys(single.perSecond).length === 0);
    this.finish();
  }
}

new HostCpuTest().run();
