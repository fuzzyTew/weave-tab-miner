// src/threshold/protocol-driver.js — runs one party's side of a step-by-step protocol over a
// transport, until it gives its output.

export class ProtocolDriver {
  /**
   * A protocol, as each party runs it, is a state machine (the shape the round-based
   * library gives cggmp21's protocols, and any other can take): `proceed()` answers
   * { send: { to, payload } } (a message to send, then proceed again), { wait: true }
   * (it needs a message first), { output } (finished) or { error }; `receive({ from,
   * payload })` hands it a message. Either may return a promise (a machine run in a
   * worker, WorkerSessionHost), which the driver awaits. The driver keeps messages that arrive before they
   * are wanted, and fails after `timeoutMs` without one (a party gone, or a lost message),
   * or as soon as `signal` (an AbortSignal) aborts, with its reason: another party
   * refusing, say, so nobody waits out the timeout.
   *
   * A machine may also answer { yield: true }: a pause inside a long computation (cggmp24
   * pauses after each signer's proof, every half second or so). There the driver rests so
   * the protocol takes at most `dutyCycle` of one core: after work that took w, it waits
   * w × (1 − dutyCycle) / dutyCycle. 1 never rests; a quarter leaves a device as usable as
   * normal while presigning runs over minutes (in a page, in a worker, since each slice of
   * work still blocks the thread it runs on).
   */
  constructor({ machine, transport, timeoutMs = 60_000, signal = null, dutyCycle = 1 }) {
    Object.assign(this, { machine, transport, timeoutMs, signal, dutyCycle });
    this.workMs = 0; // work since the last rest
    this.inbox = [];
    this.wake = null; // resolves the wait for a message, while one is waited for
    // What went each way, for the error when a run stalls: which party fell silent, and after how many messages.
    this.sent = 0;
    this.receivedFrom = {};
    transport.onMessage((message) => {
      this.receivedFrom[message.from] = (this.receivedFrom[message.from] ?? 0) + 1;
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
        const started = performance.now();
        const step = await this.machine.proceed();
        this.workMs += performance.now() - started;
        if (step.error) throw new Error(`threshold protocol failed: ${step.error}`);
        if ('output' in step) return step.output;
        if (step.yield) await this.rest();
        else if (step.send) {
          this.sent++;
          this.transport.send(step.send);
        }
        else await this.machine.receive(await this.nextMessage());
      }
    } finally {
      this.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Waits so the work since the last rest stays within dutyCycle of the time. */
  async rest() {
    if (this.dutyCycle < 1) await new Promise((resolve) => setTimeout(resolve, this.workMs * (1 - this.dutyCycle) / this.dutyCycle));
    this.workMs = 0;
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
      if (!arrived && !this.inbox.length) throw new Error(`threshold protocol stalled: no message for ${this.timeoutMs / 1000} s (this party sent ${this.sent}; received ${JSON.stringify(this.receivedFrom)} by sender)`);
    }
    return this.inbox.shift();
  }
}
