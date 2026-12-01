// apps/node/bucket-cors.mjs — lets web pages use a bucket: sets its CORS rules (S3
// PutBucketCors, which Backblaze B2, Cloudflare R2, AWS and MinIO take) so the page can read,
// write, list and delete chunks there with a key, as the Node miner does. Run once per
// bucket, from any machine with Node:
//   WEAVE_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com WEAVE_S3_REGION=us-west-004 \
//   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... node apps/node/bucket-cors.mjs <bucket> [origin ...]
// Origins default to every one ("*"): each request still needs the key, which is what
// guards the bucket. Name origins (https://fuzzytew.github.io) to allow only those pages.
import { createHash } from 'node:crypto';
import { S3Client } from '../../src/storage/s3-client.js';

class BucketCors {
  /**
   * The command: one CORS rule allowing the methods and headers the page's S3Client sends
   * (METHODS, HEADERS), from the origins given, or every origin when none are.
   */
  static METHODS = ['GET', 'PUT', 'DELETE', 'HEAD'];
  static HEADERS = ['authorization', 'x-amz-date', 'x-amz-content-sha256', 'content-type', 'range'];

  /** The CORS configuration XML for `origins`. */
  static rules(origins) {
    const rule = [
      ...origins.map((origin) => `<AllowedOrigin>${origin}</AllowedOrigin>`),
      ...BucketCors.METHODS.map((method) => `<AllowedMethod>${method}</AllowedMethod>`),
      ...BucketCors.HEADERS.map((header) => `<AllowedHeader>${header}</AllowedHeader>`),
      '<ExposeHeader>etag</ExposeHeader>', '<MaxAgeSeconds>3600</MaxAgeSeconds>',
    ].join('');
    return `<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule>${rule}</CORSRule></CORSConfiguration>`;
  }

  static async main([bucket, ...origins]) {
    try {
      if (!bucket) throw new Error('usage: node apps/node/bucket-cors.mjs <bucket> [origin ...]');
      const missing = ['WEAVE_S3_ENDPOINT', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((name) => !process.env[name]);
      if (missing.length) throw new Error(`set ${missing.join(', ')} in the environment`);
      const client = new S3Client({ endpoint: process.env.WEAVE_S3_ENDPOINT, region: process.env.WEAVE_S3_REGION || 'auto', bucket, accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY });
      const body = new TextEncoder().encode(BucketCors.rules(origins.length ? origins : ['*']));
      // AWS requires the body's MD5 on this call; the others accept it.
      await client.request('PUT', '', { query: { cors: '' }, body, headers: { 'content-md5': createHash('md5').update(body).digest('base64'), 'content-type': 'application/xml' } });
      console.log(`CORS rules set on ${bucket}: ${BucketCors.METHODS.join(', ')} from ${origins.length ? origins.join(', ') : 'any origin'}, with the key`);
    } catch (error) {
      console.error(`could not set the CORS rules: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

await BucketCors.main(process.argv.slice(2));
