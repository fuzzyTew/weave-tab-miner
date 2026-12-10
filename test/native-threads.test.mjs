// test/native-threads.test.mjs — NativeEntropyHost.threadsFor reads --pack-threads: one a
// core, a multiple of the cores (to measure hyperthreading), or a number; anything else is refused.
// Run: node test/native-threads.test.mjs
import { NativeEntropyHost } from '../apps/node/native-entropy.mjs';
import { TestCase } from './test-case.mjs';

class NativeThreadsTest extends TestCase {
  run() {
    this.report('auto is one a core', NativeEntropyHost.threadsFor('auto', 13) === 13);
    this.report('a multiple rounds to whole threads', NativeEntropyHost.threadsFor('1.5x', 13) === 20 && NativeEntropyHost.threadsFor('2x', 13) === 26);
    this.report('a number is that many', NativeEntropyHost.threadsFor('6', 13) === 6);
    const refused = ['0', 'lots', '-2x', '0x'].filter((option) => { try { NativeEntropyHost.threadsFor(option, 13); return false; } catch { return true; } });
    this.report('nonsense is refused', refused.length === 4, refused.join());
    this.finish();
  }
}

new NativeThreadsTest().run();
