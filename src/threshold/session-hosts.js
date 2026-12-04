// src/threshold/session-hosts.js — where the threshold engine's protocol sessions run: on this
// thread, or in a worker so a page stays responsive through seconds-long proofs.

export class LocalSessionHost {
  /**
   * Runs sessions on this thread, straight from the engine's `bindings` (the WebAssembly
   * module's exports). A session host gives `machine(kind, args)`, a ProtocolDriver machine
   * over a new `bindings.ThresholdSession[kind](...args)`, and `call(name, args)`, the
   * result of `bindings[name](...args)`; both resolve, so a host may answer from elsewhere.
   */
  constructor(bindings) {
    this.bindings = bindings;
  }

  async machine(kind, args) {
    const session = this.bindings.ThresholdSession[kind](...args);
    return {
      proceed: () => JSON.parse(session.proceed()),
      receive: ({ from, payload }) => session.receive(from, JSON.stringify(payload)),
    };
  }

  async call(name, args) {
    return this.bindings[name](...args);
  }
}

export class WorkerSessionHost {
  /**
   * Runs sessions in `worker` (a Web Worker, or anything with postMessage, a settable
   * onmessage and onerror, and terminate), which runs WorkerSessionHost.workerMain over the
   * engine's bindings. Each request gets one reply, in order. A worker that fails fails
   * every request still out, with its reason.
   */
  constructor({ worker }) {
    this.worker = worker;
    this.pending = new Map(); // request id -> { resolve, reject }
    this.nextId = 1;
    worker.onmessage = ({ data }) => {
      const waiting = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.error !== undefined) waiting?.reject(new Error(data.error));
      else waiting?.resolve(data.value);
    };
    worker.onerror = (event) => this.failAll(new Error(`the threshold worker failed: ${event.message || 'no reason given'}`));
  }

  request(message) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...message });
    });
  }

  failAll(error) {
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
  }

  async machine(kind, args) {
    const session = await this.request({ op: 'open', kind, args });
    return {
      proceed: () => this.request({ op: 'proceed', session }),
      receive: ({ from, payload }) => this.request({ op: 'receive', session, from, payload: JSON.stringify(payload) }),
    };
  }

  call(name, args) {
    return this.request({ op: 'call', name, args });
  }

  terminate() {
    this.failAll(new Error('the threshold worker was stopped'));
    return this.worker.terminate();
  }

  /**
   * The worker's side: answers WorkerSessionHost's requests on `port` (the worker's
   * `self`) with the bindings `bindingsPromise` resolves to. Self-contained, so a page can
   * put its source text into a worker of its own (`String(WorkerSessionHost.workerMain)`)
   * where the library's files are not served. A session is dropped once it gives its
   * output or an error.
   */
  static workerMain = function workerMain(bindingsPromise, port) {
    const sessions = new Map(); // session id -> ThresholdSession
    let nextSession = 1;
    const answer = (bindings, data) => {
      if (data.op === 'open') {
        sessions.set(nextSession, bindings.ThresholdSession[data.kind](...data.args));
        return nextSession++;
      }
      if (data.op === 'call') return bindings[data.name](...data.args);
      const session = sessions.get(data.session);
      if (!session) throw new Error(`no threshold session ${data.session}`);
      if (data.op === 'receive') return session.receive(data.from, data.payload);
      const step = JSON.parse(session.proceed());
      if ('output' in step || step.error) {
        sessions.delete(data.session);
        session.free?.();
      }
      return step;
    };
    // Set at once, before the bindings load, so no early request is missed; each waits for them.
    port.onmessage = async ({ data }) => {
      try {
        port.postMessage({ id: data.id, value: answer(await bindingsPromise, data) });
      } catch (error) {
        port.postMessage({ id: data.id, error: error?.message ?? String(error) });
      }
    };
  };
}
