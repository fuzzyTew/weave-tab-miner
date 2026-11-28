// test/block-binary.test.mjs — each saved localnet block encoded to the binary form nodes
// accept (POST /block2) must equal, byte for byte, the binary the node itself served
// (GET /block2/height). Fixtures as in test/account-tree.test.mjs.
// Run: node test/block-binary.test.mjs [fixtures directory]   (default: ./localnet_fixtures)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { BlockBinary } from '../src/blocks/binary.js';
import { TestCase } from './test-case.mjs';

class BlockBinaryTest extends TestCase {
  constructor(fixturesDirectory) {
    super();
    this.fixturesDirectory = fixturesDirectory;
  }

  run() {
    if (!existsSync(this.fixturesDirectory)) {
      console.log(`SKIP  no localnet fixtures at ${this.fixturesDirectory}`);
      return;
    }
    for (const name of readdirSync(this.fixturesDirectory).filter((file) => file.startsWith('block_')).sort()) {
      const { child, childBinary } = JSON.parse(readFileSync(`${this.fixturesDirectory}/${name}`, 'utf8'));
      const ours = BlockBinary.encode(child);
      // The capture saved the node's bytes as standard base64.
      const theirs = new Uint8Array(Buffer.from(childBinary, 'base64'));
      let firstDifference = -1;
      for (let index = 0; index < Math.max(ours.length, theirs.length); index++) {
        if (ours[index] !== theirs[index]) { firstDifference = index; break; }
      }
      this.report(`block ${child.height}: ${ours.length} bytes, identical to the node's`, firstDifference < 0, firstDifference < 0 ? '' : `first difference at byte ${firstDifference} of ${theirs.length}`);
    }
    this.finish();
  }
}

new BlockBinaryTest(process.argv[2] ?? 'localnet_fixtures').run();
