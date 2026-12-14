// test/bytes-base64.test.mjs — Bytes.fromBase64Url gives the same bytes through the host's
// decoder (Node's Buffer here) and through plain JavaScript (atob), padding or not.
// Run: node test/bytes-base64.test.mjs
import { Bytes } from '../src/core/bytes.js';
import { TestCase } from './test-case.mjs';

class BytesBase64Test extends TestCase {
  run() {
    const samples = ['', 'AQ', 'AQI', 'AQID', '-_8', '__-_', Bytes.toBase64Url(Uint8Array.from({ length: 1000 }, (_, index) => index * 7))];
    const viaHost = samples.map((text) => Array.from(Bytes.fromBase64Url(text)).join());
    const buffer = globalThis.Buffer;
    globalThis.Buffer = undefined; // plain JavaScript's path
    let viaPlain;
    try {
      viaPlain = samples.map((text) => Array.from(Bytes.fromBase64Url(text)).join());
    } finally {
      globalThis.Buffer = buffer;
    }
    this.report('the host decoder and plain JavaScript agree', viaHost.every((bytes, index) => bytes === viaPlain[index]));
    this.report('it answers a plain Uint8Array', Object.getPrototypeOf(Bytes.fromBase64Url('AQID')) === Uint8Array.prototype);
    this.report('round trip', Bytes.toBase64Url(Bytes.fromBase64Url(samples.at(-1))) === samples.at(-1));
    this.finish();
  }
}

new BytesBase64Test().run();
