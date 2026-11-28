// src/threshold/protocol-driver.js — runs one party's side of a step-by-step protocol over a
// transport, until it gives its output.

export class ProtocolDriver {
  /**
   * A protocol, as each party runs it, is a state machine (the shape the round-based
   * library gives cggmp21's protocols, and any other can take): `proceed()` answers
   * { send: { to, payload } } (a message to send, then proceed again), { wait: true }
   * (it needs a message first), { output } (finished) or { error }; `receive({ from,
   * payload })` hands it a message. The driver keeps messages that arrive before they
   * are wanted, and fails after `timeoutMs` without one (a party gone, or a lost message),
   * or as soon as `signal` (an AbortSignal) aborts, with its reason: another party
   * refusing, say, so nobody waits out the timeout.
   */
  constructor({ machine, transport, timeoutMs = 60_000, signal = null }) {
    Object.assign(this, { machine, transport, timeoutMs, signal });
    this.inbox = [];
    this.wake = null; // resolves the wait for a message, while one is waited for
    transport.onMessage((message) => {
      this.inbox.push(message);
      this.wake?.();
    });
  }

  /** Runs `machine` to its output (see the constructor); the usual way in. */
  static run(options) {
    return new ProtocolDriver(options).output();
  }

  async output() {
    const onAbort = () => this.wake?.();
    this.signal?.addEventListener('abort', onAbort);
    try {
      for (;;) {
        this.signal?.throwIfAborted();
        const step = this.machine.proceed();
        if (step.error) throw new Error(`threshold protocol failed: ${step.error}`);
        if ('output' in step) return step.output;
        if (step.send) this.transport.send(step.send);
        else this.machine.receive(await this.nextMessage());
      }
    } finally {
      this.signal?.removeEventListener('abort', onAbort);
    }
  }

  async nextMessage() {
    while (!this.inbox.length) {
      let timer;
      const arrived = await new Promise((resolve) => {
        this.wake = () => resolve(true);
        timer = setTimeout(() => resolve(false), this.timeoutMs);
      });
      clearTimeout(timer); // else a finished run keeps its process alive until the timeout
      this.wake = null;
      this.signal?.throwIfAborted();
      if (!arrived && !this.inbox.length) throw new Error(`threshold protocol stalled: no message for ${this.timeoutMs / 1000} s`);
    }
    return this.inbox.shift();
  }
}
