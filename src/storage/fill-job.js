// src/storage/fill-job.js — one launch of machines filling a bucket, and where its claims and
// reports live in that bucket, so a later launch never mistakes an earlier one's for its own.

export class FillJob {
  /**
   * A fill job `jobId` (letters, digits, - and _: the launch time in base 36 by default)
   * under `prefix`: claims at fill-jobs/<job>/claims/slice-<n>.json, reports at
   * fill-jobs/<job>/reports/slice-<n>.json (and .progress.json while it works), and each
   * slice's machine writes its index pages as writer <job>-<n>, so no two machines of any
   * two jobs share a writer name (a writer's pages are its own).
   */
  constructor({ prefix = '', jobId = FillJob.newId() }) {
    if (!/^[A-Za-z0-9_-]+$/.test(jobId)) throw new Error(`a fill job id is letters, digits, _ and -, not ${JSON.stringify(jobId)}`);
    Object.assign(this, { prefix, jobId });
  }

  static FOLDER = 'fill-jobs/';

  /** An id from the time: sortable, and new for each launch. */
  static newId(now = Date.now()) {
    return now.toString(36);
  }

  get folder() {
    return `${this.prefix}${FillJob.FOLDER}${this.jobId}/`;
  }

  claimKey(slice) {
    return `${this.folder}claims/slice-${slice}.json`;
  }

  reportKey(slice) {
    return `${this.folder}reports/slice-${slice}.json`;
  }

  progressKey(slice) {
    return `${this.folder}reports/slice-${slice}.progress.json`;
  }

  writerFor(slice) {
    return `${this.jobId}-${slice}`;
  }
}
