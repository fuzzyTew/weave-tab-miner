// test/chain-state-store.test.mjs — ChainStateStore saving and loading a ChainState through
// structured cloning, which is what IndexedDB does to a stored value (Node has no IndexedDB,
// so a Map stands in for the object store). Run: node test/chain-state-store.test.mjs
import { createHash, randomBytes } from 'node:crypto';
import { AccountTree } from '../src/blocks/account-tree.js';
import { ChainState } from '../src/blocks/assembler.js';
import { BlockTimeHistory } from '../src/blocks/history.js';
import { RewardHistory } from '../src/blocks/rewards.js';
import { ChainStateStore } from '../src/storage/chain-state-store.js';
import { NetworkTarget } from '../src/network/network-target.js';
import { TestCase } from './test-case.mjs';

/** An object store in a Map, cloning values as IndexedDB would. */
class MapObjectStore {
  values = new Map();

  async get(key) {
    return this.values.has(key) ? structuredClone(this.values.get(key)) : undefined;
  }

  async put(key, value) {
    this.values.set(key, structuredClone(value));
    return true;
  }
}

class ChainStateStoreTest extends TestCase {

  async run() {
    const store = new ChainStateStore({ network: NetworkTarget.MAINNET, objects: new MapObjectStore() });
    this.report('nothing saved loads as null', await store.load() === null);

    const sha384 = (bytes) => new Uint8Array(createHash('sha384').update(bytes).digest());
    const accountTree = new AccountTree({ sha384 });
    for (let index = 0; index < 500; index++) accountTree.insert(new Uint8Array(randomBytes(32)), { balance: BigInt(index) * 10n ** 15n, lastTx: new Uint8Array(randomBytes(32)) });
    const root = Buffer.from(await accountTree.rootHash()).toString('hex');
    const state = new ChainState({
      block: { height: '42', indep_hash: 'abc' },
      rewardHistory: new RewardHistory([{ addressBytes: new Uint8Array(32).fill(7), hashRate: 10n ** 20n, reward: 5n, denomination: 1 }]),
      blockTimeHistory: new BlockTimeHistory([{ blockInterval: 120n, vdfInterval: 125n, chunkCount: 2n }]),
      recentBlocks: [{ indepHash: 'abc', txIds: ['t1'] }],
      accountTree,
    });
    this.report('a state saves', await store.save(state));

    const loaded = await store.load();
    const loadedRoot = Buffer.from(await loaded.accountTree.rootHash()).toString('hex');
    this.report('it loads with the same block, histories, recent blocks and account root',
      loaded.block.height === '42' && loaded.rewardHistory.entries[0].hashRate === 10n ** 20n
      && loaded.rewardHistory.entries[0].addressBytes[0] === 7 && loaded.blockTimeHistory.entries[0].vdfInterval === 125n
      && loaded.recentBlocks[0].txIds[0] === 't1' && loadedRoot === root && loaded.accountTree.size === 500);

    const localnet = new ChainStateStore({ network: NetworkTarget.localnet('http://127.0.0.1:1985'), objects: store.objects });
    this.report('a localnet keeps its own state, under its own rules', await localnet.load() === null && await localnet.save(state) && (await localnet.load()).rules.name === 'localnet');
    store.objects.values.set(ChainStateStore.SAVED_KEY, { ...store.objects.values.get(ChainStateStore.SAVED_KEY), format: ChainStateStore.FORMAT + 1 });
    this.report('a state saved in another format loads as null', await store.load() === null);
    this.finish();
  }
}

await new ChainStateStoreTest().run();
