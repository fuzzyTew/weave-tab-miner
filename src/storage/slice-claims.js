// src/storage/slice-claims.js — machines sharing a job through the bucket they fill: each claims
// a free slice by writing a small object, so identical machines (copies of one container) need
// no part of their own configured.

export class SliceClaims {
  /**
   * Claims of slices 0 to `sliceCount` − 1, as objects `claims/slice-<n>.json` under
   * `prefix` in `bucket` (an S3Client: get, put). A slice is free with no claim object, or
   * when its claim is older than `staleMs` with no report (its machine died), and done
   * once `reportKey(n)` exists.
   *
   * Plain S3 has no create-if-absent everywhere (B2's S3 API lacks it), so a claim is
   * written with a random token, read back after `settleMs`, and kept only if the token is
   * still this machine's: of two machines claiming at once, the later write wins, and both
   * read the same winner, since B2 and S3 read their own writes at once.
   */
  constructor({ bucket, prefix = '', sliceCount, reportKey = (slice) => `${prefix}fill-reports/fill-${slice}.json`, staleMs = 3 * 3_600_000, settleMs = 2_000, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random = Math.random }) {
    Object.assign(this, { bucket, prefix, sliceCount, reportKey, staleMs, settleMs, now, sleep, random });
  }

  claimKey(slice) {
    return `${this.prefix}claims/slice-${slice}.json`;
  }

  async read(key) {
    const body = await this.bucket.get(key).catch(() => null);
    return body ? JSON.parse(new TextDecoder().decode(body)) : null;
  }

  /** Whether `slice` may be claimed now: not done, and unclaimed or claimed long ago. */
  async free(slice) {
    if (await this.read(this.reportKey(slice))) return false;
    const claim = await this.read(this.claimKey(slice));
    return !claim || this.now() - claim.at > this.staleMs;
  }

  /**
   * Claims the first free slice, starting from a random one so machines started together
   * spread out; resolves its number, or null when every slice is done or held.
   */
  async claim(machine = 'machine') {
    const first = Math.floor(this.random() * this.sliceCount);
    for (let offset = 0; offset < this.sliceCount; offset++) {
      const slice = (first + offset) % this.sliceCount;
      if (!(await this.free(slice))) continue;
      const token = `${machine}/${this.random().toString(36).slice(2)}`;
      await this.bucket.put(this.claimKey(slice), new TextEncoder().encode(JSON.stringify({ token, at: this.now() })));
      await this.sleep(this.settleMs);
      if ((await this.read(this.claimKey(slice)))?.token === token) return slice;
    }
    return null;
  }
}
