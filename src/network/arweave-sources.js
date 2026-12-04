// src/network/arweave-sources.js — the Node tools' way to reach Arweave: the usual gateways first,
// and when they fail (a network that blocks them), every gateway ar.io lists and the Arweave
// nodes those use, as the page widens its own sources.
import { GatewayDirectory, PeerDirectory } from './peers.js';

export class ArweaveSources {
  /**
   * Over `gateway` (an ArweaveGateway, its usual gateways first): widen() adds the gateways
   * ar.io's registry lists (GatewayDirectory: from an ar.io gateway, else from Solana) and
   * prefers the Arweave nodes among their peers that answer (PeerDirectory), then
   * `gatheredNodeUrls` (data/sources.json's). It runs once; request() runs it only when the
   * usual gateways fail. `directory` and `peers` find them (tests give stand-ins).
   */
  constructor({ gateway, gatheredNodeUrls = [], log = () => {}, directory = new GatewayDirectory({ log }), peers = new PeerDirectory({ gateway, log }) }) {
    Object.assign(this, { gateway, gatheredNodeUrls, log, directory, peers });
    this.widening = null;
  }

  /** Widens the sources once; resolves the Arweave nodes found (those answering, then the gathered ones). */
  widen() {
    this.widening ??= (async () => {
      let listed = [];
      try {
        const found = await this.directory.discover();
        this.gateway.addGateways(found.gatewayUrls);
        listed = found.nodeUrls;
      } catch (error) {
        this.log(`could not get ar.io's gateway list: ${error.message.split('\n')[0]}`);
      }
      const answered = await this.peers.discover(listed).catch((error) => {
        this.log(`no peers from gateways: ${error.message.split('\n')[0]}`);
        return [];
      });
      this.gateway.preferPeers(answered);
      const nodeUrls = [...new Set([...answered, ...this.gatheredNodeUrls])];
      this.log(`${this.gateway.gatewayUrls.length} gateways and ${answered.length} answering nodes to ask`);
      return nodeUrls;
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
