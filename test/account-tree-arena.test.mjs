// test/account-tree-arena.test.mjs — AccountTree (nodes in typed arrays) against the first,
// object-per-node tree (test/reference-account-tree.mjs) on random changes. The first tree
// is built afresh from the accounts at each comparison: a Patricia tree's root depends only
// on its accounts, and the first tree's remove could leave a node with neither account nor
// children, which it could not hash. Keys of mixed
// lengths (the empty one, prefixes of others, long shared beginnings) so every split and
// removal path runs, both account forms, undone changes, snapshots and heap compaction.
// Run: node test/account-tree-arena.test.mjs
import { createHash } from 'node:crypto';
import { AccountTree } from '../src/blocks/account-tree.js';
import { AccountTreeSnapshot } from '../src/blocks/account-tree-snapshot.js';
import { Bytes } from '../src/core/bytes.js';
import { ReferenceAccountTree } from './reference-account-tree.mjs';
import { TestCase } from './test-case.mjs';

class AccountTreeArenaTest extends TestCase {
  /** Node's own SHA-384: the trees are compared, not the hash. */
  static sha384(bytes) {
    return new Uint8Array(createHash('sha384').update(bytes).digest());
  }

  /** A seeded generator, so a failure repeats (xorshift32: small and good enough for picking test cases). */
  constructor(seed = 12345) {
    super();
    this.state = seed;
  }

  random(limit) {
    this.state ^= this.state << 13;
    this.state ^= this.state >>> 17;
    this.state ^= this.state << 5;
    return (this.state >>> 0) % limit;
  }

  /** Keys drawn from a small alphabet and few lengths, so they share beginnings and end inside each other. */
  randomKey() {
    const length = [0, 1, 2, 3, 5, 8, 32][this.random(7)];
    return Uint8Array.from({ length }, () => [0, 1, 2, 255][this.random(4)]);
  }

  randomAccount() {
    const account = { balance: BigInt(this.random(1000)) * 10n ** BigInt(this.random(20)), lastTx: Uint8Array.from({ length: [0, 32][this.random(2)] }, () => this.random(256)) };
    if (this.random(2)) Object.assign(account, { denomination: 1 + this.random(3), miningPermission: Boolean(this.random(2)) });
    return account;
  }

  static same(left, right) {
    if (left === undefined || right === undefined) return left === right;
    return left.balance === right.balance && Bytes.equal(left.lastTx, right.lastTx) && left.denomination === right.denomination && left.miningPermission === right.miningPermission;
  }

  async run() {
    const options = { sha384: AccountTreeArenaTest.sha384 };
    // A tiny start, so the arrays grow and the heap compacts many times.
    const tree = new AccountTree({ ...options, initialNodes: 2 });
    tree.heap = new Uint8Array(64);
    let compactions = 0;
    const compactHeap = tree.compactHeap.bind(tree);
    tree.compactHeap = () => { compactions++; compactHeap(); };
    const accounts = new Map(); // key as hex -> { key, account }
    const freshReference = () => {
      const reference = new ReferenceAccountTree(options);
      for (const { key, account } of accounts.values()) reference.insert(key, account);
      return reference;
    };
    const keys = [];
    let rootsAgree = true;
    let accountsAgree = true;
    let sizesAgree = true;
    for (let step = 0; step < 2000; step++) {
      const reuse = keys.length && this.random(3) === 0;
      const key = reuse ? keys[this.random(keys.length)] : this.randomKey();
      if (!reuse) keys.push(key);
      if (this.random(4) === 0) {
        tree.remove(key);
        accounts.delete(Bytes.toHex(key));
      } else {
        const account = this.randomAccount();
        tree.insert(key, account);
        accounts.set(Bytes.toHex(key), { key, account });
      }
      sizesAgree &&= tree.size === accounts.size;
      if (step % 125 === 0) {
        const reference = freshReference();
        rootsAgree &&= Bytes.equal(await tree.rootHash(), await reference.rootHash());
        accountsAgree &&= keys.every((each) => AccountTreeArenaTest.same(tree.get(each), reference.get(each)));
      }
    }
    rootsAgree &&= Bytes.equal(await tree.rootHash(), await freshReference().rootHash());
    this.report('over 2,000 random inserts and removals, the roots agree with the first tree', rootsAgree, `${tree.size} accounts, ${tree.nodeCount} node numbers, heap ${tree.heapUsed} bytes`);
    this.report('and so do the accounts and their count', accountsAgree && sizesAgree);
    this.report('the heap was compacted along the way, and stayed small', compactions > 0 && tree.heapUsed < 64 * 1024, `${compactions} compactions`);

    const before = await tree.rootHash();
    const changedRoot = await tree.withUndoneChanges(async (changing) => {
      for (let step = 0; step < 50; step++) changing.putAccount(this.randomKey(), { ...this.randomAccount(), denomination: 1 });
      return changing.rootHash();
    });
    this.report('changes made inside withUndoneChanges are undone', Bytes.equal(await tree.rootHash(), before) && !Bytes.equal(changedRoot, before));

    const halfHashed = AccountTreeSnapshot.decode(AccountTreeSnapshot.encode(tree), options);
    tree.insert(new Uint8Array([7, 7, 7]), this.randomAccount()); // leaves some hashes unworked
    const reloaded = AccountTreeSnapshot.decode(AccountTreeSnapshot.encode(tree), options);
    const oracle = AccountTreeSnapshot.decode(AccountTreeSnapshot.encode(tree), options);
    this.report('a snapshot comes back with the same root and accounts', Bytes.equal(await reloaded.rootHash(), await tree.rootHash()) && Bytes.equal(await halfHashed.rootHash(), before)
      && keys.every((each) => AccountTreeArenaTest.same(reloaded.get(each), tree.get(each))) && reloaded.size === oracle.size);

    const empty = new AccountTree(options);
    empty.insert(new Uint8Array(32).fill(9), this.randomAccount());
    empty.remove(new Uint8Array(32).fill(9));
    this.report('a tree emptied again has the empty root', (await empty.rootHash()).length === 0 && empty.size === 0);
    this.finish();
  }
}

new AccountTreeArenaTest().run();
