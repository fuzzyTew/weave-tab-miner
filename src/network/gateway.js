// src/network/gateway.js — HTTP access to Arweave through public gateways, shared by the miner,
// the wallet lookups and transaction submission. Works in browsers and in Node 18+.
import { SourceRecord } from './source-record.js';

export class ArweaveGateway {
  /**
   * Talks to gateways over HTTPS, trying each in turn. Every failure is kept with its
   * cause, so a network that blocks gateways shows up plainly instead of as a hang.
   * `chunkMissingAfter`: a chunk that many sources say they lack (4xx) is taken as a hole
   * in the weave and the rest are not asked.
   */
  // ar-io.net and permagate.io were in this list until the live check found neither answering.
  static DEFAULT_GATEWAY_URLS = ['https://arweave.net', 'https://turbo-gateway.com'];

  constructor({ gatewayUrls = ArweaveGateway.DEFAULT_GATEWAY_URLS, timeoutMs = 20000, chunkMaxSources = ArweaveGateway.CHUNK_MAX_SOURCES, chunkTimeoutMs = ArweaveGateway.CHUNK_TIMEOUT_MS, chunkMissingAfter = ArweaveGateway.CHUNK_MISSING_AFTER, fetchImpl = (...args) => fetch(...args), log = () => {} } = {}) {
    this.chunkMaxSources = chunkMaxSources;
    this.chunkMissingAfter = chunkMissingAfter;
    // The HTTP call, replaceable so a test can stand in a whole network (test/fill-simulation.test.mjs).
    this.fetchImpl = fetchImpl;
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
   * no data behind it) says it lacks everything.
   */
  async request(path, { method = 'GET', body = undefined, headers = {}, readAs = 'json', firstGatewayOnly = false, maxSources = Infinity, timeoutMs = this.timeoutMs, sourceRecord = null, missingAfter = Infinity } = {}) {
    const failures = [];
    const ordered = sourceRecord ? sourceRecord.ranked(this.gatewayUrls) : this.gatewayUrls;
    const gatewayUrls = ordered.slice(0, firstGatewayOnly ? 1 : maxSources);
    const lackedBy = []; // sources that answered 4xx for this request
    let trustedLacks = 0; // of those, ones whose 4xx counts towards missingAfter
    for (const gatewayUrl of gatewayUrls) {
      const url = gatewayUrl + path;
      sourceRecord?.started(gatewayUrl);
      try {
        const response = await this.fetchImpl(url, { method, body, headers, signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} ${response.statusText}: ${ArweaveGateway.briefBody(await response.text())}`), { status: response.status });
        const answer = readAs === 'bytes' ? new Uint8Array(await response.arrayBuffer())
          : readAs === 'json' ? JSON.parse(await response.text()) : await response.text();
        this.lastAnsweredBy = gatewayUrl;
        sourceRecord?.record(gatewayUrl, true);
        // Another source has it, so those that said they lack it (4xx) lacked what exists: that counts against them.
        for (const lacking of lackedBy) sourceRecord?.counted(lacking, false);
        return answer;
      } catch (error) {
        // A source saying it lacks the thing (4xx) is judged once the others are asked: if none has it (a hole in the weave), no one is marked.
        const lacked = error.status >= 400 && error.status < 500;
        if (lacked) lackedBy.push(gatewayUrl);
        if (lacked && (!sourceRecord || sourceRecord.hasServed(gatewayUrl))) trustedLacks++;
        sourceRecord?.record(gatewayUrl, lacked ? null : false);
        // fetch's own message ("fetch failed") hides why; the cause says (refused, reset, DNS, certificate).
        const reason = `${method} ${url}: ${error.name}: ${error.message}${error.cause ? ` (${error.cause.code ?? ''}${error.cause.code ? ' ' : ''}${error.cause.message ?? error.cause})` : ''}`;
        failures.push(reason);
        this.log(`request failed — ${reason}`);
        if (trustedLacks >= missingAfter) break;
      }
    }
    throw new Error(`no gateway succeeded for ${method} ${path}:\n${failures.join('\n')}`);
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

  // A chunk is often missing from a source (never synced, or withheld from that gateway),
  // so only a few are asked, each briefly, before the caller moves on to another chunk.
  static CHUNK_MAX_SOURCES = 4;
  static CHUNK_TIMEOUT_MS = 10000;
  // Two sources lacking a chunk is taken as a hole: asking two more (each a possible 10 s
  // timeout) found it almost never in the fills so far, and holes were most of their time.
  // A source that lacks what exists is still marked down when a later request finds it elsewhere.
  static CHUNK_MISSING_AFTER = 2;

  /**
   * GET /chunk/{endOffset}: the chunk holding byte endOffset - 1, with its proofs and
   * absolute end. Sources are asked best first by their chunk record (chunkSources), so
   * whichever serve, nodes or gateways, are asked first, and ones that do not drop back.
   */
  async chunkJson(endOffset) {
    return this.request(`/chunk/${endOffset.toString()}`, { maxSources: this.chunkMaxSources, timeoutMs: this.chunkTimeoutMs, missingAfter: this.chunkMissingAfter, sourceRecord: this.chunkSources });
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
    let next = 0;
    while (next < gateways.length && answered < sources) {
      const round = gateways.slice(next, next + sources - answered);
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
