// apps/node/host-cpu.mjs — HostCpu: how many cores this process may use, which in a container is
// its control group's CPU quota, not the cores it can see.
import { availableParallelism } from 'node:os';
import { HostMemory } from './host-memory.mjs';

export class HostCpu {
  /**
   * Cores this process may use. availableParallelism() counts the cores the process may be
   * scheduled on, but a container is often given a share of a big machine by a quota
   * instead: a Vast.ai machine sold as 10.7 cores saw 64, and packed on 64 threads (Dec 29).
   * A control group (the kernel's way of fencing a group of processes' resources) states
   * the quota as CPU time per period: v2 cpu.max ("200000 100000", or "max 100000" for none);
   * v1 cpu.cfs_quota_us (-1 for none) over cpu.cfs_period_us. Quota over period is cores.
   * `read(path)` answers a file's text or null (injected in tests).
   */
  constructor({ read = HostMemory.readText, visible = availableParallelism } = {}) {
    Object.assign(this, { read, visibleCores: visible });
  }

  /** The quota in cores (fractional, e.g. 10.67), or null when there is none. */
  get quotaCores() {
    const v2 = this.read('/sys/fs/cgroup/cpu.max')?.trim().split(/\s+/);
    if (v2 && /^\d+$/.test(v2[0]) && /^\d+$/.test(v2[1] ?? '')) return Number(v2[0]) / Number(v2[1]);
    const quota = Number(this.read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us')?.trim());
    const period = Number(this.read('/sys/fs/cgroup/cpu/cpu.cfs_period_us')?.trim());
    return quota > 0 && period > 0 ? quota / period : null;
  }

  /** Cores visible to the process. */
  visible() {
    return this.visibleCores();
  }

  /** Cores it may use: the visible ones, or fewer under a quota (rounded up: a fraction of a core still runs a thread part of the time). */
  usable() {
    const quota = this.quotaCores;
    return quota === null ? this.visible() : Math.max(1, Math.min(this.visible(), Math.ceil(quota)));
  }

  /** "64 cores" or "10.7 of 64 cores (quota)", for reports. */
  summary() {
    const quota = this.quotaCores;
    return quota === null || quota >= this.visible() ? `${this.visible()} cores` : `${quota.toFixed(1)} of ${this.visible()} cores (quota)`;
  }

  static shared = new HostCpu();
}
