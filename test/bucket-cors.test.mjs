// test/bucket-cors.test.mjs — apps/node/bucket-cors.mjs sets a bucket's CORS rules through the
// S3 API (a local bucket: fake-s3-server.mjs, which checks the Content-MD5 AWS requires): the
// methods the page uses, from any origin by default or from those named.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FakeS3Server } from './fake-s3-server.mjs';
import { TestCase } from './test-case.mjs';

class BucketCorsTest extends TestCase {
  async run() {
    const bucket = new FakeS3Server();
    const endpoint = await bucket.listen();
    const run = (args) => promisify(execFile)(process.execPath, ['apps/node/bucket-cors.mjs', ...args], { env: { ...process.env, WEAVE_S3_ENDPOINT: endpoint, AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret' } });
    try {
      const { stdout } = await run(['weave']);
      const rules = bucket.corsRules ?? '';
      this.report('the rules allow GET, PUT, DELETE and HEAD with the key, from any origin', /<AllowedOrigin>\*<\/AllowedOrigin>/.test(rules) && ['GET', 'PUT', 'DELETE', 'HEAD'].every((method) => rules.includes(`<AllowedMethod>${method}</AllowedMethod>`)) && /<AllowedHeader>authorization<\/AllowedHeader>/.test(rules), stdout.trim());
      await run(['weave', 'https://fuzzytew.github.io']);
      this.report('or from the origins named', /<AllowedOrigin>https:\/\/fuzzytew.github.io<\/AllowedOrigin>/.test(bucket.corsRules) && !/<AllowedOrigin>\*/.test(bucket.corsRules));
      const failed = await promisify(execFile)(process.execPath, ['apps/node/bucket-cors.mjs', 'weave'], { env: { ...process.env, WEAVE_S3_ENDPOINT: '' } }).catch((error) => error);
      this.report('without the settings it says which are missing', /WEAVE_S3_ENDPOINT/.test(failed.stderr ?? ''), (failed.stderr ?? '').trim());
    } finally {
      bucket.close();
    }
    this.finish();
  }
}

await new BucketCorsTest().run();
