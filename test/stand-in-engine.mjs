// test/stand-in-engine.mjs — key making without the real threshold engine (whose primes take
// minutes; it is tested in threshold/cggmp24-wasm): the parties exchange real messages over
// the session's transport, as a real run's rounds do, and agree on a key from the formation.
import { Bytes } from '../src/core/bytes.js';
import { Sha256 } from '../src/core/sha256.js';

export class StandInEngine {
  /** Each party sends its index to the others over the transport and waits to hear from all; resolves a share naming the formation. */
  static async makeKeyShare({ formationId, partyIndex, partyCount, transport }) {
    const heard = new Set([partyIndex]);
    const all = new Promise((resolve) => transport.onMessage(({ from }) => { heard.add(from); if (heard.size === partyCount) resolve(); }));
    for (let party = 0; party < partyCount; party++) if (party !== partyIndex) await transport.send({ to: party, payload: { partyIndex } });
    await Promise.race([all, new Promise((resolve, reject) => setTimeout(() => reject(new Error('a party did not answer')), 200))]);
    return JSON.stringify({ formationId, partyIndex });
  }

  /** The key every party of one formation finds: 33 bytes from the formation's id. */
  static publicKeyOf(share) {
    return Bytes.concat(new Uint8Array([2]), Sha256.hash(new TextEncoder().encode(JSON.parse(share).formationId)));
  }
}
