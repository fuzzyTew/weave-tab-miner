// test/s3-client-retry.test.mjs — S3Client never hangs and rides out a busy service: a request
// with no answer fails within its timeout, naming the wait; a 503 is tried again and then
// succeeds; a 403 is not tried again; a refused connection stays a TypeError (how a missing
// CORS rule shows in a browser). Time is scaled down: 50 ms timeouts, 1 ms between tries.
// Run: node test/s3-client-retry.test.mjs
import { S3Client } from '../src/storage/s3-client.js';
import { TestCase } from './test-case.mjs';

class S3ClientRetryTest extends TestCase {
  static client(fetchImpl) {
    return new S3Client({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'r', accessKeyId: 'id', secretAccessKey: 'secret', fetchImpl, timeoutMs: 50, retryDelayMs: 1 });
  }

  async run() {
    let calls = 0;
    // Node does not wait on AbortSignal.timeout's timer, so the stand-in keeps a timer of its own until aborted, as a real socket would.
    const hanging = S3ClientRetryTest.client((url, { signal }) => {
      calls++;
      const held = setTimeout(() => {}, 10_000);
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => { clearTimeout(held); reject(signal.reason); }));
    });
    const started = performance.now();
    const silent = await hanging.get('k').then(() => 'answered', (error) => error.message);
    this.report('a request with no answer fails within its timeouts, naming the wait', /no answer within 0.05 s/.test(silent) && calls === 3 && performance.now() - started < 1000, `${silent} (${calls} tries)`);

    calls = 0;
    const busy = S3ClientRetryTest.client(async () => (++calls < 3 ? new Response('SlowDown', { status: 503 }) : new Response(new Uint8Array([7]), { status: 200 })));
    const bytes = await busy.get('k');
    this.report('a busy service (503) is tried again until it answers', bytes?.[0] === 7 && calls === 3);

    calls = 0;
    const refused = S3ClientRetryTest.client(async () => { calls++; return new Response('InvalidAccessKeyId', { status: 403 }); });
    const denied = await refused.get('k').then(() => 'answered', (error) => error.message);
    this.report('a refusal (403) is not tried again', calls === 1 && /403 InvalidAccessKeyId/.test(denied), denied);

    const capped = S3ClientRetryTest.client(async () => new Response('<Error><Code>AccessDenied</Code><Message>Cannot download file, download bandwidth or transaction (Class B) cap exceeded.</Message></Error>', { status: 403 }));
    const capError = await capped.get('k').catch((caught) => caught);
    this.report('a provider\'s daily cap refusing is said in plain words, with where to raise it', capError.capExceeded && /Caps & Alerts/.test(capError.message));

    const blocked = S3ClientRetryTest.client(async () => { throw new TypeError('Failed to fetch'); });
    const error = await blocked.get('k').catch((caught) => caught);
    this.report('a connection the browser refused stays a TypeError, with every try named', error instanceof TypeError && /after 3 tries/.test(error.message), error.message);
    // B2's two caps read differently: the storage cap stops uploads until files go, the daily caps stop downloads until tomorrow.
    const storage = S3Client.capHint(403, '<Code>AccessDenied</Code><Message>Cannot upload files, storage cap exceeded. See the Caps &amp; Alerts page to increase your cap.</Message>');
    const daily = S3Client.capHint(403, '<Code>download_cap_exceeded</Code><Message>Cannot download file, download bandwidth or transaction (Class B) cap exceeded.</Message>');
    this.report('a storage cap and a daily cap are told apart', /storage cap is reached/.test(storage) && /daily cap is used up/.test(daily) && S3Client.capHint(500, 'cap exceeded') === '', `${storage} | ${daily}`);
    // An upload gets longer than the bare timeout: here 50 ms plus 4,096 bytes at 64 KiB/s (62.5 ms), so an answer at 90 ms arrives.
    const slowLink = new S3Client({ endpoint: 'https://s3.example.com', bucket: 'b', region: 'r', accessKeyId: 'id', secretAccessKey: 'secret', timeoutMs: 50, retryDelayMs: 1, attempts: 1,
      fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(null, { status: 200 })), 90);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); });
      }) });
    const uploaded = await slowLink.put('k', new Uint8Array(4096)).then(() => 'stored', (error) => error.message);
    const smallGet = await slowLink.get('k').then(() => 'answered', (error) => error.message);
    this.report('an upload gets time for its size; a bodiless request keeps the bare timeout', uploaded === 'stored' && /no answer within/.test(smallGet), `${uploaded}; ${smallGet}`);
    this.finish();
  }
}

await new S3ClientRetryTest().run();
