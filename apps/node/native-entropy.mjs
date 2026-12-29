// apps/node/native-entropy.mjs — replica 2.9 entropies from the native packer
// (native/weave-entropy), for a fill machine: one shared RandomX dataset with JIT for all cores.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { HostMemory } from './host-memory.mjs';

export class NativeEntropyHost {
  /**
   * A RandomX host for RandomxSquaredEntropySource (entropy(key) → 8 MiB, `parallelism`)
   * that asks a weave-entropy process over its pipes: requests are an id, a key length and
   * the key; answers an id, a length and the entropy, in the order they finish. Its
   * entropies are Arweave's own code's (rsp_fused_entropy), checked byte for byte against
   * the WebAssembly packer's (test/native-entropy.test.mjs).
   *
   * Full memory (a 2 GiB dataset shared by every thread, built once in seconds) when the
   * machine has `fullMemoryBytes` free, else light (the 512 MiB cache, several times
   * slower per entropy, still shared): the limit comes from the host, not a setting.
   */
  constructor({ child, threads, mode }) {
    Object.assign(this, { child, parallelism: threads, mode });
    this.waiting = new Map(); // request id -> { resolve, reject }
    this.nextId = 1;
    this.buffered = [];
    this.bufferedBytes = 0;
    this.stderrTail = '';
    this.stderrPartial = ''; // a line not yet ended
    this.counts = { made: 0, reused: 0, joined: 0, makingMs: 0 }; // what the process says it computed, served from its cache, waited for, and the thread time computing
    child.stdout.on('data', (data) => this.received(data));
    child.on('exit', (code, signal) => this.failAll(new Error(`weave-entropy ended (${signal ?? `exit ${code}`}): ${this.stderrTail.trim().split('\n').at(-1) ?? ''}`)));
  }

  /** Where the build puts it (native/weave-entropy/build/weave-entropy). */
  static DEFAULT_BINARY = new URL('../../native/weave-entropy/build/weave-entropy', import.meta.url).pathname;

  // A 2 GiB dataset, a little over, and room for each thread's eight 2 MiB scratchpads and answers in flight.
  static FULL_MEMORY_BYTES = 2.5 * 2 ** 30;

  /**
   * Threads for --pack-threads `option` on a machine of `cores` (what the system reports:
   * usually hyperthreads already): "auto" is one a core; "1.5x" is a multiple of the cores,
   * to measure whether more threads than cores pack faster (RandomX waits on memory, so a
   * thread past the cores can still help); a bare number is that many.
   */
  static threadsFor(option, cores) {
    // `cores` may be HostCpu.usable() (a quota's share) or the visible cores, as the caller decides.
    const multiple = /^(\d+(?:\.\d+)?)x$/.exec(String(option));
    const threads = option === 'auto' ? cores : multiple ? Math.round(Number(multiple[1]) * cores) : Number(option);
    if (!(Number.isInteger(threads) && threads >= 1)) throw new Error(`--pack-threads is auto, a multiple of the cores such as 1.5x, or a number, not ${option}`);
    return threads;
  }

  static available(binary = NativeEntropyHost.DEFAULT_BINARY) {
    return existsSync(binary);
  }

