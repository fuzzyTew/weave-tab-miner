// src/storage/fill-job.js — one launch of machines filling a bucket, and where its claims and
// reports live in that bucket, so a later launch never mistakes an earlier one's for its own.

export class FillJob {
  /**
   * A fill job `jobId` (letters, digits, - and _: the launch time in base 36 by default)
   * under `prefix`: claims at fill-jobs/<job>/claims/slice-<n>.json, reports at
   * fill-jobs/<job>/reports/slice-<n>.json (and .progress.json while it works), each
   * machine's whole log at fill-jobs/<job>/logs/slice-<n>.log (saved before it ends, since
   * the machine and its disk go when it is destroyed), and each
   * slice's machine writes its index pages as writer <job>-<n>, so no two machines of any
   * two jobs share a writer name (a writer's pages are its own).
   */
  constructor({ prefix = '', jobId = FillJob.newId() }) {
    if (!/^[A-Za-z0-9_-]+$/.test(jobId)) throw new Error(`a fill job id is letters, digits, _ and -, not ${JSON.stringify(jobId)}`);
    Object.assign(this, { prefix, jobId });
  }

  static FOLDER = 'fill-jobs/';

  /**
   * The layout launchers used before jobs had folders (claims/slice-<n>.json,
   * fill-reports/fill-<n>.json, writer fill-<n>), for a machine given no job by an older
   * launcher: it then reports where that launcher looks.
   */
  static legacy(prefix = '') {
    const job = new FillJob({ prefix, jobId: 'legacy' });
    return Object.assign(job, {
      claimKey: (slice) => `${prefix}claims/slice-${slice}.json`,
      reportKey: (slice) => `${prefix}fill-reports/fill-${slice}.json`,
      progressKey: (slice) => `${prefix}fill-reports/fill-${slice}.progress.json`,
      logKey: (slice) => `${prefix}fill-reports/fill-${slice}.log`,
      writerFor: (slice) => `fill-${slice}`,
    });
  }

  /** An id from the time: sortable, and new for each launch. */
  static newId(now = Date.now()) {
    return now.toString(36);
  }

  get folder() {
    return `${this.prefix}${FillJob.FOLDER}${this.jobId}/`;
  }

  /** Where the launcher saves which offer each rented machine is (instance id -> offer facts), to learn per-host rates by. */
  get machinesKey() {
    return `${this.folder}machines.json`;
  }

  /** Where the launcher leaves the nodes it found (KnownPeers), for its machines to start from. */
  get peersKey() {
    return `${this.folder}peers.json`;
  }

  /** Where machines save their upload measurements (FillMachineScript.uploadBench), one file each. */
  get uploadBenchFolder() {
    return `${this.folder}upload-bench/`;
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

  logKey(slice) {
    return `${this.folder}logs/slice-${slice}.log`;
  }

  writerFor(slice) {
    return `${this.jobId}-${slice}`;
  }
}
