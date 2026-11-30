// src/network/tip-follower.js — keeps a miner on the chain's newest block: asks for the current
// block every so often, and hands each higher one on. A page and the Node miner both use it.

export class TipFollower {
  /**
   * `currentBlock()` resolves the network's current block (ArweaveGateway.currentBlock);
   * `onNewTip(block)` hears each block higher than the last; `log(message)` hears failed
   * checks. Blocks come about every two minutes and a new one changes the seed H0 uses, so
   * `pollMs` is well under that. After this miner posts a block, `checkNow({ awaitedHash })`
   * looks every `awaitPollMs` until the chain shows it or `awaitMs` passes, so mining moves
   * onto its own block at once.
   */
  constructor({ currentBlock, onNewTip, log = () => {}, height = -1, pollMs = 20_000, awaitPollMs = 2_000, awaitMs = 30_000, now = () => Date.now() }) {
    Object.assign(this, { currentBlock, onNewTip, log, height: Number(height), pollMs, awaitPollMs, awaitMs, now });
    this.running = false;
    this.checking = false;
    this.checkWanted = false;
    this.awaited = null; // { hash, until }
    this.lastHash = null;
    this.timer = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.check();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Checks now instead of at the next poll; with `awaitedHash`, keeps checking often until that block is the tip. */
  checkNow({ awaitedHash = null } = {}) {
    if (!this.running) return;
    if (awaitedHash) this.awaited = { hash: awaitedHash, until: this.now() + this.awaitMs };
    clearTimeout(this.timer);
    this.check();
  }

  /** One check at a time; a call during one asks it to check again straight after. */
  async check() {
    if (!this.running) return;
    if (this.checking) {
      this.checkWanted = true;
      return;
    }
    this.checking = true;
    this.checkWanted = false;
    try {
      const block = await this.currentBlock();
      this.lastHash = block.indep_hash;
      if (Number(block.height) > this.height) {
        this.height = Number(block.height);
        await this.onNewTip(block);
      }
    } catch (error) {
      this.log(`could not check for a new block: ${error.message.split('\n')[0]}`);
    }
    this.checking = false;
    const awaiting = this.awaited && this.awaited.hash !== this.lastHash && this.now() < this.awaited.until;
    if (!awaiting) this.awaited = null;
    const delay = this.checkWanted ? 0 : awaiting ? this.awaitPollMs : this.pollMs;
    if (this.running) this.timer = setTimeout(() => this.check(), delay);
  }
}
