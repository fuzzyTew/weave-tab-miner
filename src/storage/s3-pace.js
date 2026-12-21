// src/storage/s3-pace.js — How fast one bucket is asked: fewer requests at once when it says slow down.

export class S3Pace {
  /**
   * The pace of every request an S3Client makes. Unlimited at first; when the service asks
   * to slow down (503 SlowDown, or 429), the requests allowed at once halve (from the number
   * then in flight), and the refused request waits `slowDownMs`, doubling with each refusal
   * in a row up to `longestWaitMs` (or longer, when the service names a Retry-After), then
   * tries again. One refused more than `slowDownsInARow` times in a row (about five minutes
   * of waiting by default) gives up. The number allowed creeps back up by one each time that
   * many requests go through. This is AIMD (additive increase, multiplicative decrease):
   * the rule TCP uses to share a link, backing off fast and recovering slowly.
   *
   * Before Dec 21 only clearing the bucket paced itself; a fill's uploads tried three times
   * over three seconds, and B2's SlowDown answers then dropped whole packs (144 of 504
   * bucket requests answered 503 in a 12,000-chunk fill, up to 74 s each).
   *
   * `sleep` is injectable so tests run quickly; `onSlowDown(waitMs, allowed)` hears each ask.
   */
  constructor({ slowDownMs = 2000, longestWaitMs = 60_000, slowDownsInARow = 8, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), onSlowDown = () => {} } = {}) {
    Object.assign(this, { slowDownMs, longestWaitMs, slowDownsInARow, sleep, onSlowDown });
    this.allowed = Infinity;
    this.inFlight = 0;
    this.sinceSlowDown = 0;
    this.slowDowns = 0; // every ask to slow down so far, for reports
    this.queue = []; // requests waiting for a place, oldest first
  }

  /** Waits until another request may go, and takes its place. */
  async take() {
    while (this.inFlight >= this.allowed) await new Promise((resolve) => this.queue.push(resolve));
    this.inFlight++;
  }

  /** Gives back a place taken by take(), letting the oldest waiting request go. */
  give() {
    this.inFlight--;
    this.wakeOne();
  }

  wakeOne() {
    if (this.inFlight < this.allowed) this.queue.shift()?.();
  }

  /** A request went through: after `allowed` in a row, one more may go at once. */
  succeeded() {
    if (this.allowed === Infinity || ++this.sinceSlowDown < this.allowed) return;
    this.allowed++;
    this.sinceSlowDown = 0;
    this.wakeOne();
  }

  /**
   * The service asked a request (still holding its place) to slow down, for the
   * `inARow`-th time in a row (counted from 0): halves the number allowed, and answers how
   * long that request waits before trying again.
   */
  slowedDown(inARow, retryAfterMs = 0) {
    this.slowDowns++;
    this.allowed = Math.max(1, Math.floor(Math.min(this.allowed, this.inFlight) / 2));
    this.sinceSlowDown = 0;
    const waitMs = Math.max(retryAfterMs, Math.min(this.longestWaitMs, this.slowDownMs * 2 ** inARow));
    this.onSlowDown(waitMs, this.allowed);
    return waitMs;
  }
}
