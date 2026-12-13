// test/sha256-host.test.mjs — Sha256 hands large inputs to a host digest (Node's node:crypto)
// when given one, keeps short ones itself, and answers the same either way.
// Run: node test/sha256-host.test.mjs
import { createHash } from 'node:crypto';
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';
import { TestCase } from './test-case.mjs';

class Sha256HostTest extends TestCase {
  run() {
    const chunk = Uint8Array.from({ length: 262144 }, (_, index) => (index * 31) & 255);
    const parts = [chunk.subarray(0, 1000), chunk.subarray(1000)];
    const plain = Bytes.toHex(Sha256.hash(...parts));
    const short = Bytes.toHex(Sha256.hash(new TextEncoder().encode('abc')));

    let hostCalls = 0;
    Sha256.useHostDigest((given) => {
      hostCalls++;
      const hash = createHash('sha256');
      for (const part of given) hash.update(part);
      return new Uint8Array(hash.digest());
    });
    try {
      this.report('a large input goes to the host, in parts, and hashes the same', Bytes.toHex(Sha256.hash(...parts)) === plain && hostCalls === 1, `${hostCalls} call(s)`);
      this.report('a short input stays in JavaScript', Bytes.toHex(Sha256.hash(new TextEncoder().encode('abc'))) === short && hostCalls === 1);
      this.report('which is SHA-256', short === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    } finally {
      Sha256.useHostDigest(null, { fromBytes: Infinity });
    }
    this.finish();
  }
}

new Sha256HostTest().run();
