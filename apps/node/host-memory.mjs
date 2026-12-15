// apps/node/host-memory.mjs — HostMemory: free and total memory as this process may use it,
// which in a container is its control group's limit, not the machine's.
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

export class HostMemory {
  /**
   * Memory this process may use. os.freemem() and os.totalmem() describe the whole machine,
   * but a container (Vast.ai's, Docker's) is held to its control group's limit: an "8 GB"
   * offer showed 15.5 GiB total, sized its caches and saves from that, and was killed for
   * running out (status 137, Dec 15). A control group ("cgroup", the kernel's way of fencing
   * a group of processes' resources) states its limit and use in files: v2 memory.max and
   * memory.current; v1 memory.limit_in_bytes and memory.usage_in_bytes.
   * `read(path)` answers a file's text or null (injected in tests).
   */
  constructor({ read = HostMemory.readText, machineFree = freemem, machineTotal = totalmem } = {}) {
    Object.assign(this, { read, machineFree, machineTotal });
  }

  static readText(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  }

  /** The control group's { limit, used } in bytes, or null when there is none or no limit. */
  get group() {
    const number = (path) => {
      const text = this.read(path)?.trim();
      return text && /^\d+$/.test(text) ? Number(text) : null;
    };
    const limit = number('/sys/fs/cgroup/memory.max') ?? number('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    const used = number('/sys/fs/cgroup/memory.current') ?? number('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    // v1 says "no limit" with a huge number; anything past the machine's memory is no limit here.
    if (limit === null || used === null || limit >= this.machineTotal()) return null;
    return { limit, used };
  }

  /** Bytes free to this process: the less of the machine's free memory and what its group has left. */
  free() {
    const group = this.group;
    return group ? Math.max(0, Math.min(this.machineFree(), group.limit - group.used)) : this.machineFree();
  }

  /** Bytes in all: the group's limit when there is one, else the machine's. */
  total() {
    return this.group?.limit ?? this.machineTotal();
  }

  static shared = new HostMemory();
}
