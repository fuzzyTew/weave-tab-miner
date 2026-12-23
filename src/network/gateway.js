// src/network/gateway.js — HTTP access to Arweave through public gateways, shared by the miner,
// the wallet lookups and transaction submission. Works in browsers and in Node 18+.
import { SourceRecord } from './source-record.js';
import { ChunkAnswer } from '../blocks/chunk-answer.js';
import { SourceHoldings } from './source-holdings.js';
import { PackingAffinity } from './packing-affinity.js';
import { WeaveBlockIndex } from './weave-block-index.js';
import { ChunkLatency } from './chunk-latency.js';
import { Replica29Layout } from '../mining/packing.js';

export class ArweaveGateway {
  /**
   * Talks to gateways over HTTPS, trying each in turn. Every failure is kept with its
   * cause, so a network that blocks gateways shows up plainly instead of as a hang.
   * `chunkMissingAfter`: a chunk that many sources say they lack (4xx) is taken as a hole
   * in the weave and the rest are not asked.
   */
  // ar-io.net and permagate.io were in this list until the live check found neither answering.
  static DEFAULT_GATEWAY_URLS = ['https://arweave.net', 'https://turbo-gateway.com'];

  constructor({ gatewayUrls = ArweaveGateway.DEFAULT_GATEWAY_URLS, timeoutMs = 20000, chunkMaxSources = ArweaveGateway.CHUNK_MAX_SOURCES, chunkTimeoutMs = ArweaveGateway.CHUNK_TIMEOUT_MS, chunkMissingAfter = ArweaveGateway.CHUNK_MISSING_AFTER, fetchImpl = (...args) => fetch(...args), learnHoldings = true, log = () => {} } = {}) {
    this.chunkMaxSources = chunkMaxSources;
    this.chunkMissingAfter = chunkMissingAfter;
    // The HTTP call, replaceable so a test can stand in a whole network (test/fill-simulation.test.mjs).
    this.fetchImpl = fetchImpl;
    // What each node says it holds (GET /footprints): chunks are asked of nodes that have them.
    this.sourceHoldings = learnHoldings ? new SourceHoldings({ fetchJson: (url, { timeoutMs }) => this.fetchJson(url, timeoutMs) }) : null;
    // Which nodes to ask so each footprint's chunks come in few node packings (unpacking costs entropies per address).
    this.packingAffinity = new PackingAffinity();
    // Chunk requests race a second source once one is slower than usual (ChunkLatency).
    this.chunkLatency = new ChunkLatency();
    this.recentHolderCounts = []; // known nodes holding each of the last chunks asked for, newest last
    this.chunkTimeoutMs = chunkTimeoutMs;
    // Sources are tried in three tiers: chosen first (a person's seeds, or tested sources
    // fastest first), then directly reachable nodes, then gateways.
    this.firstUrls = [];
    this.peerUrls = [];
    // Which sources have served chunks: chunk requests ask the best of them first.
    this.chunkSources = new SourceRecord();
    this.fallbackUrls = gatewayUrls;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.lastAnsweredBy = null;
    this.reorder();
  }

  reorder() {
    this.gatewayUrls = [...new Set([...this.firstUrls, ...this.peerUrls, ...this.fallbackUrls])];
  }

  /** Try these node URLs (see src/network/peers.js) before the gateways; [] goes back to gateways only. */
  preferPeers(peerUrls) {
    this.peerUrls = peerUrls;
    this.reorder();
  }

  /** Try these sources before all others, in this order. */
  preferFirst(urls) {
    this.firstUrls = [...new Set(urls)];
    this.reorder();
  }

  /** Add more gateways (see GatewayDirectory) after the ones already known. */
  addGateways(gatewayUrls) {
    this.fallbackUrls = [...new Set([...this.fallbackUrls, ...gatewayUrls])];
    this.reorder();
  }

