// test/threshold.test.mjs — the threshold module's parts that need no real protocol: a block
// signed through ThresholdBlockKey (over the single-party stub) passes BlockVerifier, the
// protocol driver runs a toy three-party protocol over both transports, and a stalled one
// fails fast. Run: node test/threshold.test.mjs [fixtures directory]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { BlockSigner } from '../src/blocks/signer.js';
import { BlockVerifier } from '../src/blocks/block-verifier.js';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { ProtocolDriver } from '../src/threshold/protocol-driver.js';
import { SinglePartySigner, ThresholdBlockKey } from '../src/threshold/threshold-key.js';
import { BroadcastChannelTransport, MemoryTransportHub } from '../src/threshold/transports.js';
import { TestCase } from './test-case.mjs';

class SumProtocol {
  /**
   * A toy protocol in the driver's shape: each of `partyCount` parties broadcasts its
   * number, and outputs the sum of all of them once every other one has arrived.
   */
  constructor({ partyCount, value }) {
    Object.assign(this, { partyCount, value });
    this.sent = false;
    this.received = [];
  }

  proceed() {
    if (!this.sent) {
      this.sent = true;
      return { send: { to: null, payload: { value: this.value } } };
    }
    if (this.received.length < this.partyCount - 1) return { wait: true };
    return { output: this.received.reduce((total, value) => total + value, this.value) };
  }

  receive({ payload }) {
    this.received.push(payload.value);
  }
}

class BusyProtocol {
  /** A toy protocol that works `slices` times for `sliceMs` (busy, as a proof would be), yielding between, then outputs. */
  constructor({ slices, sliceMs }) {
    Object.assign(this, { slices, sliceMs });
    this.done = 0;
  }

  proceed() {
    if (this.done === this.slices) return { output: this.done };
    const until = performance.now() + this.sliceMs;
    while (performance.now() < until); // busy on purpose: the work being paced
    this.done++;
    return { yield: true };
  }

  receive() {}
}

class ThresholdTest extends TestCase {
  async run() {
    const sums = (transports) => Promise.all(transports.map((transport, index) =>
      ProtocolDriver.run({ machine: new SumProtocol({ partyCount: transports.length, value: index + 1 }), transport, timeoutMs: 2000 })));
    const hub = new MemoryTransportHub();
    this.report('three parties in memory each get the sum', (await sums([0, 1, 2].map((index) => hub.connect(index)))).join() === '6,6,6');
    const channels = [0, 1, 2].map((partyIndex) => new BroadcastChannelTransport({ sessionId: 'test', partyIndex }));
    this.report('three parties over a BroadcastChannel each get the sum', (await sums(channels)).join() === '6,6,6');
    channels.forEach((channel) => channel.close());

    const started = performance.now();
    await ProtocolDriver.run({ machine: new BusyProtocol({ slices: 5, sliceMs: 10 }), transport: new MemoryTransportHub().connect(0), dutyCycle: 0.25 });
    const share = 50 / (performance.now() - started);
    this.report('at a duty cycle of a quarter, the work takes about a quarter of the time', share > 0.18 && share < 0.3, `${(share * 100).toFixed(0)}% busy`);

    const lonely = new MemoryTransportHub();
    const stalled = await ProtocolDriver.run({ machine: new SumProtocol({ partyCount: 2, value: 1 }), transport: lonely.connect(0), timeoutMs: 50 }).catch((error) => error.message);
    this.report('a party left waiting fails after its timeout', /stalled/.test(stalled), stalled);
    const refusal = new AbortController();
    setTimeout(() => refusal.abort(new Error('party 1 refused')), 10);
    const aborted = await ProtocolDriver.run({ machine: new SumProtocol({ partyCount: 2, value: 1 }), transport: new MemoryTransportHub().connect(0), timeoutMs: 10_000, signal: refusal.signal }).catch((error) => error.message);
    this.report('an aborted run ends at once with the abort\'s reason', aborted === 'party 1 refused', aborted);

    const key = new ThresholdBlockKey({ signer: new SinglePartySigner(crypto.getRandomValues(new Uint8Array(32))) });
    this.report('a threshold key is a secp256k1 block key: 33-byte owner', key.ownerBytes.length === 33 && key.address.length === 43);
    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    if (!existsSync(fixtures)) {
      console.log(`SKIP  signing a block: no localnet fixtures at ${fixtures}`);
      return this.finish();
    }
    const { child } = JSON.parse(readFileSync(`${fixtures}/${readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0]}`, 'utf8'));
    const signed = await new BlockSigner({ key, guard: new DoubleSigningGuard({ storage: new MemoryStorage() }) }).sign(child);
    const problem = await BlockVerifier.problem(signed);
    this.report('a block signed through it passes BlockVerifier', problem === null, problem ?? '');
    this.finish();
  }
}

await new ThresholdTest().run();
