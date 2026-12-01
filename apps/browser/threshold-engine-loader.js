// apps/browser/threshold-engine-loader.js — fetches the threshold engine (vendor/threshold-
// cggmp24, 3.2 MB of WebAssembly) only when this tab takes part in a pool key, and makes its
// primes in a worker so the page stays responsive through minutes of work.
import { Cggmp24Engine } from '../../src/threshold/cggmp24-engine.js';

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

  /** The engine on this thread (for key making and signing), loaded once. */
  engine() {
    this.loading ??= (async () => {
      const glue = await import(new URL(ThresholdEngineLoader.GLUE, this.baseUrl).href);
      const response = await fetch(new URL(ThresholdEngineLoader.WASM, this.baseUrl));
      if (!response.ok) throw new Error(`the threshold engine could not be fetched from ${this.baseUrl}: HTTP ${response.status}`);
      return Cggmp24Engine.fromModule(glue, new Uint8Array(await response.arrayBuffer()));
    })();
    this.loading.catch(() => { this.loading = null; }); // a later call tries again
    return this.loading;
  }

  /**
   * Makes this member's primes in a worker of their own (a few minutes of one core), and
   * resolves them as the engine's JSON text. The worker loads the engine itself, from the
   * same place.
   */
  makePrimes() {
    const source = `
      const base = ${JSON.stringify(this.baseUrl)};
      const glue = await import(new URL(${JSON.stringify(ThresholdEngineLoader.GLUE)}, base).href);
      const response = await fetch(new URL(${JSON.stringify(ThresholdEngineLoader.WASM)}, base));
      if (!response.ok) throw new Error('the threshold engine could not be fetched: HTTP ' + response.status);
      glue.initSync({ module: new Uint8Array(await response.arrayBuffer()) });
      postMessage({ primes: glue.generatePrimes() });
    `;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url, { type: 'module' });
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        worker.terminate();
        URL.revokeObjectURL(url);
        resolve(data.primes);
      };
      worker.onerror = (event) => {
        worker.terminate();
        URL.revokeObjectURL(url);
        reject(new Error(`the primes worker failed: ${event.message || 'no reason given'}`));
      };
    });
  }
}
