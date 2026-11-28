// src/threshold/protocol-driver.js — runs one party's side of a step-by-step protocol over a
// transport, until it gives its output.

export class ProtocolDriver {
  /**
   * A protocol, as each party runs it, is a state machine (the shape the round-based
   * library gives cggmp21's protocols, and any other can take): `proceed()` answers
   * { send: { to, payload } } (a message to send, then proceed again), { wait: true }
   * (it needs a message first), { output } (finished) or { error }; `receive({ from,
   * payload })` hands it a message. The driver keeps messages that arrive before they
   * are wanted, and fails after `timeoutMs` without one (a party gone, or a lost message).
   */
  static async run({ machine, transport, timeoutMs = 60_000 }) {
    const inbox = [];
    let wake = null;
    transport.onMessage((message) => {
      inbox.push(message);
      wake?.();
    });
    for (;;) {
      const step = machine.proceed();
      if (step.error) throw new Error(`threshold protocol failed: ${step.error}`);
      if ('output' in step) return step.output;
      if (step.send) {
        transport.send(step.send);
        continue;
      }
      while (!inbox.length) {
        let timer;
        const arrived = await new Promise((resolve) => {
          wake = () => resolve(true);
          timer = setTimeout(() => resolve(false), timeoutMs);
        });
        clearTimeout(timer); // else a finished run keeps its process alive until the timeout
        wake = null;
        if (!arrived && !inbox.length) throw new Error(`threshold protocol stalled: no message for ${timeoutMs / 1000} s`);
      }
      machine.receive(inbox.shift());
    }
  }
}
