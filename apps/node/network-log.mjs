// apps/node/network-log.mjs — every request a fill makes, and what the peers it meets say about
// themselves and what they hold: so a slow fill can be explained from its own record, and the
// peers seen can inform better seed lists and peer choice.
import { gzipSync } from 'node:zlib';

export class NetworkLog {
  /**
   * wrap(fetchImpl) returns a fetch that records each request: when it started and ended (ms
   * since the log began), the host, the kind (the path's first part: chunk, footprints, info,
   * peers, or the bucket), the status or the error's code, and bytes when the answer says.
   * Answers to /info (a node's identity: release, network, height, its peer count) and
   * /footprints (which footprints a node holds, in which packing) are small and kept in
   * full, once per host and footprint. Bodies are read from a clone, so callers see them
   * untouched. `mostEntries` bounds memory on a long fill; past it only counts go on.
   */
  constructor({ now = () => performance.now(), mostEntries = 200_000 } = {}) {
    Object.assign(this, { now, mostEntries });
    this.startedAt = now();
    this.startedAtDate = new Date().toISOString();
    this.entries = [];
    this.dropped = 0;
    this.identities = new Map(); // host -> /info answer
    this.holdings = new Map(); // "host footprint" -> /footprints answer
  }

  /** The kind of request: the path's first part, or "bucket" for an S3 request (its path starts with the bucket). */
  static kind(url, bucketHosts) {
    if (bucketHosts.some((host) => url.host === host || url.host.endsWith(`.${host}`))) return 'bucket';
    return url.pathname.split('/')[1] || 'root';
  }

  wrap(fetchImpl, { bucketHosts = ['backblazeb2.com', 'amazonaws.com'] } = {}) {
    return async (resource, init = {}) => {
      // A string, a URL, or a Request; anything else is passed on unrecorded, never broken by the log.
      const url = URL.canParse(String(resource?.url ?? resource)) ? new URL(String(resource?.url ?? resource)) : null;
      if (!url) return fetchImpl(resource, init);
      const entry = { start: Math.round(this.now() - this.startedAt), host: url.host, kind: NetworkLog.kind(url, bucketHosts), method: init.method ?? 'GET' };
      try {
        const response = await fetchImpl(resource, init);
        Object.assign(entry, { end: Math.round(this.now() - this.startedAt), status: response.status });
        const length = response.headers?.get?.('content-length');
        if (length) entry.bytes = Number(length);
        if (response.ok && (entry.kind === 'info' || entry.kind === 'footprints')) this.keepBody(entry, url, response.clone());
        this.add(entry);
        return response;
      } catch (error) {
        Object.assign(entry, { end: Math.round(this.now() - this.startedAt), error: error.cause?.code ?? error.name });
        this.add(entry);
        throw error;
      }
    };
  }

  add(entry) {
    if (this.entries.length < this.mostEntries) this.entries.push(entry);
    else this.dropped++;
  }

  /** Keeps a node's /info or /footprints answer, read from a clone in the background. */
  keepBody(entry, url, clone) {
    clone.json().then((body) => {
      if (entry.kind === 'info' && !this.identities.has(entry.host)) {
        const { network, version, release, height, current, blocks, peers, node_state_latency: latency } = body;
        this.identities.set(entry.host, { network, version, release, height, current, blocks, peers, latency, seenAt: entry.end });
      } else if (entry.kind === 'footprints') {
        const key = `${entry.host} ${url.pathname.split('/').slice(2).join('/')}`;
        if (!this.holdings.has(key)) this.holdings.set(key, body);
      }
    }, () => {});
  }

