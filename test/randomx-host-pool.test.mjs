// test/randomx-host-pool.test.mjs — RandomxHostPool spreads requests made together over its hosts;
// ChunkPacker keeps as many entropies asked for as its source's parallelism and packs the same
// bytes as one at a time; NodeWebWorker gives a Node thread a Web Worker's face both ways and lets
// Node exit once idle (the VDF worker's own test is test/node-web-worker.test.mjs). Stand-in hosts, so it runs in milliseconds (the real RandomX threads were
// checked against RandomxDirectHost by hand: equal entropies). Run: node test/randomx-host-pool.test.mjs
import { RandomxHostPool } from '../src/mining/randomx-host-pool.js';
import { ChunkPacker } from '../src/mining/packing.js';
import { ConsensusConstants } from '../src/core/constants.js';
import { MiningIdentity } from '../src/mining/identity.js';
import { NodeWebWorker } from '../apps/node/node-web-worker.mjs';
import { TestCase } from './test-case.mjs';

class StandInHost {
  /** Answers after `delayMs`, its entropy made from the key's first byte; counts what it was asked. */
  constructor(delayMs = 2) {
    Object.assign(this, { delayMs, asked: 0, inFlight: 0, mostInFlight: 0 });
  }

  async ready() {}

  async entropy(entropyKey) {
    this.asked++;
    this.mostInFlight = Math.max(this.mostInFlight, ++this.inFlight);
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.inFlight--;
    return new Uint8Array(ConsensusConstants.REPLICA_2_9_ENTROPY_SIZE).fill(entropyKey[0]);
  }

  async h0(preimage) {
    this.asked++;
    return preimage;
  }
}

class RandomxHostPoolTest extends TestCase {
  /** A source over `host` with the parallelism it claims, as RandomxSquaredEntropySource has. */
  static source(host) {
    return { isStub: false, parallelism: host.parallelism ?? 1, entropy: (key) => host.entropy(key) };
  }

  async run() {
    const hosts = [new StandInHost(), new StandInHost(), new StandInHost()];
    const pool = new RandomxHostPool(hosts);
    await Promise.all(Array.from({ length: 9 }, (_, index) => pool.entropy(new Uint8Array([index]))));
    this.report('requests made together spread evenly over the hosts', hosts.every((host) => host.asked === 3), hosts.map((host) => host.asked).join());
    this.report('none is left counted in flight', pool.queuedCount === 0);

    const identity = MiningIdentity.fromAddress('a'.repeat(43));
    const chunkSize = BigInt(ConsensusConstants.DATA_CHUNK_SIZE);
    const chunks = Array.from({ length: 6 }, (_, index) => ({ bytes: new Uint8Array(1000).fill(index + 1), endOffset: ConsensusConstants.STRICT_DATA_SPLIT_THRESHOLD + BigInt(index + 1) * chunkSize }));
    const single = new StandInHost();
    const one = await new ChunkPacker(identity, RandomxHostPoolTest.source(single)).packChunks(chunks);
    const pooled = new RandomxHostPool([new StandInHost(), new StandInHost(), new StandInHost(), new StandInHost()]);
    const many = await new ChunkPacker(identity, RandomxHostPoolTest.source(pooled)).packChunks(chunks);
    this.report('packing over a pool gives the same bytes as one host', one.every((packed, index) => Buffer.compare(packed, many[index]) === 0));
    this.report('one host is asked one entropy at a time', single.mostInFlight === 1);
    this.report('a pool of four is kept busy, one entropy each', pooled.hosts.every((host) => host.mostInFlight === 1 && host.asked > 0), pooled.hosts.map((host) => host.asked).join());

    const worker = new NodeWebWorker(new URL('./fixtures/echo-thread.mjs', import.meta.url));
    const buffer = new Uint8Array(1024).buffer;
    const reply = await new Promise((resolve) => { worker.onmessage = ({ data }) => resolve(data); worker.postMessage({ id: 1, buffer }, [buffer]); });
    this.report('a Web Worker module answers through NodeWebWorker, and a transferred buffer moves rather than copies', reply.echoed.id === 1 && reply.bytes === 1024 && buffer.byteLength === 0, JSON.stringify({ id: reply.echoed.id, bytes: reply.bytes, leftHere: buffer.byteLength }));
    this.report('with nothing outstanding the thread no longer holds Node open', worker.outstanding === 0);
    // One rule sizes the pool for Node and the page: cores but one, as memory allows, under a ceiling.
    const gib = 2 ** 30;
    const sized = [
      RandomxHostPool.threadsFor({ cores: 26, memoryBytes: 31 * gib }),
      RandomxHostPool.threadsFor({ cores: 8, memoryBytes: 4 * gib }),
      RandomxHostPool.threadsFor({ cores: 16, memoryBytes: 8 * gib, maxThreads: 4 }),
      RandomxHostPool.threadsFor({ cores: 1, memoryBytes: 1 * gib }),
    ];
    this.report('threads are cores but one, as memory allows, under a ceiling, and at least one', sized.join() === '25,3,4,1', sized.join());
    this.finish();
  }
}

await new RandomxHostPoolTest().run();
