// src/blocks/account-tree.js — Arweave's account tree and its root hash (a block's `wallet_list`),
// ported from the node: ar_patricia_tree_core.erl (insert, compute_hash) with the account
// hashing of ar_block.erl wallet_list_hash_fun. Step 1 of docs/TODO.md "Turn a solution into a block".
//
// A Patricia tree (also called a radix tree) stores keys by their shared beginnings: each
// node holds the bytes its keys have in common, and branches where they differ.
import { Bytes } from '../core/bytes.js';
import { Denomination } from '../core/denomination.js';
import { Sha384 } from '../core/sha384.js';

export class AccountTree {
  /**
   * Accounts keyed by address bytes. Mirrors the node's tree node for node, so its root
   * matches whatever order accounts were inserted in.
   *
   * Nodes live in an arena: parallel typed arrays indexed by node number (0 is the root)
   * rather than one object each, so 300,000 accounts are a few dozen large arrays, which the
   * garbage collector passes over, instead of millions of small objects it must trace (that
   * took half of a followed block's time). A node's suffix and account are byte ranges in
   * one growing byte heap; replaced bytes are left behind there and the heap is compacted
   * once they outweigh the live bytes. A node is found from its parent by its head: the one
   * byte that sets it apart from its siblings (the byte after its parent's key and suffix),
   * through one Map from (parent, head) to node, and siblings are linked in head order, the
   * order the node hashes children in (gb_sets of keys that differ only in that byte).
   * An account with an empty address (the localnet has one) is the root's child with no
   * head, NO_HEAD, which sorts first, as an empty key does.
   *
   * `sha384(bytes)` may return a Uint8Array or a Promise of one; the default is the
   * library's synchronous Sha384 (about 50 s for 300,000 accounts in Node); Node's own
   * crypto is about three times faster; WebCrypto's asynchronous digest far slower.
   * Hashing pauses every `leavesPerPause` leaves, letting other work run (a page stays
   * responsive and its miner on pace); fewer means smoother, at some cost in speed.
   */
  static ROOT = 0;
  static NONE = -1;
  static NO_HEAD = -1;
  static HASH_LENGTH = 48;
  // Bits of a node's flags.
  static IN_USE = 1;
  static HAS_HASH = 2;
  static HAS_ACCOUNT = 4;
  static MINING_ALLOWED = 8;

  constructor({ sha384 = Sha384.hash, leavesPerPause = 2000, initialNodes = 1024 } = {}) {
    Object.assign(this, { sha384, leavesPerPause });
    this.size = 0;
    this.leavesSinceYield = 0;
    this.tagHashes = new Map();
    this.capacity = 0;
    this.nodeCount = 0; // node numbers handed out, freed ones included
    this.freeNodes = [];
    this.childByHead = new Map(); // parent * 257 + head + 1 -> node
    this.heap = new Uint8Array(1 << 16);
    this.heapUsed = 0;
    this.heapGarbage = 0;
    this.grow(initialNodes);
    this.newNode(AccountTree.NONE, AccountTree.NO_HEAD, 0, 0);
  }

  /** Makes room for `capacity` nodes, keeping what the arrays hold. */
  grow(capacity) {
    const grown = (Type, old, width = 1) => {
      const array = new Type(capacity * width);
      if (old) array.set(old);
      return array;
    };
    this.parent = grown(Int32Array, this.parent);
    this.firstChild = grown(Int32Array, this.firstChild);
    this.nextSibling = grown(Int32Array, this.nextSibling);
    this.head = grown(Int16Array, this.head);
    this.flags = grown(Uint8Array, this.flags);
    this.suffixStart = grown(Uint32Array, this.suffixStart);
    this.suffixLength = grown(Uint16Array, this.suffixLength);
    this.accountStart = grown(Uint32Array, this.accountStart);
    this.accountLength = grown(Uint16Array, this.accountLength);
    this.denomination = grown(Uint32Array, this.denomination); // 0: the short form
    this.hashes = grown(Uint8Array, this.hashes, AccountTree.HASH_LENGTH);
    this.capacity = capacity;
  }

