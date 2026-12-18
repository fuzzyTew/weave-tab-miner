// src/network/arweave-sources.js — how the page and the Node tools reach Arweave: the usual
// gateways first, then every gateway ar.io lists and the Arweave nodes those use.
import { GatewayDirectory, PeerDirectory } from './peers.js';

export class ArweaveSources {
  /**
   * Over `gateway` (an ArweaveGateway, its usual gateways first): widen() adds the gateways
   * ar.io's registry lists (GatewayDirectory: from an ar.io gateway, else from Solana) and
   * prefers the Arweave nodes among their peers that answer (PeerDirectory), then
   * `gatheredNodeUrls` (data/sources.json's). It runs once; request() runs it only when the
   * usual gateways fail. `peersBlocked()` says why nodes cannot be reached from here, or
   * null (a page served over https may not ask plain-http nodes: PeerAccess.blockedReason);
   * then only gateways are added. `directory` and `peers` find them (tests give stand-ins).
   */
  constructor({ gateway, gatheredNodeUrls = [], peersBlocked = () => null, log = () => {}, directory = new GatewayDirectory({ log }), peers = new PeerDirectory({ gateway, log }) }) {
    Object.assign(this, { gateway, gatheredNodeUrls, peersBlocked, log, directory, peers });
    this.widening = null;
    this.lastSearchAt = -Infinity;
    this.searching = null;
  }

  /**
   * Sources for filling a bucket: probes up to 256 nodes (asking those that answer for their
   * own peer lists when ar.io lists too few) and keeps up to 128, so fetching does not hang
   * on a few big gateways a network might block; each chunk is then asked of the nodes whose
   * footprint records hold it (SourceHoldings). 128 probes at a time: half the nodes listed
   * never answer and each waits out the 5 s timeout, so 32 at a time took about 45 s of a
   * fill's start (Dec 7, NetworkLog); /info is small, so this is still gentle.
   */
  static forFill({ gateway, gatheredNodeUrls = [], log = () => {} }) {
    return new ArweaveSources({ gateway, gatheredNodeUrls, log, peers: new PeerDirectory({ gateway, probeCount: 256, keepCount: 128, peerListHops: 8, probeConcurrency: 128, log }) });
  }

  /**
   * Starts from `knownPeers` (KnownPeers, checked recently by someone else: a fill launcher)
   * when widen() comes to find nodes, instead of probing for them. Call before widen().
   */
  useKnownPeers(knownPeers) {
    this.knownPeerUrls = knownPeers.urls;
  }

  /**
   * Widens the sources once; resolves what was found: { gatewayCount, listedGateways,
   * listedNodes, peerUrls (nodes that answered, now tried first), nodeUrls (those, then the
   * gathered ones), blocked (why nodes were not tried, or null) }.
   */
  widen() {
    this.widening ??= (async () => {
      const found = { listedGateways: 0, listedNodes: 0, peerUrls: [], blocked: this.peersBlocked() };
      let listed = [];
      try {
        const directory = await this.directory.discover();
        this.gateway.addGateways(directory.gatewayUrls);
        listed = directory.nodeUrls;
        Object.assign(found, { listedGateways: directory.gatewayUrls.length, listedNodes: listed.length });
        this.log(`ar.io listed ${directory.gatewayUrls.length} more gateways and ${listed.length} Arweave nodes`);
      } catch (error) {
        this.log(`could not get ar.io's gateway list: ${error.message.split('\n')[0]}`);
      }
      if (!found.blocked && this.knownPeerUrls?.length) {
        // Nodes someone checked moments ago (useKnownPeers): start from them, not a probe of hundreds; findMoreIfSparse still widens later.
        found.peerUrls = this.knownPeerUrls;
        this.gateway.preferPeers(found.peerUrls);
      } else if (!found.blocked) {
        found.peerUrls = await this.peers.discover(listed).catch((error) => {
          this.log(`no peers from gateways: ${error.message.split('\n')[0]}`);
          return [];
        });
        this.gateway.preferPeers(found.peerUrls);
      }
      found.gatewayCount = this.gateway.fallbackUrls.length;
      found.nodeUrls = [...new Set([...found.peerUrls, ...this.gatheredNodeUrls])];
      this.log(`${found.gatewayCount} gateways and ${found.peerUrls.length} answering nodes to ask`);
      return found;
    })();
    return this.widening;
  }

  /**
   * Looks for more nodes when the chunks being fetched have few holders among those known
   * (the gateway's fewHoldersFraction above `sparseFraction`), at most once every
   * `everyMs`, one search at a time; found nodes are added to those preferred. Resolves
   * how many were added (0 when it did not look).
   */
  async findMoreIfSparse({ sparseFraction = 0.5, everyMs = 120_000, now = Date.now() } = {}) {
    if (this.searching || this.peersBlocked() || now - this.lastSearchAt < everyMs) return 0;
    if (!(this.gateway.fewHoldersFraction() > sparseFraction)) return 0;
    this.lastSearchAt = now;
    this.searching = (async () => {
      try {
        const known = this.gateway.peerUrls;
        const found = (await this.peers.discoverMore(known)).filter((url) => !known.includes(url));
        if (found.length) this.gateway.preferPeers([...known, ...found]);
        return found.length;
      } catch (error) {
        this.log(`looking for more nodes failed: ${error.message.split('\n')[0]}`);
        return 0;
      } finally {
        this.searching = null;
      }
    })();
    return this.searching;
  }

  /** `action(gateway)`, and if the usual gateways fail it, again after widening. */
  async request(action) {
    try {
      return await action(this.gateway);
    } catch (error) {
      this.log(`the usual gateways failed (${error.message.split('\n').slice(1).join('; ') || error.message}); looking for more`);
      await this.widen();
      return action(this.gateway);
    }
  }
}
