// scripts/localnet-node.mjs — runs the Node miner (apps/node/miner.mjs) against a running
// Arweave localnet (through scripts/localnet-proxy.mjs) with a fresh wallet, and waits for
// the node to take blocks it mined and posted on its own: the server path a host would run
// (state, chunks, packing, VDF, mining, building, signing, posting), as localnet-page.mjs
// checks the page's.
// Run by the localnet workflow's node mode:
//   node scripts/localnet-node.mjs [blocks to wait for, default 2] [minutes allowed, default 30] [proxy URL]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ArweaveWallet } from '../src/wallet/wallet.js';
import { LocalnetClient } from './localnet-client.mjs';

class LocalnetNodeRun {
  static POLL_MS = 2000;
  // Fails this soon after progress stops, so a hang shows where it stopped. Before the
  // miner first tries a block, progress is any output but a step line (which comes every
  // step regardless); after it, only a block the node takes counts.
  static STALL_MS = 180000;
  static FIRST_TRY = /Building the block/;

  constructor({ blocksWanted, minutesAllowed, proxyUrl }) {
    Object.assign(this, { blocksWanted, minutesAllowed, proxyUrl });
    this.client = new LocalnetClient();
    this.lastChange = Date.now();
    this.tried = false;
  }

  /** A fresh wallet's keyfile, as Arweave writes them (a private JWK), in a new folder; resolves [keyfile path, address]. */
  static async freshKeyfile(directory) {
    const wallet = await ArweaveWallet.generate();
    const path = join(directory, 'wallet.json');
    writeFileSync(path, JSON.stringify(await crypto.subtle.exportKey('jwk', wallet.privateKey)), { mode: 0o600 });
    return [path, wallet.address];
  }

  /** Starts the miner, echoing its output and noting progress. */
  startMiner(keyfile, stateDirectory) {
    const miner = spawn(process.execPath, [
      'apps/node/miner.mjs', '--keyfile', keyfile, '--localnet', this.proxyUrl, '--vdf', 'local', '--partition', '0', '--chunks', '1', '--state', stateDirectory,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [miner.stdout, miner.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        console.log(`miner: ${line}`);
        if (LocalnetNodeRun.FIRST_TRY.test(line)) this.tried = true;
        if (!this.tried && !line.startsWith('step ')) this.lastChange = Date.now();
      });
    }
    miner.on('exit', (code) => console.log(`miner exited with ${code}`));
    return miner;
  }

  async run() {
    const directory = mkdtempSync(join(tmpdir(), 'localnet-node-'));
    const [keyfile, address] = await LocalnetNodeRun.freshKeyfile(directory);
    const startHeight = await this.client.height();
    console.log(`localnet at height ${startHeight}; waiting for ${this.blocksWanted} blocks rewarding ${address}`);
    const miner = this.startMiner(keyfile, join(directory, 'state'));
    const deadline = Date.now() + this.minutesAllowed * 60000;
    let checkedHeight = startHeight;
    const taken = [];
    let stalled = false;
    while (Date.now() < deadline && miner.exitCode === null) {
      if (Date.now() - this.lastChange > LocalnetNodeRun.STALL_MS) {
        stalled = true;
        break;
      }
      await new Promise((done) => setTimeout(done, LocalnetNodeRun.POLL_MS));
      const height = await this.client.height();
      for (; checkedHeight < height; checkedHeight++) {
        const block = await this.client.get(`/block/height/${checkedHeight + 1}`);
        const ours = block.reward_addr === address;
        if (ours) taken.push(block);
        this.lastChange = Date.now();
        console.log(`${ours ? 'TAKEN ' : 'other '} block ${checkedHeight + 1} (${block.indep_hash.slice(0, 12)}…) rewarding ${block.reward_addr.slice(0, 12)}…, VDF step ${block.nonce_limiter_info.global_step_number}`);
      }
      if (taken.length >= this.blocksWanted) break;
    }
    miner.kill();
    if (taken.length < this.blocksWanted) {
      const why = miner.exitCode !== null ? 'the miner exited' : stalled ? `nothing changed for ${LocalnetNodeRun.STALL_MS / 1000} s` : `${this.minutesAllowed} minutes passed`;
      console.log(`FAIL  the node took ${taken.length} of ${this.blocksWanted} blocks from the Node miner before ${why}`);
      process.exitCode = 1;
    } else {
      console.log(`PASS  the node took ${taken.length} blocks mined and posted by the Node miner`);
    }
  }
}

await new LocalnetNodeRun({
  blocksWanted: Number(process.argv[2] ?? 2), minutesAllowed: Number(process.argv[3] ?? 30), proxyUrl: process.argv[4] ?? 'http://127.0.0.1:1985',
}).run();
