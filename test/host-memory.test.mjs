// test/host-memory.test.mjs — HostMemory takes a container's control-group limit over the
// machine's memory (v2 and v1 files), and the machine's when there is no limit.
// Run: node test/host-memory.test.mjs
import { HostMemory } from '../apps/node/host-memory.mjs';
import { TestCase } from './test-case.mjs';

class HostMemoryTest extends TestCase {
  run() {
    const GiB = 2 ** 30;
    const machine = { machineFree: () => 13.5 * GiB, machineTotal: () => 15.5 * GiB };
    const files = (entries) => (path) => entries[path] ?? null;

    // As Dec 15: an "8 GB" offer on a 15.5 GiB machine.
    const v2 = new HostMemory({ ...machine, read: files({ '/sys/fs/cgroup/memory.max': `${8 * GiB}\n`, '/sys/fs/cgroup/memory.current': `${1 * GiB}\n` }) });
    this.report('a v2 group\'s limit bounds free and total', v2.free() === 7 * GiB && v2.total() === 8 * GiB, `${v2.free() / GiB} of ${v2.total() / GiB} GiB`);
    const v1 = new HostMemory({ ...machine, read: files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': `${6 * GiB}`, '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${2 * GiB}` }) });
    this.report('so does a v1 group\'s', v1.free() === 4 * GiB && v1.total() === 6 * GiB);
    const unlimited = new HostMemory({ ...machine, read: files({ '/sys/fs/cgroup/memory.max': 'max\n', '/sys/fs/cgroup/memory.current': `${GiB}` }) });
    const hugeV1 = new HostMemory({ ...machine, read: files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712', '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${GiB}` }) });
    const none = new HostMemory({ ...machine, read: () => null });
    this.report('no limit ("max", v1\'s huge number, or no files) is the machine\'s memory', [unlimited, hugeV1, none].every((memory) => memory.free() === 13.5 * GiB && memory.total() === 15.5 * GiB));
    const tight = new HostMemory({ ...machine, read: files({ '/sys/fs/cgroup/memory.max': `${8 * GiB}`, '/sys/fs/cgroup/memory.current': `${9 * GiB}` }) });
    this.report('a group over its limit has nothing free, never less', tight.free() === 0);
    this.finish();
  }
}

new HostMemoryTest().run();
