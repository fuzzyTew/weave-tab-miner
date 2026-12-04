// src/group/share-audit.js — checking a share no member could check from what it holds: the
// claim's chunks are public, so a member fetches and packs them itself and recomputes the hash.
// A member that sends made-up shares is caught by a sample of them.
import { CloudShare } from './cloud-share.js';

export class ShareAudit {
  /**
   * `chunkFor(weaveByte)` resolves the packed chunk (packed for the pool's address) that
   * holds `weaveByte`: fetched from a gateway and packed here (slow: a chunk's entropy is
   * seconds of work), or read from held data. `h0Hasher` is the miner's.
   *
   * `rate` is the share of unverified shares a member audits. A member making up a share
   * in every `n` is caught, among `m` members each auditing at `rate`, after about
   * n / (m × rate) of its shares; the default keeps one member's audits to a few a day.
   */
  constructor({ chunkFor, h0Hasher, rate = 0.05, random = Math.random }) {
    Object.assign(this, { chunkFor, h0Hasher, rate, random });
  }

  shouldAudit() {
    return this.random() < this.rate;
  }

  /**
   * Recomputes `claim`'s hash from its chunks. Resolves { problem } — null when the hash
   * matches, else why not — or { unavailable } when a chunk could not be had (no gateway
   * holds it, say): that is no evidence either way.
   */
  async audit(claim) {
    const chunks = new Map(); // weave byte (text) -> packed chunk
    const storage = {
      keyForByte: (weaveByte) => String(weaveByte),
      ensureLoaded: async (weaveBytes) => {
        for (const weaveByte of weaveBytes) {
          const chunk = await this.chunkFor(weaveByte);
          if (!chunk) throw new Error(`no chunk holds byte ${weaveByte}`);
          chunks.set(String(weaveByte), chunk);
        }
      },
      chunkForByte: (weaveByte) => chunks.get(String(weaveByte)) ?? null,
    };
    try {
      const { problem } = await CloudShare.recomputedHash(claim, { storage, h0Hasher: this.h0Hasher });
      return { problem };
    } catch (error) {
      return { unavailable: error.message };
    }
  }
}
