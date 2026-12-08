// apps/node/native-entropy.mjs — replica 2.9 entropies from the native packer
// (native/weave-entropy), for a fill machine: one shared RandomX dataset with JIT for all cores.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { freemem } from 'node:os';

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
    child.stdout.on('data', (data) => this.received(data));
    child.on('exit', (code, signal) => this.failAll(new Error(`weave-entropy ended (${signal ?? `exit ${code}`}): ${this.stderrTail.trim().split('\n').at(-1) ?? ''}`)));
  }

  /** Where the build puts it (native/weave-entropy/build/weave-entropy). */
  static DEFAULT_BINARY = new URL('../../native/weave-entropy/build/weave-entropy', import.meta.url).pathname;

  // A 2 GiB dataset, a little over, and room for each thread's eight 2 MiB scratchpads and answers in flight.
  static FULL_MEMORY_BYTES = 2.5 * 2 ** 30;

  static available(binary = NativeEntropyHost.DEFAULT_BINARY) {
    return existsSync(binary);
  }

  /** Starts the process; resolves once it says it is ready, or rejects with what it said. */
  static start({ binary = NativeEntropyHost.DEFAULT_BINARY, threads, fullMemory = freemem() > NativeEntropyHost.FULL_MEMORY_BYTES, log = () => {} }) {
    const args = ['--threads', String(threads), ...(fullMemory ? [] : ['--light'])];
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const host = new NativeEntropyHost({ child, threads, mode: fullMemory ? 'full memory' : 'light' });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => reject(new Error(`weave-entropy ended before it was ready (${signal ?? `exit ${code}`}): ${host.stderrTail.trim()}`)));
      child.stderr.on('data', (data) => {
        host.stderrTail = (host.stderrTail + data).slice(-2000);
        for (const line of String(data).split('\n').filter(Boolean)) log(`weave-entropy: ${line}`);
        if (/^ready/m.test(String(data))) resolve(host);
      });
    });
  }

  entropy(key) {
    if (key.length > 255) return Promise.reject(new Error('an entropy key longer than 255 bytes'));
    const id = this.nextId++ >>> 0;
    const request = Buffer.alloc(5 + key.length);
    request.writeUInt32LE(id, 0);
    request[4] = key.length;
    request.set(key, 5);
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
    const taken = Buffer.from(joined.subarray(0, count)); // a copy, so the rest of the pipe's buffer can go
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
}