  /** A new childless node, its suffix the heap's bytes at suffixStart; not yet linked to its parent. */
  newNode(parent, head, suffixStart, suffixLength) {
    let node = this.freeNodes.pop();
    if (node === undefined) {
      if (this.nodeCount === this.capacity) this.grow(this.capacity * 2);
      node = this.nodeCount++;
    }
    this.parent[node] = parent;
    this.firstChild[node] = AccountTree.NONE;
    this.nextSibling[node] = AccountTree.NONE;
    this.head[node] = head;
    this.flags[node] = AccountTree.IN_USE;
    this.suffixStart[node] = suffixStart;
    this.suffixLength[node] = suffixLength;
    this.accountLength[node] = 0;
    this.denomination[node] = 0;
    return node;
  }

  static childKey(parent, head) {
    return parent * 257 + head + 1;
  }

  child(parent, head) {
    return this.childByHead.get(AccountTree.childKey(parent, head)) ?? AccountTree.NONE;
  }

  /** Puts `node` among its parent's children, in head order. */
  linkChild(node) {
    const parent = this.parent[node];
    const head = this.head[node];
    this.childByHead.set(AccountTree.childKey(parent, head), node);
    let previous = AccountTree.NONE;
    let current = this.firstChild[parent];
    while (current !== AccountTree.NONE && this.head[current] < head) {
      previous = current;
      current = this.nextSibling[current];
    }
    this.nextSibling[node] = current;
    if (previous === AccountTree.NONE) this.firstChild[parent] = node;
    else this.nextSibling[previous] = node;
  }

  /** Takes `node` out of its parent's children. */
  unlinkChild(node) {
    const parent = this.parent[node];
    this.childByHead.delete(AccountTree.childKey(parent, this.head[node]));
    if (this.firstChild[parent] === node) {
      this.firstChild[parent] = this.nextSibling[node];
      return;
    }
    let previous = this.firstChild[parent];
    while (this.nextSibling[previous] !== node) previous = this.nextSibling[previous];
    this.nextSibling[previous] = this.nextSibling[node];
  }

  /** A node's children, in hashing order. */
  childrenOf(node) {
    const children = [];
    for (let child = this.firstChild[node]; child !== AccountTree.NONE; child = this.nextSibling[child]) children.push(child);
    return children;
  }

  /** Copies bytes into the heap; answers where they start. Compacts first when garbage outweighs the live bytes. */
  storeBytes(...parts) {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    if (this.heapUsed + length > this.heap.length) {
      if (this.heapGarbage > this.heapUsed / 2) this.compactHeap();
      if (this.heapUsed + length > this.heap.length) {
        let size = this.heap.length * 2;
        while (size < this.heapUsed + length) size *= 2;
        const grown = new Uint8Array(size);
        grown.set(this.heap.subarray(0, this.heapUsed));
        this.heap = grown;
      }
    }
    const start = this.heapUsed;
    for (const part of parts) {
      this.heap.set(part, this.heapUsed);
      this.heapUsed += part.length;
    }
    return start;
  }

  /** Copies every live node's suffix and account into a fresh heap, leaving the garbage behind. */
  compactHeap() {
    const old = this.heap;
    this.heap = new Uint8Array(old.length);
    this.heapUsed = 0;
    for (let node = 0; node < this.nodeCount; node++) {
      if (!(this.flags[node] & AccountTree.IN_USE)) continue;
      const suffixStart = this.suffixStart[node];
      this.suffixStart[node] = this.storeBytes(old.subarray(suffixStart, suffixStart + this.suffixLength[node]));
      if (this.flags[node] & AccountTree.HAS_ACCOUNT) {
        const accountStart = this.accountStart[node];
        this.accountStart[node] = this.storeBytes(old.subarray(accountStart, accountStart + this.accountLength[node]));
      }
    }
    this.heapGarbage = 0;
  }

  suffixOf(node) {
    return this.heap.subarray(this.suffixStart[node], this.suffixStart[node] + this.suffixLength[node]);
  }

  /** The number of bytes `node`'s suffix and `key` from `offset` have in common. */
  commonSuffixLength(node, key, offset) {
    const start = this.suffixStart[node];
    const limit = Math.min(this.suffixLength[node], key.length - offset);
    let index = 0;
    while (index < limit && this.heap[start + index] === key[offset + index]) index++;
    return index;
  }

