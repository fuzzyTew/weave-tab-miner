// src/network/source-holdings.js — which chunks each Arweave node says it holds, so a chunk is
// asked of nodes that have it and not of those that do not (docs/ARWEAVE-DATA-RECORDS.md).
import { Replica29Layout } from '../mining/packing.js';

export class SourceHoldings {
  /**
   * Learns nodes' holdings one footprint at a time, through GET
   * /footprints/{partition}/{footprint} (node release 89 on): the 1024 chunks that share an
   * entropy, the same group a fill walks through (Replica29Layout.entropySharingPositions),
   * so one request per node covers a run of 1024 chunks. It answers for data in any packing.
   * (GET /data_sync_record leaves out replica 2.9 data since 2025, which most miners now
   * store, so it is not asked.)
   *
   * Each node's answer for a footprint is one of: the positions it holds; none (a 404: no
   * storage for that partition); or unknown (any other failure, an older node's 400,
   * a timeout), in which case the node is asked for chunks as before. Only a known answer
   * rules a node out: lacks() is true only when the node said so.
   *
   * `fetchJson(url)` resolves the parsed JSON or throws an error with `.status`;
   * `timeoutMs` bounds each ask, so a slow node delays the first chunk of a footprint at
   * most that long. `keepFootprints` answers are kept per node (a fill moves on through
   * footprints and does not come back).
   *
   * Gateways publish no such record (they fetch from nodes themselves), so only nodes are
   * asked; a gateway is never ruled out.
   */
  constructor({ fetchJson, timeoutMs = 3_000, keepFootprints = 8 }) {
    Object.assign(this, { fetchJson, timeoutMs, keepFootprints });
    this.answers = new Map(); // node URL -> Map("partition/footprint" -> Promise<Set | 'none' | null>)
  }

  static NONE = 'none';

  static footprintKey({ partition, footprint }) {
    return `${partition}/${footprint}`;
  }

  /** The node's answer for a footprint, asked once (later callers share the request). */
  answerFor(nodeUrl, location) {
    let byFootprint = this.answers.get(nodeUrl);
    if (!byFootprint) this.answers.set(nodeUrl, byFootprint = new Map());
    const key = SourceHoldings.footprintKey(location);
    if (!byFootprint.has(key)) {
      byFootprint.set(key, this.ask(nodeUrl, location));
      while (byFootprint.size > this.keepFootprints) byFootprint.delete(byFootprint.keys().next().value);
    }
    return byFootprint.get(key);
  }

  async ask(nodeUrl, { partition, footprint }) {
    try {
      const reply = await this.fetchJson(`${nodeUrl}/footprints/${partition}/${footprint}`, { timeoutMs: this.timeoutMs });
      return Replica29Layout.footprintPositions(reply.intervals ?? [], partition, footprint);
    } catch (error) {
      // A 404 is the node saying it stores nothing of this partition; anything else says nothing.
      return error.status === 404 ? SourceHoldings.NONE : null;
    }
  }

  /** Asks every node in `nodeUrls` about the footprint holding the chunk ending at `endOffset` (each only once); resolves when all have answered or given up. */
  async learn(nodeUrls, endOffset) {
    const location = Replica29Layout.footprintLocation(endOffset);
    await Promise.all(nodeUrls.map((nodeUrl) => this.answerFor(nodeUrl, location)));
  }

  /** The answer already in hand for `nodeUrl` and the chunk ending at `endOffset`, without asking: a Set, NONE, null (unknown), or undefined (not asked). */
  async known(nodeUrl, endOffset) {
    return this.answers.get(nodeUrl)?.get(SourceHoldings.footprintKey(Replica29Layout.footprintLocation(endOffset)));
  }

  /** Whether `nodeUrl` said it does not hold the chunk ending at `endOffset` (false when unknown). */
  async lacks(nodeUrl, endOffset) {
    const answer = await this.known(nodeUrl, endOffset);
    if (answer === SourceHoldings.NONE) return true;
    return answer instanceof Set && !answer.has(Replica29Layout.footprintLocation(endOffset).position);
  }

  /** Whether `nodeUrl` said it holds the chunk ending at `endOffset`. */
  async holds(nodeUrl, endOffset) {
    const answer = await this.known(nodeUrl, endOffset);
    return answer instanceof Set && answer.has(Replica29Layout.footprintLocation(endOffset).position);
  }
}
