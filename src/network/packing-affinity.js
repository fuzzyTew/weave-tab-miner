// src/network/packing-affinity.js — which nodes to ask for a footprint's chunks so that unpacking
// them costs few entropies: as few node addresses per footprint as will serve.

export class PackingAffinity {
  /**
   * A node sends chunks packed for its own address (replica 2.9), and undoing that takes the
   * 32 entropies of that address for the chunk's footprint, shared only by chunks of the same
   * footprint from the same address. Spread over many nodes, a footprint's chunks each
   * needed their own 32: a fill over 128 nodes packed at 46–58 s a batch, against 6–14 s
   * over three (Dec 7). So each footprint keeps a few warm addresses (at most
   * `addressesPerFootprint`, which the entropy cache must hold besides our own 32): holders
   * with a warm address are asked first, then holders of as many new addresses as there is
   * room for, those most holders share first (the gateway spreads requests among the ones
   * asked first by load, so offering more would warm more than the limit); the other holders
   * come after the gateways, whose unpacked chunks cost nothing to undo. Gateways are never
   * deferred.
   *
   * served(nodeUrl, footprintKey, packing) learns each node's address from its replies
   * ("replica_2_9_<address>"; an unpacked reply warms nothing). `keepFootprints` footprints
   * are remembered (a fill works on a few at a time: ChunkFiller's footprintsAtOnce).
   * Among new addresses, those warm in the fewest other footprints come first, so
   * footprints worked side by side are served by different nodes rather than all by the
   * best one (Dec 21: one node served 11,720 of 12,000 chunks and set the pace).
   */
  constructor({ addressesPerFootprint = 3, keepFootprints = 8 } = {}) {
    Object.assign(this, { addressesPerFootprint, keepFootprints });
    this.addressOf = new Map(); // node URL -> packing address it serves in
    this.warm = new Map(); // footprint key -> Set of addresses already unpacked from there
  }

  static addressIn(packing) {
    return packing?.match(/^replica_2_9_(.+)$/)?.[1] ?? null;
  }

  warmFor(footprintKey) {
    if (!this.warm.has(footprintKey)) {
      this.warm.set(footprintKey, new Set());
      while (this.warm.size > this.keepFootprints) this.warm.delete(this.warm.keys().next().value);
    }
    return this.warm.get(footprintKey);
  }

  served(nodeUrl, footprintKey, packing) {
    const address = PackingAffinity.addressIn(packing);
    if (!address) return;
    this.addressOf.set(nodeUrl, address);
    this.warmFor(footprintKey).add(address);
  }

  /** Notes the packing `nodeUrl` serves in, learned without warming any footprint (a probe). */
  learned(nodeUrl, packing) {
    const address = PackingAffinity.addressIn(packing);
    if (address) this.addressOf.set(nodeUrl, address);
  }

  /**
   * Of `urls`, those whose packing address is still unknown and not yet probed; marks them
   * probed. A holder with an unknown address is deferred once a footprint's room is full,
   * so it is never asked and its address never learned: nodes sharing a warm address (one
   * operator's several nodes) went unused (Dec 22: three or four of ~37 holders served a fill).
   */
  toProbe(urls) {
    this.probed ??= new Set();
    const fresh = urls.filter((url) => !this.addressOf.has(url) && !this.probed.has(url));
    for (const url of fresh) this.probed.add(url);
    return fresh;
  }

  /** `holders` (node URLs said to hold a chunk of the footprint) as { first, deferred }: ask `first` in order before anyone, `deferred` after the gateways. */
  order(holders, footprintKey) {
    const warm = this.warmFor(footprintKey);
    const warmFirst = holders.filter((url) => warm.has(this.addressOf.get(url)));
    const others = holders.filter((url) => !warm.has(this.addressOf.get(url)));
    if (warm.size >= this.addressesPerFootprint) return { first: warmFirst, deferred: others };
    // Room left: holders sharing an address with many others first (more chunks per 32 entropies), unknown addresses last.
    const count = new Map();
    for (const url of others) {
      const address = this.addressOf.get(url);
      if (address) count.set(address, (count.get(address) ?? 0) + 1);
    }
    const weight = (url) => count.get(this.addressOf.get(url)) ?? 0;
    // How many other footprints already unpack from each address: fewer first, to spread footprints over nodes.
    const busy = new Map();
    for (const [key, addresses] of this.warm) if (key !== footprintKey) for (const address of addresses) busy.set(address, (busy.get(address) ?? 0) + 1);
    const busyness = (url) => busy.get(this.addressOf.get(url)) ?? 0;
    // Only as many new addresses as there is room for go first: requests are spread among the
    // holders asked first (by load), so offering every holder would warm more than the limit.
    const room = this.addressesPerFootprint - warm.size;
    const picked = new Set();
    const first = [...warmFirst];
    const deferred = [];
    for (const url of others.sort((left, right) => busyness(left) - busyness(right) || weight(right) - weight(left))) {
      const address = this.addressOf.get(url) ?? url; // an unknown address counts as its own
      if (picked.has(address) || picked.size < room) {
        picked.add(address);
        first.push(url);
      } else deferred.push(url);
    }
    return { first, deferred };
  }
}