  /**
   * Stores an account on a node: its balance as the unsigned big-endian bytes the hash takes
   * and its last transaction, each with a length byte; the long form's denomination and
   * mining permission beside them.
   */
  setAccount(node, account) {
    if (this.flags[node] & AccountTree.HAS_ACCOUNT) this.heapGarbage += this.accountLength[node];
    const balance = AccountTree.unsignedBytes(account.balance);
    this.storeAccountBytes(node, balance, account.lastTx, account.denomination ?? 0, account.miningPermission);
  }

  storeAccountBytes(node, balanceBytes, lastTx, denomination, miningPermission) {
    if (balanceBytes.length > 255 || lastTx.length > 255) throw new Error('an account field longer than 255 bytes');
    this.accountStart[node] = this.storeBytes([balanceBytes.length], balanceBytes, [lastTx.length], lastTx);
    this.accountLength[node] = 2 + balanceBytes.length + lastTx.length;
    this.denomination[node] = denomination;
    this.flags[node] = (this.flags[node] & ~AccountTree.MINING_ALLOWED) | AccountTree.HAS_ACCOUNT | (denomination && miningPermission ? AccountTree.MINING_ALLOWED : 0);
  }

  clearAccount(node) {
    this.heapGarbage += this.accountLength[node];
    this.accountLength[node] = 0;
    this.flags[node] &= ~(AccountTree.HAS_ACCOUNT | AccountTree.MINING_ALLOWED);
  }

  /** A node's stored balance bytes and last transaction, as views into the heap (valid until the next change). */
  accountBytes(node) {
    const start = this.accountStart[node];
    const balanceLength = this.heap[start];
    const lastTxLength = this.heap[start + 1 + balanceLength];
    return {
      balance: this.heap.subarray(start + 1, start + 1 + balanceLength),
      lastTx: this.heap.subarray(start + 2 + balanceLength, start + 2 + balanceLength + lastTxLength),
    };
  }

  /** A node's account as { balance, lastTx } (plus { denomination, miningPermission } in the long form), or undefined. */
  accountOf(node) {
    if (!(this.flags[node] & AccountTree.HAS_ACCOUNT)) return undefined;
    const { balance, lastTx } = this.accountBytes(node);
    const account = { balance: AccountTree.bigIntFrom(balance), lastTx: lastTx.slice() };
    if (this.denomination[node]) Object.assign(account, { denomination: this.denomination[node], miningPermission: Boolean(this.flags[node] & AccountTree.MINING_ALLOWED) });
    return account;
  }

  /** Big-endian unsigned bytes as a BigInt; small ones without a BigInt per byte. */
  static bigIntFrom(bytes) {
    if (bytes.length <= 6) {
      let value = 0;
      for (const byte of bytes) value = value * 256 + byte;
      return BigInt(value);
    }
    let hex = '0x';
    for (const byte of bytes) hex += (byte < 16 ? '0' : '') + byte.toString(16);
    return BigInt(hex);
  }

  /** The hash cached on a node (a view, valid until the node changes), or null. */
  hashOf(node) {
    if (!(this.flags[node] & AccountTree.HAS_HASH)) return null;
    return this.hashes.subarray(node * AccountTree.HASH_LENGTH, (node + 1) * AccountTree.HASH_LENGTH);
  }

  setHash(node, hash) {
    this.hashes.set(hash, node * AccountTree.HASH_LENGTH);
    this.flags[node] |= AccountTree.HAS_HASH;
    return this.hashOf(node);
  }

  /** Forgets the hashes of `node` and every node above it. */
  invalidate(node) {
    for (let current = node; current !== AccountTree.NONE; current = this.parent[current]) this.flags[current] &= ~AccountTree.HAS_HASH;
  }

  /** The whole key (address) a node's account is stored under: each head and suffix from the root down. */
  fullKey(node) {
    const parts = [];
    let length = 0;
    for (let current = node; current !== AccountTree.ROOT; current = this.parent[current]) {
      parts.push(this.suffixOf(current));
      length += this.suffixLength[current];
      if (this.head[current] !== AccountTree.NO_HEAD) {
        parts.push([this.head[current]]);
        length++;
      }
    }
    const key = new Uint8Array(length);
    let offset = 0;
    for (let index = parts.length - 1; index >= 0; index--) {
      key.set(parts[index], offset);
      offset += parts[index].length;
    }
    return key;
  }

