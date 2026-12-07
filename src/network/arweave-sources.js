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
  }

  /**
   * Sources for filling a bucket: probes up to 256 nodes (asking those that answer for their
   * own peer lists when ar.io lists too few) and keeps up to 128, so fetching does not hang
   * on a few big gateways a network might block; each chunk is then asked of the nodes whose
   * footprint records hold it (SourceHoldings).
   */
  static forFill({ gateway, gatheredNodeUrls = [], log = () => {} }) {
    return new ArweaveSources({ gateway, gatheredNodeUrls, log, peers: new PeerDirectory({ gateway, probeCount: 256, keepCount: 128, peerListHops: 8, log }) });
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
      if (!found.blocked) {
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
