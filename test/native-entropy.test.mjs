// test/native-entropy.test.mjs — the native packer (native/weave-entropy) makes the same replica
// 2.9 entropy as the WebAssembly one, byte for byte, answers requests out of order by id, and
// a miner falls back to WebAssembly when it cannot start. Light mode, so setup takes about a
// second rather than building the 2 GiB dataset. Skips the native part if it is not built
// (cmake -S native/weave-entropy -B native/weave-entropy/build && cmake --build native/weave-entropy/build).
// Run: node test/native-entropy.test.mjs
import { readFileSync } from 'node:fs';
import { EntropyHostWithFallback, NativeEntropyHost } from '../apps/node/native-entropy.mjs';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { RandomxBundle, RandomxDirectHost } from '../src/mining/randomx.js';
import { TestCase } from './test-case.mjs';

class NativeEntropyTest extends TestCase {
  async run() {
    const said = [];
    const fallbackHost = { parallelism: 3, entropy: async () => new Uint8Array([1]) };
    const fallen = new EntropyHostWithFallback({ threads: 8, start: async () => { throw new Error('spawn weave-entropy ENOENT'); }, fallback: () => fallbackHost, log: (line) => said.push(line) });
    const answer = await fallen.entropy(new Uint8Array(32));
    this.report('when the native packer cannot start, the WebAssembly one packs, and says why', answer[0] === 1 && fallen.parallelism === 3 && /ENOENT/.test(said[0]), said[0]);

    if (!NativeEntropyHost.available()) {
      console.log('SKIP  native entropy: not built');
      return this.finish();
    }
    const native = await NativeEntropyHost.start({ threads: 2, fullMemory: false });
    const keys = [0, 1, 2].map((index) => Sha256.hash(new TextEncoder().encode(`native entropy test ${index}`)));
    const fromNative = await Promise.all(keys.map((key) => native.entropy(key)));
    native.close();
    const wasm = new RandomxDirectHost(RandomxBundle.fromText(readFileSync(new URL('../vendor/randomx-arweave/randomx-arweave.iife.js', import.meta.url), 'utf8')));
    const fromWasm = await wasm.entropy(keys[1]);
    this.report('native entropy is the WebAssembly packer\'s, byte for byte', fromNative[1].length === 8 * 2 ** 20 && Bytes.equal(fromNative[1], fromWasm));
    this.report('each answer goes to its own request', !Bytes.equal(fromNative[0], fromNative[1]) && !Bytes.equal(fromNative[1], fromNative[2]));
    this.finish();
  }
}

await new NativeEntropyTest().run();
