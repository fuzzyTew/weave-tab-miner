// src/network/source-record.js — each source's track record for one kind of request, so
// the sources that answer are asked first, whoever runs them (a gateway or a node).

export class SourceRecord {
  /**
   * Counts, per source address, how often it served a request and how often it failed
   * (not found, an error, or too slow), and ranks sources by that.
   *
   * The rank is the Laplace estimate of the chance it serves the next one:
   * (served + 1) / (served + failed + 2). An untried source scores one half, so it ranks
   * above any source that has failed more than it served and below any that served more:
   * new sources still get tried, and a bad one drops back after a failure or two. Ties
   * keep the order they were given in, so the caller's preference decides among equals.
   *
   * Sources are also ranked by load: a source's score is divided by one more than the
   * requests it has in flight (started, not yet recorded) over `comfortableInFlight`, so
   * many requests at once spread over the good sources instead of all queueing on the best
   * one, which may limit each client's rate. Dividing by the whole count (as it first did)
   * sank proven nodes below sources that only hang once a fill kept dozens in flight. And
   * load only reorders the good sources, those whose optimistic score (untried counts as
   * perfect) is at least `goodShare` of the best score:
   * the rest come after them by score alone, so however busy the good ones are, a source
   * that keeps failing (or is untried) is not asked ahead of them (a fill of 2026-12-05
   * asked twenty failing gateways some fifteen times each that way).
   *
   * More accurate would be to weigh recent results more (a source can go down or catch
   * up) and to know which byte ranges each source holds (nodes publish theirs at
   * /data_sync_record); this counts all results alike and knows nothing of ranges.
   */

  // The score of a source never asked (the Laplace estimate with nothing counted).
  static UNTRIED_SCORE = 0.5;

  constructor({ comfortableInFlight = 8, goodShare = 0.8 } = {}) {
    this.comfortableInFlight = comfortableInFlight;
    this.goodShare = goodShare;
    this.countsBySource = new Map();
  }

  countsFor(sourceUrl) {
    let counts = this.countsBySource.get(sourceUrl);
    if (!counts) this.countsBySource.set(sourceUrl, counts = { served: 0, failed: 0, inFlight: 0 });
    return counts;
  }

  /** Notes a request sent to `sourceUrl`; its record() ends it. */
  started(sourceUrl) {
    this.countsFor(sourceUrl).inFlight++;
  }

  /**
   * Notes one request's outcome: `served` true when the source answered with the thing
   * asked for, false when it failed (no answer, an error), null when it answered that it
   * lacks the thing (HTTP 4xx): no mark either way, since where the weave has holes every
   * source lacks those chunks, and counting that against whoever was asked first would rank
   * slow sources above prompt ones.
   */
  record(sourceUrl, served) {
    const counts = this.countsFor(sourceUrl);
    if (served !== null) counts[served ? 'served' : 'failed']++;
    counts.inFlight = Math.max(0, counts.inFlight - 1);
  }

  /** Marks one outcome for `sourceUrl` without ending a request in flight (judged after the fact: a 4xx that another source showed to be a real lack). */
  counted(sourceUrl, served) {
    this.countsFor(sourceUrl)[served ? 'served' : 'failed']++;
  }

  /** Whether `sourceUrl` has ever served what was asked: its saying it lacks something then means something. */
  hasServed(sourceUrl) {
    return (this.countsBySource.get(sourceUrl)?.served ?? 0) > 0;
  }

  /** The score, shared by the requests in flight there: what ranks sources for the next request. */
  loadedScore(sourceUrl) {
    return this.score(sourceUrl) / (1 + (this.countsBySource.get(sourceUrl)?.inFlight ?? 0) / this.comfortableInFlight);
  }

  /** The best the source's record allows: (served + 1) / (served + failed + 1), 1 until it first fails. */
  optimisticScore(sourceUrl) {
    const counts = this.countsBySource.get(sourceUrl);
    return counts ? (counts.served + 1) / (counts.served + counts.failed + 1) : 1;
  }

  /** The Laplace estimate described on the class, in 0..1. */
  score(sourceUrl) {
    const counts = this.countsBySource.get(sourceUrl);
    return counts ? (counts.served + 1) / (counts.served + counts.failed + 2) : SourceRecord.UNTRIED_SCORE;
  }

  /** `sourceUrls` best first: the good ones by loaded score, then the rest by score; equals keep their given order. */
  ranked(sourceUrls) {
    const best = Math.max(0, ...sourceUrls.map((sourceUrl) => this.score(sourceUrl)));
    return sourceUrls
      .map((sourceUrl, index) => {
        const score = this.score(sourceUrl);
        // Judged optimistically, so an untried source, or one that has never failed, gets its chance; one failure without a success drops it.
        const good = this.optimisticScore(sourceUrl) >= best * this.goodShare;
        // Good sources share the load among themselves; the rest wait their turn by score.
        return { sourceUrl, index, good, rank: good ? this.loadedScore(sourceUrl) : score };
      })
      .sort((left, right) => Number(right.good) - Number(left.good) || right.rank - left.rank || left.index - right.index)
      .map((entry) => entry.sourceUrl);
  }

  /** One line for a log, best first: "host served of asked" for each source tried. */
  summary() {
    return this.ranked([...this.countsBySource.keys()])
      .map((sourceUrl) => {
        const { served, failed } = this.countsBySource.get(sourceUrl);
        return `${new URL(sourceUrl).host} ${served} of ${served + failed}`;
      })
      .join(', ');
  }
}
