// test/merkle-path.test.mjs — MerklePath against trees DataMerkle builds, and against the
// localnet blocks' real proofs: each tx_path's leaf must be the root its data_path claims,
// and a changed byte or a wrong offset must fail.
// Run: node test/merkle-path.test.mjs [fixtures directory]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { MerklePath } from '../src/blocks/merkle-path.js';
import { Bytes } from '../src/core/bytes.js';
import { DataMerkle } from '../src/wallet/transaction.js';
import { TestCase } from './test-case.mjs';

class MerklePathTest extends TestCase {
  /** A proof for leaf 1 of three leaves, built by hand: root = branch(branch(0, 1), 2). */
  static handBuiltProof(leaves) {
    const leafId = ({ dataHash, endOffset }) => MerklePath.nodeId(dataHash, DataMerkle.offsetBytes(endOffset));
    const note = (offset) => DataMerkle.offsetBytes(offset);
    const lower = MerklePath.nodeId(leafId(leaves[0]), leafId(leaves[1]), note(leaves[0].endOffset));
    const path = Bytes.concat(
      lower, leafId(leaves[2]), note(leaves[1].endOffset),
      leafId(leaves[0]), leafId(leaves[1]), note(leaves[0].endOffset),
      leaves[1].dataHash, DataMerkle.offsetBytes(leaves[1].endOffset),
    );
    return path;
  }

  run() {
    const leaves = [100n, 250n, 400n].map((endOffset, index) => ({ dataHash: new Uint8Array(32).fill(index + 1), endOffset }));
    const root = DataMerkle.rootOfLeaves(leaves);
    const path = MerklePathTest.handBuiltProof(leaves);
    const proven = MerklePath.validate(root, 180n, 0n, 400n, path);
    this.report('a proof for the middle leaf validates against DataMerkle\'s root, with its bounds', proven.leaf && Bytes.equal(proven.leaf, leaves[1].dataHash) && proven.start === 100n && proven.end === 250n, proven.problem ?? `[${proven.start}, ${proven.end})`);
    const wrongPlace = MerklePath.validate(root, 50n, 0n, 400n, path);
    this.report('the same proof at an offset in another leaf fails', Boolean(wrongPlace.problem), wrongPlace.problem);
    const changed = path.slice();
    changed[40] ^= 1;
    this.report('a proof with one byte changed fails', Boolean(MerklePath.validate(root, 180n, 0n, 400n, changed).problem));
    const walked = MerklePath.walk(path);
    this.report('walk finds the leaf and root a proof claims', Bytes.equal(walked.rootId, root) && walked.start === 100n && walked.end === 250n);

    const fixtures = process.argv[2] ?? 'localnet_fixtures';
    if (!existsSync(fixtures)) {
      console.log(`SKIP  real proofs: no localnet fixtures at ${fixtures}`);
      return this.finish();
    }
    let chained = 0;
    let proofs = 0;
    for (const name of readdirSync(fixtures).filter((file) => file.startsWith('block_'))) {
      const { child } = JSON.parse(readFileSync(`${fixtures}/${name}`, 'utf8'));
      for (const proof of ['poa', 'poa2']) {
        if (!child[proof]?.tx_path) continue;
        proofs++;
        const transaction = MerklePath.walk(Bytes.fromBase64Url(child[proof].tx_path));
        const data = MerklePath.walk(Bytes.fromBase64Url(child[proof].data_path));
        if (!transaction.problem && !data.problem && Bytes.equal(transaction.leaf, data.rootId)) chained++;
      }
    }
    this.report('every localnet tx_path leads to the data root its data_path starts from', proofs > 0 && chained === proofs, `${chained} of ${proofs}`);
    this.finish();
  }
}

new MerklePathTest().run();
