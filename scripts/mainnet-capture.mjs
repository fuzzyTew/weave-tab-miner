// scripts/mainnet-capture.mjs — saves a stretch of live mainnet for offline checks: one block's
// whole state (every account, its reward and block-time histories, the 50 blocks before
// it), then the next blocks with their transactions and the chunks their solutions prove,
// then the transactions pending at the end; and, for those blocks' proof chunks, what nodes say
// they hold (GET /footprints) and a chunk as a node sends it in its own packing (x-packing: any),
// for checking footprint geometry and unpacking against chunks the blocks carry unpacked.
// test/mainnet-follow.test.mjs replays it offline in seconds; the daily workflow captures it
// and commits it to the mainnet-fixtures branch. Every request has a time limit, and the
// whole capture a deadline, so a slow network fails it with the cause instead of hanging.
// Run: node scripts/mainnet-capture.mjs [output directory]   (default: ./mainnet_fixtures)
import { mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { Bytes } from '../src/core/bytes.js';
import { ChainState } from '../src/blocks/assembler.js';
import { NodeClient } from '../src/network/node-client.js';
import { Replica29Layout } from '../src/mining/packing.js';
import { ArweaveGateway } from '../src/network/gateway.js';
import { PendingTransactionPool } from '../src/network/pending-transactions.js';

class MainnetCapture {
  static GATEWAYS = ArweaveGateway.DEFAULT_GATEWAY_URLS;
  /** Rounds through the sources before a request fails: a gateway sometimes drops one connection. */
  static ROUNDS = 2;
  static BLOCKS_AFTER = 8;
  static DEADLINE_MS = 15 * 60_000;
  static REQUEST_TIMEOUT_MS = 30_000;

  constructor(outputDirectory) {
    this.outputDirectory = outputDirectory;
    this.startedAt = Date.now();
  }

  /** JSON or bytes for `path` from the first of `sources` that answers; throws with every one's reason. */
  async get(path, readAs = 'json', sources = MainnetCapture.GATEWAYS) {
    if (Date.now() - this.startedAt > MainnetCapture.DEADLINE_MS) throw new Error(`capture deadline of ${MainnetCapture.DEADLINE_MS / 60000} minutes passed`);
    const reasons = [];
    for (let round = 0; round < MainnetCapture.ROUNDS; round++) for (const source of sources) {
      try {
        const response = await fetch(source + path, { signal: AbortSignal.timeout(MainnetCapture.REQUEST_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return readAs === 'bytes' ? new Uint8Array(await response.arrayBuffer()) : await response.json();
      } catch (error) {
        reasons.push(`${source}: ${error.cause?.message ?? error.message}`);
      }
    }
    throw new Error(`${path}: ${reasons.join('; ')}`);
  }

  /** A node from the gateways' peer list serving the start block's accounts and histories. */
  async stateFromSomeNode(start) {
    const allPeers = (await this.get('/peers')).map((peer) => `http://${peer}`);
    for (const url of allPeers.slice(0, 20)) {
      const node = new NodeClient(url, { timeoutMs: MainnetCapture.REQUEST_TIMEOUT_MS });
      try {
        const wallets = await node.walletList(start.wallet_list);
        const rewardHistory = await node.rewardHistory(start.indep_hash);
        const blockTimeHistory = await node.blockTimeHistory(start.indep_hash);
        console.log(`${wallets.length} accounts and both histories from ${url}`);
        return { node: url, wallets, rewardHistory, blockTimeHistory, peers: allPeers };
      } catch (error) {
        console.log(`${url}: ${error.cause?.message ?? error.message}`.slice(0, 200));
      }
    }
    throw new Error('no peer served the accounts and histories');
  }

  /**
   * GET /chunk for the chunk holding `recallByte`; failing that, the unpacked chunk the
   * block's own proof carries, if it does; failing that, null, so the replay skips this
   * block's rebuild but still follows it (chunks are sometimes served by no node at all).
   */
  async chunkFor(recallByte, poa, sources) {
    try {
      return await this.get(`/chunk/${BigInt(recallByte) + 1n}`, 'json', sources);
    } catch (error) {
      if (poa?.unpacked_chunk) {
        console.log(`${error.message.slice(0, 300)} — using the block's own proof`);
        return { chunk: poa.unpacked_chunk, data_path: poa.data_path, tx_path: poa.tx_path };
      }
      console.log(`${error.message.slice(0, 300)} — leaving it out`);
      return null;
    }
  }

  static PENDING_HEADERS = 100;
  static VDF_DIFFICULTY_RETARGET = 720;

  /**
   * The newest block at a VDF difficulty retarget height (a multiple of 720) at or before
   * `start`, with its parent, so VdfInfo.nextVdfDifficulty can be checked offline. Nodes
   * serve block-time history only for recent blocks, but a block's history lists the
   * newest block first, so the parent's is the start block's (saved in start.json) less
   * its newest `historyOffset` entries.
   */
  async vdfRetarget(start, sources) {
    const height = Math.floor(Number(start.height) / MainnetCapture.VDF_DIFFICULTY_RETARGET) * MainnetCapture.VDF_DIFFICULTY_RETARGET;
    const child = await this.get(`/block/height/${height}`, 'json', sources);
    const parent = await this.get(`/block/height/${height - 1}`, 'json', sources);
    console.log(`VDF retarget block ${height}, ${Number(start.height) - (height - 1)} blocks before the start`);
    return { parent, historyOffset: Number(start.height) - (height - 1), child: { height: child.height, nonce_limiter_info: child.nonce_limiter_info } };
  }
  static PENDING_ATTEMPTS = 3;
  static HOLDING_PEERS = 60;
  static HOLDINGS_BUDGET_MS = 4 * 60_000;
  static HOLDING_TIMEOUT_MS = 10_000;

  /** A node's answer as { status, json } within HOLDING_TIMEOUT_MS, or { error }: these are probes, never fatal. */
  static async probe(url, headers = {}) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(MainnetCapture.HOLDING_TIMEOUT_MS) });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON: an error page or older node */ }
      return { status: response.status, json };
    } catch (error) {
      return { error: error.cause?.code ?? error.message };
    }
  }

  /**
   * For each captured block's two proof chunks: every probed node's GET /footprints answer for
   * the chunk's footprint, and the chunk from the first node listing it, asked with x-packing:
   * any (a replica 2.9 node sends its own packing). Within HOLDINGS_BUDGET_MS; whatever is
   * gathered by then is kept.
   */
  async nodeHoldings(blocks, peers) {
    const nodes = peers.slice(0, MainnetCapture.HOLDING_PEERS);
    const found = [];
    for (const { block } of blocks) {
      for (const [proof, byteField] of [['poa', 'recall_byte'], ['poa2', 'recall_byte2']]) {
        if (Date.now() - this.startedAt > MainnetCapture.DEADLINE_MS - 60_000 || !block[byteField] || !block[proof]?.unpacked_chunk) continue;
        if (Date.now() - this.holdingsStarted > MainnetCapture.HOLDINGS_BUDGET_MS) return found;
        const endOffset = BigInt(block[byteField]) + 1n;
        const location = Replica29Layout.footprintLocation(endOffset);
        const answers = await Promise.all(nodes.map(async (node) => [node, await MainnetCapture.probe(`${node}/footprints/${location.partition}/${location.footprint}`)]));
        const holders = answers.filter(([, answer]) => answer.status === 200 && Replica29Layout.footprintPositions(answer.json?.intervals ?? [], location.partition, location.footprint).has(location.position)).map(([node]) => node);
        let packed = null;
        for (const node of holders) {
          const answer = await MainnetCapture.probe(`${node}/chunk/${endOffset}`, { 'x-packing': 'any' });
          if (answer.status === 200 && answer.json?.chunk) {
            packed = { node, reply: answer.json };
            break;
          }
        }
        found.push({ height: block.height, proof, endOffset: String(endOffset), location, footprints: Object.fromEntries(answers.map(([node, answer]) => [node, answer.status === 200 ? answer.json : answer])), holders, packed });
        console.log(`block ${block.height} ${proof}: ${holders.length} of ${nodes.length} nodes list it${packed ? `; ${packed.reply.packing} from ${packed.node}` : ''}`);
      }
    }
    return found;
  }

  /** One block with its transactions and the chunks a rebuild from its solution fetches again. */
  async capturedBlock(height, sources) {
    const block = await this.get(`/block/height/${height}`, 'json', sources);
    const transactions = [];
    for (const id of block.txs) transactions.push(await this.get(`/tx/${id}`, 'json', sources));
    const chunks = {};
    if (block.replica_format === 1) {
      for (const [byte, poa] of [[block.recall_byte, block.poa], [block.recall_byte2, block.poa2]]) {
        if (byte === undefined || byte === null) continue;
        chunks[String(BigInt(byte) + 1n)] = await this.chunkFor(byte, poa, sources);
      }
    }
    console.log(`block ${height}: ${transactions.length} transactions, ${Object.values(chunks).filter(Boolean).length} of ${Object.keys(chunks).length} chunks`);
    return { block, transactions, chunks };
  }

  /**
   * Transactions pending at capture time, as PendingTransactionPool fetches them: the replay
   * picks from them on the state after the last captured block.
   */
  async pendingTransactions(sources) {
    const pool = new PendingTransactionPool({ source: { get: (path) => this.get(path, 'json', sources) }, maxHeld: MainnetCapture.PENDING_HEADERS, log: console.log });
    const { pending, held, failed } = await pool.refresh();
    console.log(`${held} of ${pending} pending transactions${failed ? `, ${failed} not fetched` : ''}`);
    return pool.candidates();
  }

  async run() {
    mkdirSync(this.outputDirectory, { recursive: true });
    // Up to the tip itself: a block later orphaned by a short fork is still valid on its
    // parent, so the replay works the same, and pending transactions then match the state.
    let tip = (await this.get('/info')).height;
    const startHeight = tip - MainnetCapture.BLOCKS_AFTER;
    const start = await this.get(`/block/height/${startHeight}`);
    const { node, wallets, rewardHistory, blockTimeHistory, peers } = await this.stateFromSomeNode(start);
    const sources = [...MainnetCapture.GATEWAYS, node, ...peers.slice(0, 5)];
    const recentBlocks = await ChainState.recentBlocksFrom(start, (height) => this.get(`/block/height/${height}`));
    writeFileSync(`${this.outputDirectory}/wallet_list.json.gz`, gzipSync(JSON.stringify({ wallets })));
    writeFileSync(`${this.outputDirectory}/start.json`, JSON.stringify({
      block: start, rewardHistory: Bytes.toBase64Url(rewardHistory), blockTimeHistory: Bytes.toBase64Url(blockTimeHistory), recentBlocks,
    }));

    // Blocks up to the tip, then the pending list; if a block came meanwhile, take it too and
    // read the list again, so the list belongs to the last captured block.
    const blocks = [];
    let pending = [];
    for (let attempt = 0; attempt < MainnetCapture.PENDING_ATTEMPTS; attempt++) {
      for (let height = startHeight + 1 + blocks.length; height <= tip; height++) blocks.push(await this.capturedBlock(height, sources));
      pending = await this.pendingTransactions(sources);
      const newTip = (await this.get('/info', 'json', sources)).height;
      if (newTip === tip) break;
      console.log(`the tip moved to ${newTip} while reading pending transactions`);
      tip = newTip;
    }
    writeFileSync(`${this.outputDirectory}/pending.json.gz`, gzipSync(JSON.stringify(pending)));
    writeFileSync(`${this.outputDirectory}/vdf_retarget.json`, JSON.stringify(await this.vdfRetarget(start, sources)));
    writeFileSync(`${this.outputDirectory}/blocks.json.gz`, gzipSync(JSON.stringify(blocks)));
    // The block index entries for the same heights, as GET /block_index2 answers (WeaveBlockIndex reads them).
    const blockIndex = await this.get(`/block_index2/${startHeight}/${tip}`, 'bytes', [node, ...peers.slice(0, 5), ...MainnetCapture.GATEWAYS])
      .catch((error) => { console.log(`block index not captured: ${error.message}`); return null; });
    if (blockIndex) writeFileSync(`${this.outputDirectory}/block_index_${startHeight}_${tip}.bin`, blockIndex);
    this.holdingsStarted = Date.now();
    const holdings = await this.nodeHoldings(blocks, peers).catch((error) => { console.log(`node holdings not captured: ${error.message}`); return []; });
    writeFileSync(`${this.outputDirectory}/node_holdings.json.gz`, gzipSync(JSON.stringify(holdings)));
    console.log(`captured blocks ${startHeight}–${tip} in ${Math.round((Date.now() - this.startedAt) / 1000)} s`);
  }
}

await new MainnetCapture(process.argv[2] ?? 'mainnet_fixtures').run();