  /** Per kind and per host: requests, failures, statuses, and the time spent waiting (summed, and the slowest). */
  summary() {
    const tally = (keyOf) => {
      const groups = new Map();
      for (const entry of this.entries) {
        const key = keyOf(entry);
        const group = groups.get(key) ?? { requests: 0, failed: 0, statuses: {}, waitMs: 0, slowestMs: 0, bytes: 0 };
        groups.set(key, group);
        const waited = entry.end - entry.start;
        group.requests++;
        if (entry.error || entry.status >= 400) group.failed++;
        const outcome = entry.error ?? entry.status;
        group.statuses[outcome] = (group.statuses[outcome] ?? 0) + 1;
        group.waitMs += waited;
        group.slowestMs = Math.max(group.slowestMs, waited);
        group.bytes += entry.bytes ?? 0;
      }
      return Object.fromEntries([...groups].sort(([, left], [, right]) => right.waitMs - left.waitMs));
    };
    return { requests: this.entries.length + this.dropped, dropped: this.dropped, byKind: tally((entry) => entry.kind), byHost: tally((entry) => `${entry.kind} ${entry.host}`) };
  }

  /**
   * A saved log (toGzip's JSON, parsed) in a few dozen lines: time by kind, the busiest
   * hosts, what the nodes met run, and chunk requests over time in `windowMs` steps (how
   * many started, answered, failed, and how many were in flight at the window's end), so
   * a slow stretch shows what was or was not happening.
   */
  static describe({ summary, identities = {}, entries = [] }, { windowMs = 15_000, hosts = 15 } = {}) {
    const lines = [];
    const seconds = (ms) => `${Math.round(ms / 1000)} s`;
    for (const [kind, group] of Object.entries(summary.byKind)) lines.push(`${kind}: ${group.requests} requests, ${group.failed} failed, waiting ${seconds(group.waitMs)} in all (slowest ${seconds(group.slowestMs)}), ${(group.bytes / 2 ** 20).toFixed(0)} MiB; ${JSON.stringify(group.statuses)}`);
    lines.push('busiest hosts:');
    for (const [host, group] of Object.entries(summary.byHost).slice(0, hosts)) lines.push(`  ${host}: ${group.requests} requests, ${group.failed} failed, waiting ${seconds(group.waitMs)} (slowest ${seconds(group.slowestMs)}); ${JSON.stringify(group.statuses)}`);
    const releases = {};
    for (const identity of Object.values(identities)) releases[`${identity.network ?? '?'} r${identity.release ?? '?'}`] = (releases[`${identity.network ?? '?'} r${identity.release ?? '?'}`] ?? 0) + 1;
    lines.push(`nodes met (/info): ${Object.keys(identities).length}; ${JSON.stringify(releases)}`);
    const chunks = entries.filter((entry) => entry.kind === 'chunk');
    const last = Math.max(0, ...entries.map((entry) => entry.end ?? entry.start));
    lines.push(`chunk requests every ${seconds(windowMs)} (started / answered / failed / in flight at end):`);
    for (let from = 0; from <= last; from += windowMs) {
      const to = from + windowMs;
      const started = chunks.filter((entry) => entry.start >= from && entry.start < to).length;
      const ended = chunks.filter((entry) => entry.end >= from && entry.end < to);
      const answered = ended.filter((entry) => entry.status === 200).length;
      const inFlight = chunks.filter((entry) => entry.start < to && entry.end >= to).length;
      const others = entries.filter((entry) => entry.kind !== 'chunk' && entry.start >= from && entry.start < to);
      const otherKinds = {};
      for (const entry of others) otherKinds[entry.kind] = (otherKinds[entry.kind] ?? 0) + 1;
      lines.push(`  ${seconds(from).padStart(5)}: ${started} / ${answered} / ${ended.length - answered} / ${inFlight}${others.length ? `; also ${JSON.stringify(otherKinds)}` : ''}`);
    }
    return lines;
  }

  /** Everything, gzipped JSON: { startedAt, summary, identities, holdings, entries }. */
  toGzip() {
    return gzipSync(JSON.stringify({
      startedAt: this.startedAtDate,
      summary: this.summary(),
      identities: Object.fromEntries(this.identities),
      holdings: Object.fromEntries(this.holdings),
      entries: this.entries,
    }));
  }
}
