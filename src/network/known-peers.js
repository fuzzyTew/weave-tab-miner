// src/network/known-peers.js — KnownPeers: Arweave nodes someone checked recently, in a
// small, versioned, documented form, so another program can start from them instead of
// finding nodes again.
export class KnownPeers {
  /**
   * Nodes that answered `checkedBy` at `checkedAt` (ms since 1970) with a height near the
   * network's: [{ url, height }]. A fill launcher writes them beside its job (FillJob.peersKey)
   * after finding them for its partition survey, and each fill machine starts from them
   * (ArweaveSources.useKnownPeers) instead of probing hundreds of nodes again: about 250
   * /info requests and 30 s at every machine's start (Dec 17).
   *
   * As JSON (toJson), format 1:
   *   { "format": "weave-tab-miner known peers", "version": 1, "checkedAt": <ms>,
   *     "checkedBy": "<who checked, free text>", "nodes": [{ "url": "http://h:p", "height": <n> }] }
   * Kept stable so lists like this can be shared, or published as a public record.
   */
  constructor({ nodes = [], checkedAt = Date.now(), checkedBy = '' } = {}) {
    Object.assign(this, { nodes, checkedAt, checkedBy });
  }

  static FORMAT = 'weave-tab-miner known peers';
  static VERSION = 1;

  get urls() {
    return this.nodes.map((node) => node.url);
  }

  /** Whether they were checked within `maxAgeMs` of `now`: nodes come and go, so an old list is only a hint. */
  isFresh({ maxAgeMs = 60 * 60 * 1000, now = Date.now() } = {}) {
    return now - this.checkedAt <= maxAgeMs;
  }

  toJson() {
    return { format: KnownPeers.FORMAT, version: KnownPeers.VERSION, checkedAt: this.checkedAt, checkedBy: this.checkedBy, nodes: this.nodes.map(({ url, height }) => ({ url, height: height ?? null })) };
  }

  /** From toJson's form; throws on another format or a newer version, saying which. */
  static fromJson(json) {
    if (json?.format !== KnownPeers.FORMAT) throw new Error(`not a known-peers list (format ${JSON.stringify(json?.format)})`);
    if (json.version > KnownPeers.VERSION) throw new Error(`known-peers version ${json.version} is newer than this reader's ${KnownPeers.VERSION}`);
    const nodes = (json.nodes ?? []).filter((node) => typeof node?.url === 'string' && /^https?:\/\//.test(node.url)).map(({ url, height }) => ({ url, height: Number.isSafeInteger(height) ? height : null }));
    return new KnownPeers({ nodes, checkedAt: Number(json.checkedAt) || 0, checkedBy: String(json.checkedBy ?? '') });
  }
}
