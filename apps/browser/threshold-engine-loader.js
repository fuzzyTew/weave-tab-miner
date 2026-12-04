// apps/browser/threshold-engine-loader.js — fetches the threshold engine (vendor/threshold-
// cggmp24, 3.2 MB of WebAssembly) only when this tab takes part in a pool key, and runs its
// slow work (primes, key making, signing rounds) in workers so the page stays responsive.
import { Cggmp24Engine } from '../../src/threshold/cggmp24-engine.js';
import { WorkerSessionHost } from '../../src/threshold/session-hosts.js';

export class ThresholdEngineLoader {
  /**
   * The engine's files sit beside the published page, under engine/ (the site build copies
   * them there). A page opened from disk has no such folder, so it fetches them from the
   * published site, which serves them to any page (GitHub Pages sends
   * Access-Control-Allow-Origin: *). `?engine=<url>` in the page's address points
   * elsewhere (tests serve them from the repository).
   */
  static PUBLISHED_BASE = 'https://fuzzytew.github.io/weave-tab-miner/engine/';
  static GLUE = 'threshold-cggmp24.js';
  static WASM = 'threshold-cggmp24_bg.wasm';

  constructor({ baseUrl = ThresholdEngineLoader.defaultBase() } = {}) {
    this.baseUrl = baseUrl;
    this.loading = null;
  }

  static defaultBase() {
    const asked = new URLSearchParams(location.search).get('engine');
    if (asked) return new URL(asked, location.href).href;
    return location.protocol === 'file:' ? ThresholdEngineLoader.PUBLISHED_BASE : new URL('engine/', location.href).href;
  }

  /**
   * The engine, loaded once: on this thread for the quick calls, with its protocol
   * sessions (key making and signing rounds) in a worker of their own.
   */
  engine() {
    this.loading ??= (async () => {
      const glue = await import(new URL(ThresholdEngineLoader.GLUE, this.baseUrl).href);
      const response = await fetch(new URL(ThresholdEngineLoader.WASM, this.baseUrl));
      if (!response.ok) throw new Error(`the threshold engine could not be fetched from ${this.baseUrl}: HTTP ${response.status}`);
      return Cggmp24Engine.fromModule(glue, new Uint8Array(await response.arrayBuffer()), { sessions: this.sessionHost() });
    })();
    this.loading.catch(() => { this.loading = null; }); // a later call tries again
    return this.loading;
  }

  /**
   * A WorkerSessionHost over a new worker that loads the engine itself, from the same place
   * (the browser's cache usually answers its fetch). The worker's code is
   * WorkerSessionHost.workerMain's own text, since the single-file page serves no library
   * files to import.
   */
  sessionHost() {
    const glueUrl = new URL(ThresholdEngineLoader.GLUE, this.baseUrl).href;
    const wasmUrl = new URL(ThresholdEngineLoader.WASM, this.baseUrl).href;
    const source = `
      const workerMain = ${String(WorkerSessionHost.workerMain)};
      workerMain((async () => {
        const glue = await import(${JSON.stringify(glueUrl)});
        const response = await fetch(${JSON.stringify(wasmUrl)});
        if (!response.ok) throw new Error('the threshold engine could not be fetched: HTTP ' + response.status);
        glue.initSync({ module: new Uint8Array(await response.arrayBuffer()) });
        return glue;
      })(), self);
    `;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url, { type: 'module' });
    URL.revokeObjectURL(url);
    return new WorkerSessionHost({ worker });
  }

  /**
   * Makes this member's primes (a few minutes of one core) in a worker of its own, so
   * key making and signing are not held up behind them, and resolves them as the
   * engine's JSON text.
   */
  async makePrimes() {
    const host = this.sessionHost();
    try {
      return await host.call('generatePrimes', []);
    } finally {
      host.terminate();
    }
  }
}