  /**
   * Adds or replaces an account. `account` is { balance (BigInt), lastTx (Uint8Array) } for
   * old-style accounts, plus { denomination, miningPermission } for new-style ones.
   * Follows the node's insert: walk down by heads while a node's suffix begins the rest of
   * the key, then add a leaf, or split the node where the key and its suffix part ways.
   */
  insert(addressBytes, account) {
    const key = addressBytes;
    let level = 1; // the key's bytes up to here are the next node's parent's key, suffix and its head
    let parent = AccountTree.ROOT;
    for (;;) {
      const head = level <= key.length ? key[level - 1] : AccountTree.NO_HEAD;
      const node = this.child(parent, head);
      const restLength = Math.max(0, key.length - level);
      if (node === AccountTree.NONE) {
        const leaf = this.newNode(parent, head, this.storeBytes(key.subarray(level)), restLength);
        this.setAccount(leaf, account);
        this.linkChild(leaf);
        this.size++;
        this.invalidate(parent);
        return;
      }
      const suffixLength = this.suffixLength[node];
      const commonLength = this.commonSuffixLength(node, key, level);
      if (commonLength === suffixLength && restLength === suffixLength) {
        if (!(this.flags[node] & AccountTree.HAS_ACCOUNT)) this.size++;
        this.setAccount(node, account);
        this.invalidate(node);
        return;
      }
      if (commonLength === suffixLength) {
        // The node's suffix begins the key's: go below it.
        level += suffixLength + 1;
        parent = node;
        continue;
      }
      // Split: a new node takes this one's place with the shared part of its suffix, and
      // this node (keeping its children, hash and account) moves below it, headed by the
      // first byte they differ in.
      const split = this.newNode(parent, head, this.suffixStart[node], commonLength);
      this.unlinkChild(node);
      this.linkChild(split);
      this.parent[node] = split;
      this.head[node] = this.heap[this.suffixStart[node] + commonLength];
      this.suffixStart[node] += commonLength + 1;
      this.suffixLength[node] = suffixLength - commonLength - 1;
      this.linkChild(node);
      if (commonLength === restLength) {
        // The key ends inside the node's suffix: the key's account sits at the split.
        this.setAccount(split, account);
      } else {
        const leafStart = level + commonLength + 1;
        const leaf = this.newNode(split, key[level + commonLength], this.storeBytes(key.subarray(leafStart)), key.length - leafStart);
        this.setAccount(leaf, account);
        this.linkChild(leaf);
      }
      this.size++;
      this.invalidate(parent);
      return;
    }
  }

  /** The node holding an address's account, or NONE: the node's lookup/4. */
  find(addressBytes) {
    const key = addressBytes;
    let level = 1;
    let parent = AccountTree.ROOT;
    for (;;) {
      const node = this.child(parent, level <= key.length ? key[level - 1] : AccountTree.NO_HEAD);
      if (node === AccountTree.NONE) return AccountTree.NONE;
      const suffixLength = this.suffixLength[node];
      const restLength = Math.max(0, key.length - level);
      if (this.commonSuffixLength(node, key, level) !== suffixLength) return AccountTree.NONE;
      if (restLength === suffixLength) return node;
      if (restLength < suffixLength) return AccountTree.NONE;
      level += suffixLength + 1;
      parent = node;
    }
  }

  /**
   * Removes an address's account, to undo an insert. Nodes left with neither an account nor
   * children are deleted, up the tree; nodes left with no account and one child are kept,
   * since such a node passes its child's hash up unchanged. Either way the root is what a
   * tree built without the account would have.
   */
  remove(addressBytes) {
    let node = this.find(addressBytes);
    if (node === AccountTree.NONE || !(this.flags[node] & AccountTree.HAS_ACCOUNT)) return;
    this.size--;
    this.clearAccount(node);
    this.invalidate(node);
    while (node !== AccountTree.ROOT && this.firstChild[node] === AccountTree.NONE && !(this.flags[node] & AccountTree.HAS_ACCOUNT)) {
      const parent = this.parent[node];
      this.unlinkChild(node);
      this.heapGarbage += this.suffixLength[node];
      this.flags[node] = 0;
      this.freeNodes.push(node);
      node = parent;
    }
  }

