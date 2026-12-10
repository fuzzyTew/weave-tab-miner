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
import { EntropySlices, RandomxBundle, RandomxDirectHost } from '../src/mining/randomx.js';
import { ChunkPacker } from '../src/mining/packing.js';
import { MiningIdentity } from '../src/mining/identity.js';
import { HeldStorage } from '../src/mining/held-storage.js';
import { TestCase } from './test-case.mjs';

class NativeEntropyTest extends TestCase {
  async run() {
    const said = [];
    const fallbackHost = { parallelism: 3, entropy: async () => new Uint8Array([1]) };
    const fallen = new EntropyHostWithFallback({ threads: 8, start: async () => { throw new Error('spawn weave-entropy ENOENT'); }, fallback: () => fallbackHost, log: (line) => said.push(line) });
    const answer = await fallen.entropy(new Uint8Array(32));
    this.report('when the native packer cannot start, the WebAssembly one packs, and says why', answer[0] === 1 && fallen.parallelism === 3 && /ENOENT/.test(said[0]), said[0]);

    // Packing with a source that hands out slices gives the same bytes as with whole entropies.
    const stubEntropy = async (key) => { const entropy = new Uint8Array(8 * 2 ** 20); entropy.fill(key[0]); for (let index = 0; index < entropy.length; index += 4096) entropy[index] = (index >> 12) & 255; return entropy; };
    const whole = { parallelism: 2, entropy: stubEntropy };
    const slicing = { parallelism: 2, slicesNatively: true, entropy: stubEntropy, entropySlices: async (key, starts, length) => EntropySlices.cut(await stubEntropy(key), starts, length) };
    const identity = MiningIdentity.fromAddress('wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4');
    const chunks = [0, 1, 2, 3].map((index) => ({ endOffset: HeldStorage.bucketEnd(5_000_000 + index * 37), bytes: new Uint8Array(262144).fill(index + 1) }));
    const [packedWhole, packedSliced] = await Promise.all([new ChunkPacker(identity, whole).packChunks(chunks), new ChunkPacker(identity, slicing).packChunks(chunks)]);
    this.report('packing from slices gives the same bytes as from whole entropies', packedWhole.every((bytes, index) => Bytes.equal(bytes, packedSliced[index])) && !Bytes.equal(packedWhole[0], chunks[0].bytes));

    if (!NativeEntropyHost.available()) {
      console.log('SKIP  native entropy: not built');
      return this.finish();
    }
    const native = await NativeEntropyHost.start({ threads: 2, fullMemory: false });
    const keys = [0, 1, 2].map((index) => Sha256.hash(new TextEncoder().encode(`native entropy test ${index}`)));
    const fromNative = await Promise.all(keys.map((key) => native.entropy(key)));
    const starts = [0, 8192 * 5, 8 * 2 ** 20 - 8192];
    const slices = await native.entropySlices(keys[1], starts, 8192);
    const outside = await native.entropySlices(keys[1], [8 * 2 ** 20], 8192).then(() => 'answered', (error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the count lines come on the error stream, beside the answers
    const counts = { ...native.counts };
    native.close();
    const wasm = new RandomxDirectHost(RandomxBundle.fromText(readFileSync(new URL('../vendor/randomx-arweave/randomx-arweave.iife.js', import.meta.url), 'utf8')));
    const fromWasm = await wasm.entropy(keys[1]);
    this.report('native entropy is the WebAssembly packer\'s, byte for byte', fromNative[1].length === 8 * 2 ** 20 && Bytes.equal(fromNative[1], fromWasm));
    this.report('slices are the entropy\'s bytes at each start, joined', slices.length === 3 * 8192 && starts.every((start, index) => Bytes.equal(slices.subarray(index * 8192, (index + 1) * 8192), fromWasm.subarray(start, start + 8192))));
    this.report('a slice past the end is refused, not made up', /could not make/.test(outside), outside);
    this.report('it counts what RandomX made apart from what its cache served', counts.made === 3 && counts.reused + counts.joined === 2, JSON.stringify(counts));
    this.report('each answer goes to its own request', !Bytes.equal(fromNative[0], fromNative[1]) && !Bytes.equal(fromNative[1], fromNative[2]));
    this.finish();
  }
}

await new NativeEntropyTest().run();