  /**
   * Tries each source in order until one answers. `maxSources` caps how many are asked, for
   * requests a source may simply not have (a chunk it never stored answers 404), so one
   * missing item cannot wait on every source's timeout in turn.
   */
  /**
   * Asks sources in order until one answers. With `sourceRecord` (a SourceRecord), sources
   * are asked best first by that record, and each outcome is added to it. After
   * `missingAfter` sources say they lack it (4xx), the rest are not asked; with a record,
   * only sources that have served before count, since one that never has (a gateway with
   * no data behind it) says it lacks everything, and a node's (a peer's) never counts, since
   * a node stores only part of the weave. With `lacksTrusted` (nodes' records say none holds
   * it), every gateway's 4xx counts. Sources in `skip` are not asked; those in `holders`
   * (said to hold it) are asked first. `headers` may be a function of the source's URL.
   */
  /**
   * Asks sources for `path` in order (holders first, then by rank, then the deferred) until
   * one answers. With `raceAfterMs`, a source that has not answered by then is raced by the
   * next, up to `mostRacing` at once; the first answer wins and the rest are cancelled
   * (hedged requests: one slow source no longer holds a chunk up for its whole timeout). A
   * source cancelled that way is not marked either way. `onAnswered(sourceUrl, ms)` hears
   * how long the answering source took.
   */
  async request(path, { method = 'GET', body = undefined, headers = {}, readAs = 'json', firstGatewayOnly = false, maxSources = Infinity, timeoutMs = this.timeoutMs, sourceRecord = null, missingAfter = Infinity, skip = new Set(), holders = [], deferred = [], lacksTrusted = false, raceAfterMs = null, mostRacing = 2, onAnswered = () => {} } = {}) {
    const failures = [];
    // `path` and `readAs` may differ by source (a function of its URL; readAs then also takes the response):
    // ArweaveGateway.chunk asks nodes for /chunk2 (binary) and gateways for /chunk (JSON).
    const pathFor = typeof path === 'function' ? path : () => path;
    const ranked = (sourceRecord ? sourceRecord.ranked(this.gatewayUrls) : this.gatewayUrls).filter((url) => !skip.has(url));
    // A source that said it holds the thing goes first, unless its record says it keeps failing:
    // a node can list chunks it will not serve (replica 2.9 data it does not unpack, seen live).
    holders = [...holders]; // any list or set
    deferred = [...deferred];
    const trustedHolder = (url) => holders.includes(url) && (!sourceRecord || sourceRecord.score(url) >= SourceRecord.UNTRIED_SCORE);
    const rankedSet = new Set(ranked);
    const later = new Set(deferred);
    // Holders first, then the rest by rank, then the deferred. Among the holders, the less loaded first
    // (SourceRecord.loadedScore; equals keep the order given): one node served 99.7% of a Dec 8 fill
    // while others held the same chunks, and its answers slowed as more was asked of it.
    const loaded = (url) => sourceRecord?.loadedScore(url) ?? 0;
    const first = holders.filter((url) => rankedSet.has(url) && trustedHolder(url))
      .map((url, index) => ({ url, index, load: loaded(url) }))
      .sort((left, right) => right.load - left.load || left.index - right.index)
      .map(({ url }) => url);
    const ordered = [...first, ...ranked.filter((url) => !first.includes(url) && !later.has(url)), ...deferred.filter((url) => rankedSet.has(url))];
    const gatewayUrls = ordered.slice(0, firstGatewayOnly ? 1 : maxSources);
    const lackedBy = []; // sources that answered 4xx for this request
    let trustedLacks = 0; // of those, ones whose 4xx counts towards missingAfter
    const peers = new Set(this.peerUrls);

    // One source's try: its answer, or a thrown error with `status` for an HTTP refusal.
    const ask = async (gatewayUrl, signal) => {
      const response = await this.fetchImpl(gatewayUrl + pathFor(gatewayUrl), { method, body, headers: typeof headers === 'function' ? headers(gatewayUrl) : headers, signal });
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} ${response.statusText}: ${ArweaveGateway.briefBody(await response.text())}`), { status: response.status });
      if (typeof readAs === 'function') return readAs(response, gatewayUrl);
      return readAs === 'bytes' ? new Uint8Array(await response.arrayBuffer())
        : readAs === 'json' ? JSON.parse(await response.text()) : await response.text();
    };
    const answered = (gatewayUrl, answer) => {
      this.lastAnsweredBy = gatewayUrl;
      sourceRecord?.record(gatewayUrl, true);
      // Another source has it, so those that said they lack it (4xx) lacked what exists: that counts against them.
      for (const lacking of lackedBy) sourceRecord?.counted(lacking, false);
      // Which source answered, for callers running many requests at once (lastAnsweredBy is only the latest).
      if (answer && typeof answer === 'object' && !(answer instanceof Uint8Array)) Object.defineProperty(answer, 'servedBy', { value: gatewayUrl });
      return answer;
    };
    const failed = (gatewayUrl, error) => {
      // A source saying it lacks the thing (4xx) is judged once the others are asked: if none has it (a hole in the weave), no one is marked.
      const lacked = error.status >= 400 && error.status < 500;
      if (lacked) lackedBy.push(gatewayUrl);
      // A node stores only part of the weave, so its 404 says it lacks the chunk, never that the
      // weave does; a gateway fetches from many nodes, so its 404 counts once it has served (or
      // the nodes' records say none holds the chunk: lacksTrusted).
      const trusted = !peers.has(gatewayUrl) && (lacksTrusted || !sourceRecord || sourceRecord.hasServed(gatewayUrl));
      if (lacked && trusted) trustedLacks++;
      sourceRecord?.record(gatewayUrl, lacked ? null : false);
      // fetch's own message ("fetch failed") hides why; the cause says (refused, reset, DNS, certificate).
      const reason = `${method} ${gatewayUrl + pathFor(gatewayUrl)}: ${error.name}: ${error.message}${error.cause ? ` (${error.cause.code ?? ''}${error.cause.code ? ' ' : ''}${error.cause.message ?? error.cause})` : ''}`;
      failures.push(reason);
      this.log(`request failed — ${reason}`);
    };

    const answer = await new Promise((resolve) => {
      let next = 0;
      let settled = false;
      const running = new Set();
      const finish = (value) => {
        settled = true;
        for (const attempt of running) {
          clearTimeout(attempt.raceTimer);
          attempt.cancel.abort();
          sourceRecord?.record(attempt.gatewayUrl, null); // raced out: neither served nor failed
        }
        running.clear();
        resolve(value);
      };
      const launch = () => {
        if (settled) return;
        if (next >= gatewayUrls.length || trustedLacks >= missingAfter) {
          if (running.size === 0) finish(undefined);
          return;
        }
        const gatewayUrl = gatewayUrls[next++];
        const attempt = { gatewayUrl, cancel: new AbortController(), raceTimer: null, startedAt: performance.now() };
        running.add(attempt);
        sourceRecord?.started(gatewayUrl);
        if (raceAfterMs !== null && raceAfterMs < timeoutMs) {
          attempt.raceTimer = setTimeout(() => { if (running.size < mostRacing) launch(); }, raceAfterMs);
        }
        ask(gatewayUrl, AbortSignal.any([attempt.cancel.signal, AbortSignal.timeout(timeoutMs)])).then(
          (value) => {
            if (settled) return;
            running.delete(attempt);
            clearTimeout(attempt.raceTimer);
            onAnswered(gatewayUrl, performance.now() - attempt.startedAt);
            finish(answered(gatewayUrl, value));
          },
          (error) => {
            if (settled) return;
            running.delete(attempt);
            clearTimeout(attempt.raceTimer);
            failed(gatewayUrl, error);
            // A failure frees a place: the next source starts now (racing, alongside any still running).
            launch();
          },
        );
      };
      launch();
    });
    if (answer !== undefined) return answer;
    // `missing`: sources whose word counts said they lack it (all asked, or missingAfter of them), so
    // it is a hole in the weave; not when only nodes that store other parts said so, or any timed out.
    const missing = trustedLacks > 0 && (trustedLacks >= missingAfter || trustedLacks === failures.length);
    throw Object.assign(new Error(`no gateway succeeded for ${method} ${pathFor('')}:\n${failures.join('\n')}`), { missing });
  }

  /**
   * An error reply's body as one short line: an ar.io gateway's error page is HTML spread
   * over a dozen lines, of which the text ("verified chunk retrieval failed: Upstream
   * request timed out …") is what says why. Tags are dropped and whitespace joined.
   */
  static briefBody(body, maxLength = 200) {
    return body.replace(/<(head|style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
  }

  // ---- chain and data ----

  async currentBlock() {
    return this.request('/block/current');
  }

  /**
   * The block index as far as the current tip, read from sources' GET /block_index2 as
   * needed (WeaveBlockIndex): which block holds a weave byte, and its tx_root, for placing
   * a chunk's proofs. One per gateway, made on first use; blocks after that tip are not
   * found, so a fill of fresh data checks those chunks' proofs against themselves only.
   */
  weaveBlockIndex() {
    this.blockIndex ??= this.request('/info').then(({ height }) => new WeaveBlockIndex({
      tipHeight: Number(height),
      indexRange: async (from, to) => WeaveBlockIndex.entriesFromBinary(await this.request(`/block_index2/${from}/${to}`, { readAs: 'bytes' })),
    }));
    // A failed first read is not kept, so the next use tries again.
    this.blockIndex.catch(() => { this.blockIndex = null; });
    return this.blockIndex;
  }

  // A chunk is often missing from a source (never synced, or withheld from that gateway),
  // so only a few are asked, each briefly, before the caller moves on to another chunk.
  static CHUNK_MAX_SOURCES = 4;
  static CHUNK_TIMEOUT_MS = 10000;
  // Two sources lacking a chunk is taken as a hole: asking two more (each a possible 10 s
  // timeout) found it almost never in the fills so far, and holes were most of their time.
  // A source that lacks what exists is still marked down when a later request finds it elsewhere.
  static CHUNK_MISSING_AFTER = 2;
  // How many nodes must have said they lack a chunk (and none that they hold it) before a gateway's 404 alone is taken as a hole.
  static NODES_TO_BELIEVE_ABSENT = 2;

  /**
   * GET /chunk/{endOffset}: the chunk holding byte endOffset - 1, with its proofs and
   * absolute end. Sources are asked best first by their chunk record (chunkSources), so
   * whichever serve, nodes or gateways, are asked first, and ones that do not drop back.
   */
  async chunkJson(endOffset) {
    return this.chunkRequest(endOffset, { path: `/chunk/${endOffset.toString()}`, readAs: 'json' });
  }

  /**
   * The chunk holding byte endOffset - 1 as a ChunkAnswer, asked as chunkJson asks, but of
   * nodes as GET /chunk2 (binary: a quarter fewer bytes than base64 in JSON) and of gateways
   * as GET /chunk (JSON; they do not serve /chunk2). Each source's answer is read in its own
   * encoding; one that does not parse counts as that source failing.
   */
  async chunk(endOffset) {
    const peers = new Set(this.peerUrls);
    return this.chunkRequest(endOffset, {
      path: (sourceUrl) => `/${peers.has(sourceUrl) ? 'chunk2' : 'chunk'}/${endOffset.toString()}`,
      readAs: async (response, sourceUrl) => (peers.has(sourceUrl) ? ChunkAnswer.fromBinary(new Uint8Array(await response.arrayBuffer())) : ChunkAnswer.fromJson(JSON.parse(await response.text()))),
    });
  }

  /** chunkJson's and chunk's shared asking: which sources, in what order, with what headers; `path` and `readAs` as request takes them. */
  async chunkRequest(endOffset, { path, readAs }) {
    // Nodes are asked once per footprint (1024 chunks) what they hold; those that said they lack this one are passed over.
    const skip = new Set();
    const holders = new Set();
    // Time each chunk spends learning holdings and then being asked, summed, for reports (chunkPhaseMs).
    this.chunkPhaseMs ??= { learning: 0, asking: 0 };
    const learningFrom = performance.now();
    if (this.sourceHoldings && this.peerUrls.length) {
      await this.sourceHoldings.learn(this.peerUrls, endOffset);
      for (const nodeUrl of this.peerUrls) {
        if (await this.sourceHoldings.lacks(nodeUrl, endOffset)) skip.add(nodeUrl);
        else if (await this.sourceHoldings.holds(nodeUrl, endOffset)) holders.add(nodeUrl);
      }
    }
    // When several nodes said what they hold and none holds this chunk, a gateway saying it lacks it too is believed:
    // otherwise gateways, asked only for such chunks, would never serve and never be trusted to call a hole.
    const noNodeHoldsIt = skip.size >= ArweaveGateway.NODES_TO_BELIEVE_ABSENT && holders.size === 0;
    if (this.sourceHoldings && this.peerUrls.length) {
      this.recentHolderCounts.push(holders.size);
      if (this.recentHolderCounts.length > ArweaveGateway.HOLDER_COUNTS_KEPT) this.recentHolderCounts.shift();
    }
    // Nodes are asked for the chunk in any packing: one storing it in replica 2.9 form answers 404 to the default
    // (unpacked) unless it unpacks on request, which few do (pack_served_chunks); ChunkPacker.unpacked undoes their packing.
    const peers = new Set(this.peerUrls);
    const headers = (sourceUrl) => (peers.has(sourceUrl) ? { 'x-packing': 'any' } : {});
    // Holders in an order that keeps each footprint's chunks to few node packings (PackingAffinity).
    const footprintKey = SourceHoldings.footprintKey(Replica29Layout.footprintLocation(endOffset));
    const { first, deferred: crowded } = this.packingAffinity.order([...holders], footprintKey);
    // Deferred holders whose packing is unknown are asked once for this chunk on the side, to learn it (PackingAffinity.toProbe):
    // one sharing a warm address then serves with it, at no extra unpacking. A quarter MiB a node, once.
    for (const nodeUrl of this.packingAffinity.toProbe(crowded)) this.probePacking(nodeUrl, path, readAs);
    // Nodes whose holdings are unknown (no /footprints answer: older, or it failed) come after the gateways too:
    // asked first, four of them could use every try on 404s for a chunk the gateways have (Dec 7).
    const unknownNodes = this.sourceHoldings ? this.peerUrls.filter((url) => !skip.has(url) && !holders.has(url)) : [];
    // Gateways that rarely serve these chunks go last, after every node that might: asked second (and raced),
    // they took 795 asks and 2,882 s of waiting to serve 5 chunks of 4,000 (Dec 19: 400s, 404s, 503s, timeouts).
    const poorGateways = this.gatewayUrls.filter((url) => !peers.has(url) && this.isPoorChunkSource(url));
    const deferred = [...crowded, ...unknownNodes, ...poorGateways];
    const askingFrom = performance.now();
    this.chunkPhaseMs.learning += askingFrom - learningFrom;
    const reply = await this.request(path, { readAs, headers, maxSources: this.chunkMaxSources, timeoutMs: this.chunkTimeoutMs, missingAfter: this.chunkMissingAfter, sourceRecord: this.chunkSources, skip, holders: first, deferred, lacksTrusted: noNodeHoldsIt, raceAfterMs: this.chunkLatency.raceAfterMs(), onAnswered: (sourceUrl, milliseconds) => this.chunkLatency.add(milliseconds) });
    this.chunkPhaseMs.asking += performance.now() - askingFrom; // failed asks throw past this, so `asking` counts served chunks only
    if (reply.servedBy && peers.has(reply.servedBy)) this.packingAffinity.served(reply.servedBy, footprintKey, reply.packing);
    return reply;
  }

  /** Asks `nodeUrl` alone for `path` and notes the packing it answers in; failures only leave it unknown. */
  probePacking(nodeUrl, path, readAs) {
    const skip = new Set(this.gatewayUrls.filter((url) => url !== nodeUrl));
    this.packingProbes = (this.packingProbes ?? 0) + 1;
    this.request(path, { readAs, headers: { 'x-packing': 'any' }, maxSources: 1, timeoutMs: this.chunkTimeoutMs, skip, holders: [nodeUrl] })
      .then((reply) => { if (reply.servedBy === nodeUrl) this.packingAffinity.learned(nodeUrl, reply.packing); })
      .catch(() => {});
  }

  /**
   * Whether `sourceUrl` has served fewer than `poorShare` of at least `poorAfter` chunk asks
   * (SourceRecord's score: served + 1 over asked + 2): such a source is asked only after
   * every other that might serve. It is still asked then, so one that recovers can show it.
   */
  isPoorChunkSource(sourceUrl, { poorShare = 0.2, poorAfter = 20 } = {}) {
    const { served = 0, failed = 0 } = this.chunkSources.countsBySource.get(sourceUrl) ?? {}; // read only: countsFor would add an entry
    return served + failed >= poorAfter && this.chunkSources.score(sourceUrl) < poorShare;
  }

  static HOLDER_COUNTS_KEPT = 256;

  /** Of the last chunks asked for, the fraction with fewer than `fewest` known nodes holding them (0 with none asked yet). */
  fewHoldersFraction(fewest = 2) {
    const counts = this.recentHolderCounts;
    return counts.length ? counts.filter((count) => count < fewest).length / counts.length : 0;
  }

  /** GET `url` as JSON within `timeoutMs`; a failed answer throws with its `.status`. */
  async fetchJson(url, timeoutMs = this.timeoutMs) {
    const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} from ${url}`), { status: response.status });
    return JSON.parse(await response.text());
  }

  // ---- wallets ----

  /** Spendable balance in winston (1 AR = 10^12 winston), as a BigInt. */
  async balanceWinston(address) {
    return BigInt((await this.request(`/wallet/${address}/balance`, { readAs: 'text' })).trim());
  }

  /** Mining rewards earned but still locked by the protocol, in winston. */
  async reservedRewardsWinston(address) {
    return BigInt((await this.request(`/wallet/${address}/reserved_rewards_total`, { readAs: 'text' })).trim());
  }

  /**
   * The address's latest transaction as the nodes record it (GET /wallet/{address}/last_tx,
   * part of the node protocol, unlike GraphQL), with its confirmation if it has one:
   * { id, confirmedAtHeight } — id null if it never sent a base-layer transaction.
   * Data items sent through bundlers do not appear here.
   */
  async latestSentTransaction(address) {
    const id = (await this.request(`/wallet/${address}/last_tx`, { readAs: 'text' })).trim();
    if (!id) return { id: null, confirmedAtHeight: null };
    try {
      const status = await this.request(`/tx/${id}/status`);
      return { id, confirmedAtHeight: status.block_height ?? null };
    } catch {
      // Pending or not yet seen by the answering source: shown without a height.
      return { id, confirmedAtHeight: null };
    }
  }

  /**
   * Recent transactions sent from and to an address, via the gateway's GraphQL index.
   * Mining rewards are not transactions, so they show only in the balance.
   */
  async transactionHistory(address, count = 10) {
    const fields = 'edges { node { id recipient quantity { ar } fee { ar } data { size } block { height timestamp } tags { name value } } }';
    const query = `query ($addresses: [String!]) {
      sent: transactions(owners: $addresses, first: ${count}, sort: HEIGHT_DESC) { ${fields} }
      received: transactions(recipients: $addresses, first: ${count}, sort: HEIGHT_DESC) { ${fields} }
    }`;
    const reply = await this.request('/graphql', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { addresses: [address] } }),
    });
    if (reply.errors) throw new Error(`GraphQL: ${JSON.stringify(reply.errors).slice(0, 300)}`);
    const nodes = (connection) => connection.edges.map((edge) => edge.node);
    return { sent: nodes(reply.data.sent), received: nodes(reply.data.received) };
  }

  /**
   * Ids of transactions and bundled items tagged `name`: `value`, newest first, as GraphQL
   * answers, asked of up to `sources` gateways and joined. GraphQL indexes are each
   * gateway's own and often partial or down ("Tag filtering is temporarily unavailable"),
   * so one gateway finding nothing proves little. Arweave nodes (the peers) have no
   * GraphQL, so only gateways are asked. Throws, with each one's reason, only when
   * none answered at all.
   */
  async taggedIds(name, value, count = 20, { sources = 4 } = {}) {
    const query = `query ($tags: [TagFilter!]) { transactions(tags: $tags, first: ${count}, sort: HEIGHT_DESC) { edges { node { id } } } }`;
    const body = JSON.stringify({ query, variables: { tags: [{ name, values: [value] }] } });
    const ids = new Set();
    const failures = [];
    let answered = 0;
    const peers = new Set(this.peerUrls);
    const gateways = this.gatewayUrls.filter((url) => !peers.has(url));
    const askOne = async (gatewayUrl) => {
      try {
        const response = await this.fetchImpl(`${gatewayUrl}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(this.timeoutMs) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const reply = await response.json();
        if (reply.errors) throw new Error(`GraphQL: ${JSON.stringify(reply.errors.map((error) => error.message)).slice(0, 200)}`);
        for (const edge of reply.data.transactions.edges) ids.add(edge.node.id);
        answered++;
      } catch (error) {
        failures.push(`${gatewayUrl}: ${error.message}${error.cause ? ` (${error.cause.code ?? error.cause.message ?? error.cause})` : ''}`);
      }
    };
    // Asked `sources` at a time until that many have answered or none are left: a network that
    // refuses some gateways (a library's firewall) then still gets `sources` answers from others.
    // While those that answered found nothing, more are asked: a gateway's index is often
    // partial, and four that answered with nothing left a backup unfound (Dec 7).
    let next = 0;
    while (next < gateways.length && (answered < sources || ids.size === 0)) {
      // Enough to make up `sources` answers; once there, `sources` more at a time while nothing is found.
      const round = gateways.slice(next, next + (answered < sources ? sources - answered : sources));
      next += round.length;
      await Promise.all(round.map(askOne));
    }
    this.lastTaggedSearch = { answered, asked: answered + failures.length, failures };
    if (!answered) throw new Error(`no gateway's GraphQL answered for ${name}:\n${failures.join('\n')}`);
    return [...ids];
  }


  /** A transaction's or bundled item's data, as bytes (GET /<id>). */
  async dataBytes(id) {
    return this.request(`/${id}`, { readAs: 'bytes' });
  }

  /**
   * A data item's bytes from every gateway, not just the first that answers: [{ gatewayUrl,
   * bytes } or { gatewayUrl, error }]. For data that must be exactly right (a sealed
   * backup), where one gateway may answer with something else (an error page, or a copy
   * not yet indexed) and another with the data.
   */
  async dataBytesFromEach(id) {
    return Promise.all(this.gatewayUrls.map(async (gatewayUrl) => {
      try {
        const response = await this.fetchImpl(`${gatewayUrl}/${id}`, { signal: AbortSignal.timeout(this.timeoutMs) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return { gatewayUrl, bytes: new Uint8Array(await response.arrayBuffer()) };
      } catch (error) {
        return { gatewayUrl, error: `${error.name}: ${error.message}${error.cause ? ` (${error.cause.message ?? error.cause})` : ''}` };
      }
    }));
  }

  // ---- transactions ----

  /** A recent block or transaction id that new transactions must reference. */
  async transactionAnchor() {
    return (await this.request('/tx_anchor', { readAs: 'text' })).trim();
  }

  /** The network's fee for storing `byteCount` bytes, in winston; with `target`, a transfer's fee, including the fee for a wallet new to the network. */
  async priceWinston(byteCount, target = null) {
    return BigInt((await this.request(target ? `/price/${byteCount}/${target}` : `/price/${byteCount}`, { readAs: 'text' })).trim());
  }

  /**
   * Post a signed transaction. Sent to the first gateway only: the transaction is
   * identical everywhere, and one accepted copy spreads through the network.
   */
  async postTransaction(transactionJson) {
    return this.request('/tx', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(transactionJson), readAs: 'text', firstGatewayOnly: true,
    });
  }

  async transactionStatus(transactionId) {
    return this.request(`/tx/${transactionId}/status`, { readAs: 'text' });
  }
}