  /**
   * Runs `change(tree)` and then puts back every account it touched through `putAccount`
   * (insert or remove), so a root can be worked out for a block that may never be
   * accepted. Resolves whatever `change` resolves.
   */
  async withUndoneChanges(change) {
    const saved = new Map(); // address as hex -> { addressBytes, account before }
    const originalPut = this.putAccount;
    this.putAccount = (addressBytes, account) => {
      const key = Bytes.toHex(addressBytes);
      if (!saved.has(key)) saved.set(key, { addressBytes: addressBytes.slice(), account: this.get(addressBytes) });
      originalPut.call(this, addressBytes, account);
    };
    try {
      return await change(this);
    } finally {
      this.putAccount = originalPut;
      for (const { addressBytes, account } of saved.values()) {
        if (account === undefined) this.remove(addressBytes);
        else this.insert(addressBytes, account);
      }
    }
  }

  /** The account stored under an address, or undefined (the node's lookup/4). */
  get(addressBytes) {
    const node = this.find(addressBytes);
    return node === AccountTree.NONE ? undefined : this.accountOf(node);
  }

  /**
   * Stores an account in the form update_account (ar_node_utils.erl) gives it: the short
   * form for denomination 1 with mining allowed, the long form otherwise.
   */
  putAccount(addressBytes, { balance, lastTx, denomination, miningPermission = true }) {
    this.insert(addressBytes, denomination === 1 && miningPermission
      ? { balance, lastTx }
      : { balance, lastTx, denomination, miningPermission });
  }

  /** An account's balance in `denomination`; short-form accounts are in denomination 1. */
  static balanceIn(account, denomination) {
    return Denomination.redenominate(account.balance, account.denomination ?? 1, denomination);
  }

  /**
   * Adds `amount` (already in the block's `denomination`) to an address, as
   * ar_rewards:apply_reward and update_recipient_balance do: a new address gets an
   * account with no last transaction. `skipBanned` leaves banned accounts (mining
   * permission false) unpaid, as reward releases do; transfers still reach them.
   */
  credit(addressBytes, amount, denomination, { skipBanned = false } = {}) {
    const existing = this.get(addressBytes);
    const miningPermission = existing?.miningPermission ?? true;
    if (skipBanned && !miningPermission) return;
    this.putAccount(addressBytes, {
      balance: (existing ? AccountTree.balanceIn(existing, denomination) : 0n) + BigInt(amount),
      lastTx: existing?.lastTx ?? new Uint8Array(0), denomination, miningPermission,
    });
  }

  /** A released mining reward (ar_rewards:apply_rewards2), in the block's denomination. */
  applyReward(addressBytes, amount, denomination) {
    this.credit(addressBytes, amount, denomination, { skipBanned: true });
  }

  /**
   * One transaction's account changes (ar_node_utils:apply_tx): the sender pays quantity
   * and fee and its last transaction becomes this one; the target receives the quantity.
   * A sender with no account changes nothing at all. `transaction` holds
   * { idBytes, ownerAddressBytes, targetBytes, quantity, reward, denomination } with
   * BigInt amounts in the transaction's own denomination.
   */
  applyTransaction(transaction, denomination) {
    const sender = this.get(transaction.ownerAddressBytes);
    if (!sender) return;
    const spent = Denomination.redenominate(transaction.quantity + transaction.reward, transaction.denomination, denomination);
    this.putAccount(transaction.ownerAddressBytes, {
      balance: AccountTree.balanceIn(sender, denomination) - spent, lastTx: transaction.idBytes,
      denomination, miningPermission: sender.miningPermission ?? true,
    });
    if (transaction.quantity === 0n) return;
    this.credit(transaction.targetBytes, Denomination.redenominate(transaction.quantity, transaction.denomination, denomination), denomination);
  }

  /**
   * Arweave's deep hash (ar_deep_hash.erl), as steps: the generator yields each input to
   * hash and is sent back its digest (see `runSteps`). The "list…"/"blob…" tag hashes
   * repeat endlessly across a tree, so each is hashed once and kept.
   */
  *deepHashSteps(item) {
    if (Array.isArray(item)) {
      let accumulator = yield* this.tagHashSteps(`list${item.length}`);
      for (const child of item) accumulator = yield Bytes.concat(accumulator, yield* this.deepHashSteps(child));
      return accumulator;
    }
    const tagHash = yield* this.tagHashSteps(`blob${item.length}`);
    return yield Bytes.concat(tagHash, yield item);
  }