  /** Starts the process; resolves once it says it is ready, or rejects with what it said. */
  static start({ binary = NativeEntropyHost.DEFAULT_BINARY, threads, fullMemory = HostMemory.shared.free() > NativeEntropyHost.FULL_MEMORY_BYTES, cacheEntries = 64, log = () => {} }) {
    const args = ['--threads', String(threads), '--cache-entries', String(cacheEntries), ...(fullMemory ? [] : ['--light'])];
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const host = new NativeEntropyHost({ child, threads, mode: fullMemory ? 'full memory' : 'light' });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => reject(new Error(`weave-entropy ended before it was ready (${signal ?? `exit ${code}`}): ${host.stderrTail.trim()}`)));
      child.stderr.on('data', (data) => {
        for (const line of host.stderrLines(data)) {
          if (host.counted(line)) continue;
          host.stderrTail = (host.stderrTail + line + '\n').slice(-2000);
          log(`weave-entropy: ${line}`);
          if (/^ready/.test(line)) resolve(host);
        }
      });
    });
  }

  /**
   * Measures which number of entropies in flight makes them fastest, among `candidates`,
   * and keeps the best as `parallelism` (how many the packer asks for at once; threads with
   * nothing asked stay idle). Each candidate is timed twice, in the order A B B A so a
   * steady drift (a dataset settling into memory, a neighbour's load) falls on both alike,
   * on `perRound` entropies of fresh random keys, after a warm-up. Only the slice of each
   * entropy a chunk would need crosses the pipe, as in packing. Answers
   * { chosen, perSecond: { candidate: entropies a second } } for reports. A quota-limited
   * container (10.7 of 64 cores, Dec 29) is where this matters: whether threads past the
   * quota help is measured on the machine, not assumed.
   */
  async tuneParallelism(candidates, { perRound = 2 * Math.max(...candidates), random = (bytes) => crypto.getRandomValues(new Uint8Array(bytes)) } = {}) {
    const timeRound = async (inFlight) => {
      let next = 0;
      const startedAt = performance.now();
      await Promise.all(Array.from({ length: inFlight }, async () => {
        while (next++ < perRound) await this.entropySlices(random(32), [0], 8);
      }));
      return perRound / ((performance.now() - startedAt) / 1000);
    };
    const distinct = [...new Set(candidates)];
    if (distinct.length < 2) return { chosen: distinct[0], perSecond: {} };
    await timeRound(Math.max(...distinct)); // warm-up: JIT, first pages of the dataset
    const order = [...distinct, ...[...distinct].reverse()];
    const rates = new Map(distinct.map((candidate) => [candidate, []]));
    for (const candidate of order) rates.get(candidate).push(await timeRound(candidate));
    const perSecond = Object.fromEntries([...rates].map(([candidate, measured]) => [candidate, Math.round(measured.reduce((sum, rate) => sum + rate, 0) / measured.length)]));
    const chosen = distinct.reduce((best, candidate) => (perSecond[candidate] > perSecond[best] ? candidate : best));
    this.parallelism = chosen;
    return { chosen, perSecond };
  }

  /** The whole lines in a piece of the process's error output (a line can end in a later piece). */
  stderrLines(data) {
    const lines = (this.stderrPartial + data).split('\n');
    this.stderrPartial = lines.pop();
    return lines.filter(Boolean);
  }

  /** Takes a "counts: made N reused N joined N making_ms N" line into `counts`; false for any other line. */
  counted(line) {
    const found = /^counts: made (\d+) reused (\d+) joined (\d+)(?: making_ms (\d+))?$/.exec(line);
    if (!found) return false;
    // Threads write these lines at once, so one can arrive after a later one: each count only grows.
    this.counts = { made: Math.max(this.counts.made, Number(found[1])), reused: Math.max(this.counts.reused, Number(found[2])), joined: Math.max(this.counts.joined, Number(found[3])), makingMs: Math.max(this.counts.makingMs, Number(found[4] ?? 0)) };
    return true;
  }

  /** The whole entropy for `key` (8 MiB). */
  entropy(key) {
    return this.ask(key, [], 0);
  }

  /**
   * Only `length` bytes at each of `starts` of the entropy for `key`, joined: what packing
   * needs of an entropy (an 8 KiB slice a chunk). The process keeps entropies itself, so
   * the pipe carries a fraction of each; whole 8 MiB entropies through it took most of a
   * fill's packing time (30 GB in 160 s, Dec 8).
   */
  entropySlices(key, starts, length) {
    return this.ask(key, starts, length);
  }

  ask(key, starts, length) {
    if (key.length > 255) return Promise.reject(new Error('an entropy key longer than 255 bytes'));
    const id = this.nextId++ >>> 0;
    const request = Buffer.alloc(5 + key.length + 8 + 4 * starts.length);
    request.writeUInt32LE(id, 0);
    request[4] = key.length;
    request.set(key, 5);
    let offset = 5 + key.length;
    request.writeUInt32LE(starts.length, offset);
    request.writeUInt32LE(length, offset + 4);
    offset += 8;
    for (const start of starts) {
      request.writeUInt32LE(start, offset);
      offset += 4;
    }
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.child.stdin.write(request);
    });
  }

  /** Collects answers from the pipe: each an 8-byte header (id, length) and then `length` bytes. */
  received(data) {
    this.buffered.push(data);
    this.bufferedBytes += data.length;
    for (;;) {
      if (this.bufferedBytes < 8) return;
      const head = this.peek(8);
      const id = head.readUInt32LE(0);
      const length = head.readUInt32LE(4);
      if (this.bufferedBytes < 8 + length) return;
      const whole = this.take(8 + length);
      const waiter = this.waiting.get(id);
      this.waiting.delete(id);
      if (!waiter) continue;
      if (length === 0) waiter.reject(new Error(`weave-entropy could not make entropy ${id}`));
      else waiter.resolve(new Uint8Array(whole.buffer, whole.byteOffset + 8, length));
    }
  }

  peek(count) {
    return this.buffered[0].length >= count ? this.buffered[0] : Buffer.concat(this.buffered).subarray(0, count);
  }

  take(count) {
    const joined = this.buffered.length === 1 ? this.buffered[0] : Buffer.concat(this.buffered);
    // A copy, so the rest of the pipe's buffer can go; in its own memory (not Node's shared pool), so the slices after the
    // 8-byte header start on a word boundary and ChunkPacker.xorInto takes them four bytes at a time.
    const taken = Buffer.allocUnsafeSlow(count);
    joined.copy(taken, 0, 0, count);
    const rest = joined.subarray(count);
    this.buffered = rest.length ? [rest] : [];
    this.bufferedBytes = rest.length;
    return taken;
  }

  failAll(error) {
    for (const { reject } of this.waiting.values()) reject(error);
    this.waiting.clear();
  }

  close() {
    this.child.stdin.end();
  }
}

export class EntropyHostWithFallback {
  /**
   * The native host when it starts, else `fallback()` (the WebAssembly pool), chosen on the
   * first entropy asked for, so the miner's constructor need not wait. `parallelism` is the
   * native thread count until the choice is made, then the chosen host's. Says which it
   * chose, and why the native one did not start, through `log`.
   */
  constructor({ start, fallback, threads, log = () => {} }) {
    Object.assign(this, { parallelism: threads, log });
    this.chosen = start().then((host) => {
      log(`packing with native RandomX: ${host.parallelism} thread(s), ${host.mode}`);
      return host;
    }, (error) => {
      log(`native packing did not start (${error.message.split('\n')[0]}); packing in WebAssembly instead`);
      return fallback();
    }).then((host) => {
      this.parallelism = host.parallelism;
      this.host = host;
      return host;
    });
  }

  async entropy(key) {
    return (await this.chosen).entropy(key);
  }

  /** Slices from the native host; from a whole entropy when the WebAssembly pool was chosen. */
  async entropySlices(key, starts, length) {
    const host = await this.chosen;
    if (host.entropySlices) return host.entropySlices(key, starts, length);
    const entropy = await host.entropy(key);
    const joined = new Uint8Array(starts.length * length);
    starts.forEach((start, index) => joined.set(entropy.subarray(start, start + length), index * length));
    return joined;
  }
}
