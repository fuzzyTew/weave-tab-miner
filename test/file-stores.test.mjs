// test/file-stores.test.mjs — the Node miner's file-backed stores: objects keep BigInts and
// byte arrays, strings survive a new instance (a restart), and a ChainStateStore and a
// DoubleSigningGuard work over them.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileObjectStore, FileStringStorage } from '../apps/node/file-stores.mjs';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { TestCase } from './test-case.mjs';

class FileStoresTest extends TestCase {
  async run() {
    const directory = mkdtempSync(join(tmpdir(), 'weave-file-stores-'));
    try {
      const objects = new FileObjectStore({ directory: join(directory, 'objects') });
      this.report('a missing key reads as undefined', (await objects.get('latest')) === undefined);
      await objects.put('latest', { big: 2n ** 70n, bytes: new Uint8Array([1, 2, 3]), list: [{ a: 1 }] });
      const back = await new FileObjectStore({ directory: join(directory, 'objects') }).get('latest');
      this.report('objects come back with BigInts and byte arrays intact, from a new instance', back.big === 2n ** 70n && back.bytes instanceof Uint8Array && back.bytes[2] === 3 && back.list[0].a === 1);

      const path = join(directory, 'signed.json');
      const guard = new DoubleSigningGuard({ storage: new FileStringStorage({ path }) });
      await guard.record('addr', { height: 5, cumulativeDiff: 50n, previousCumulativeDiff: 40n, blockHash: 'h1' });
      const restarted = new DoubleSigningGuard({ storage: new FileStringStorage({ path }) });
      const conflict = (await restarted.conflictFor('addr', { height: 5, cumulativeDiff: 50n, previousCumulativeDiff: 40n, blockHash: 'h2' }));
      this.report('a signature recorded before a restart still blocks a second block at that height', conflict?.blockHash === 'h1');

      writeFileSync(path, '{not json');
      let refused = false;
      try {
        new FileStringStorage({ path });
      } catch {
        refused = true;
      }
      this.report('an unreadable record file stops, rather than starting with no records', refused);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    this.finish();
  }
}

await new FileStoresTest().run();