  *tagHashSteps(tag) {
    let hash = this.tagHashes.get(tag);
    if (!hash) {
      hash = yield new TextEncoder().encode(tag);
      this.tagHashes.set(tag, hash);
    }
    return hash;
  }

  /** The deep hash of `item`, with this tree's SHA-384 (synchronous or not). */
  async deepHash(item) {
    return this.runSteps(this.deepHashSteps(item));
  }

  /**
   * Drives hashing steps: each yielded input is hashed with `sha384`, synchronously when it
   * returns bytes (no promise per hash: hashing a whole tree makes millions), awaited when
   * it returns a promise. A yielded PAUSE lets other work run.
   */
  async runSteps(steps) {
    let step = steps.next();
    while (!step.done) {
      if (step.value === AccountTree.PAUSE) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        step = steps.next();
        continue;
      }
      let digest = this.sha384(step.value);
      if (digest instanceof Promise) digest = await digest;
      step = steps.next(digest);
    }
    return step.value;
  }

  static PAUSE = Symbol('pause');

  /** binary:encode_unsigned (see Bytes.unsignedBigEndian). */
  static unsignedBytes(value) {
    return Bytes.unsignedBigEndian(value);
  }

  /** ar_serialize:encode_bin(Bin, 8): a one-byte length, then the bytes. */
  static lengthPrefixed(bytes) {
    if (bytes.length > 255) throw new Error(`field of ${bytes.length} bytes does not fit an 8-bit length`);
    return Bytes.concat(new Uint8Array([bytes.length]), bytes);
  }

  /**
   * wallet_list_hash_fun(leaf, ...) for the account on `node`, from its stored bytes: the
   * two account layouts hash differently. Steps, as deepHashSteps.
   */
  *leafHashSteps(node) {
    const addressBytes = this.fullKey(node);
    const { balance, lastTx } = this.accountBytes(node);
    if (!this.denomination[node]) return yield* this.deepHashSteps([addressBytes, balance.slice(), lastTx.slice()]);
    return yield Bytes.concat(
      AccountTree.lengthPrefixed(addressBytes),
      AccountTree.lengthPrefixed(balance),
      AccountTree.lengthPrefixed(lastTx),
      AccountTree.lengthPrefixed(AccountTree.unsignedBytes(this.denomination[node])),
      new Uint8Array([this.flags[node] & AccountTree.MINING_ALLOWED ? 1 : 0]));
  }

  /**
   * The root hash (do_compute_hash): a leaf hashes its account; a node hashes its own
   * account (if any) followed by its children's hashes in order; a node with no account
   * and one child passes that child's hash up unchanged. An empty tree's root is empty.
   * Hashes are cached on nodes, so after a few changes only their paths are rehashed.
   */
  async rootHash() {
    if (this.size === 0) return new Uint8Array(0);
    return (await this.runSteps(this.nodeHashSteps(AccountTree.ROOT))).slice();
  }

  *nodeHashSteps(node) {
    const cached = this.hashOf(node);
    if (cached) return cached;
    const hasAccount = this.flags[node] & AccountTree.HAS_ACCOUNT;
    if (this.firstChild[node] === AccountTree.NONE) {
      const hash = this.setHash(node, yield* this.leafHashSteps(node));
      if (++this.leavesSinceYield >= this.leavesPerPause) {
        this.leavesSinceYield = 0;
        yield AccountTree.PAUSE;
      }
      return hash;
    }
    // Copies: a child's cached hash is a view into the arena's hashes.
    const childHashes = [];
    for (const child of this.childrenOf(node)) childHashes.push((yield* this.nodeHashSteps(child)).slice());
    if (hasAccount) return this.setHash(node, yield* this.deepHashSteps([yield* this.leafHashSteps(node), ...childHashes]));
    return this.setHash(node, childHashes.length === 1 ? childHashes[0] : yield* this.deepHashSteps(childHashes));
  }

  /** An account from GET /wallet_list's JSON ({ address, balance, last_tx, ... }). */
  static accountFromJson(json) {
    const account = { balance: BigInt(json.balance), lastTx: Bytes.fromBase64Url(json.last_tx) };
    if (json.denomination !== undefined) Object.assign(account, { denomination: json.denomination, miningPermission: Boolean(json.mining_permission) });
    return { addressBytes: Bytes.fromBase64Url(json.address), account };
  }
}
