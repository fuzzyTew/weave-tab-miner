// test/fake-s3-server.mjs — an S3-compatible bucket on a local port, in memory, for tests of
// the page and the Node miner keeping chunks in a bucket: path-style GET, PUT, DELETE,
// ListObjectsV2 and multipart uploads (parts of `partMinimum` or more but the last), with CORS as a browser needs it. It checks that each request is signed
// (an AWS4-HMAC-SHA256 Authorization header) but not the signature itself, which
// test/s3-chunk-store.test.mjs checks against AWS's published example.
import http from 'node:http';

export class FakeS3Server {
  constructor({ bucket = 'weave', cors = true, partMinimum = 5 * 2 ** 20 } = {}) {
    this.bucket = bucket;
    this.partMinimum = partMinimum;
    this.uploads = new Map(); // upload id -> { key, parts: Map(partNumber -> Buffer) }
    this.uploadsMade = 0;
    this.allowsPages = cors; // false: a bucket whose CORS rules do not cover the page
    this.objects = new Map(); // key -> Buffer
    this.requests = 0;
    this.refusingReads = false; // true: GETs are refused as B2 refuses them once a daily cap is used up
    this.server = http.createServer((request, response) => this.handle(request, response));
  }

  /** Starts listening; resolves the endpoint URL (http://127.0.0.1:port). */
  listen() {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${this.server.address().port}`)));
  }

  close() {
    this.server.close();
  }

  static cors(response) {
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-allow-methods', 'GET, PUT, DELETE');
    response.setHeader('access-control-allow-headers', 'authorization, x-amz-date, x-amz-content-sha256, content-type');
    response.setHeader('access-control-expose-headers', 'etag');
  }

  static escape(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  handle(request, response) {
    if (this.allowsPages) FakeS3Server.cors(response);
    if (request.method === 'OPTIONS') return response.writeHead(204).end();
    this.requests++;
    if (!/^AWS4-HMAC-SHA256 Credential=/.test(request.headers.authorization ?? '')) return response.writeHead(403).end('unsigned');
    const url = new URL(request.url, 'http://bucket');
    const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/');
    if (bucket !== this.bucket) return response.writeHead(404).end('no such bucket');
    if (this.refusingReads && request.method === 'GET') return response.writeHead(403).end('<Error><Code>AccessDenied</Code><Message>Cannot download file, download bandwidth or transaction (Class B) cap exceeded.</Message></Error>');
    const key = rest.join('/');
    if (request.method === 'PUT' && !key && url.searchParams.has('cors')) return this.keepCors(request, response);
    if (request.method === 'GET' && !key && url.searchParams.get('list-type') === '2') return this.list(url.searchParams, response);
    if (request.method === 'GET' && !key && url.searchParams.has('uploads')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const uploads = [...this.uploads].filter(([, upload]) => upload.key.startsWith(prefix));
      return response.writeHead(200).end(`<ListMultipartUploadsResult>${uploads.map(([id, upload]) => `<Upload><Key>${FakeS3Server.escape(upload.key)}</Key><UploadId>${id}</UploadId></Upload>`).join('')}</ListMultipartUploadsResult>`);
    }
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      const id = `upload-${++this.uploadsMade}`;
      this.uploads.set(id, { key, parts: new Map() });
      return response.writeHead(200).end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (url.searchParams.has('uploadId')) return this.multipart(request, response, key, url.searchParams);
    if (request.method === 'GET') {
      const object = this.objects.get(key);
      if (!object) return response.writeHead(404).end('no such key');
      // A ranged read ("bytes=first-last", both inclusive), as S3 answers it: 206 with that part.
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
      if (range) return response.writeHead(206, { 'content-range': `bytes ${range[1]}-${range[2]}/${object.length}` }).end(object.subarray(Number(range[1]), Number(range[2]) + 1));
      return response.writeHead(200).end(object);
    }
    if (request.method === 'DELETE') {
      this.objects.delete(key);
      return response.writeHead(204).end();
    }
    if (request.method === 'PUT') {
      const parts = [];
      request.on('data', (part) => parts.push(part));
      request.on('end', () => {
        this.objects.set(key, Buffer.concat(parts));
        response.writeHead(200).end();
      });
      return undefined;
    }
    return response.writeHead(405).end();
  }

  /** A part, a completion (joining the named parts in order, as S3 checks: each but the last `partMinimum` or more), or an abort. */
  multipart(request, response, key, params) {
    const upload = this.uploads.get(params.get('uploadId'));
    if (!upload || upload.key !== key) return response.writeHead(404).end('<Error><Code>NoSuchUpload</Code></Error>');
    if (request.method === 'DELETE') {
      this.uploads.delete(params.get('uploadId'));
      return response.writeHead(204).end();
    }
    const body = [];
    request.on('data', (piece) => body.push(piece));
    request.on('end', () => {
      if (request.method === 'PUT') {
        const partNumber = Number(params.get('partNumber'));
        upload.parts.set(partNumber, Buffer.concat(body));
        return response.writeHead(200, { etag: `"etag-${partNumber}"` }).end();
      }
      const named = [...Buffer.concat(body).toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>&quot;etag-(\d+)&quot;<\/ETag>/g)].map((match) => Number(match[1]));
      const parts = named.map((partNumber) => upload.parts.get(partNumber));
      if (!named.length || parts.some((part) => !part)) return response.writeHead(400).end('<Error><Code>InvalidPart</Code></Error>');
      if (parts.slice(0, -1).some((part) => part.length < this.partMinimum)) return response.writeHead(400).end('<Error><Code>EntityTooSmall</Code></Error>');
      this.objects.set(key, Buffer.concat(parts));
      this.uploads.delete(params.get('uploadId'));
      return response.writeHead(200).end('<CompleteMultipartUploadResult/>');
    });
    return undefined;
  }

  /** PutBucketCors: keeps the rules (as text) for a test to read, after checking the body's MD5 as AWS does. */
  keepCors(request, response) {
    const parts = [];
    request.on('data', (part) => parts.push(part));
    request.on('end', async () => {
      const body = Buffer.concat(parts);
      const { createHash } = await import('node:crypto');
      if (request.headers['content-md5'] !== createHash('md5').update(body).digest('base64')) return response.writeHead(400).end('bad Content-MD5');
      this.corsRules = body.toString();
      return response.writeHead(200).end();
    });
  }

  /** ListObjectsV2, in pages of `max-keys` (default 1000), with folders by delimiter. */
  list(params, response) {
    const prefix = params.get('prefix') ?? '';
    const delimiter = params.get('delimiter');
    const maxKeys = Number(params.get('max-keys') ?? 1000);
    const start = Number(params.get('continuation-token') ?? 0);
    const keys = [];
    const folders = new Set();
    for (const key of [...this.objects.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      if (cut >= 0) folders.add(key.slice(0, cut + delimiter.length));
      else keys.push(key);
    }
    const page = keys.slice(start, start + maxKeys);
    const truncated = start + maxKeys < keys.length;
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>`
      + page.map((key) => `<Contents><Key>${FakeS3Server.escape(key)}</Key></Contents>`).join('')
      + (start === 0 ? [...folders].map((folder) => `<CommonPrefixes><Prefix>${FakeS3Server.escape(folder)}</Prefix></CommonPrefixes>`).join('') : '')
      + (truncated ? `<NextContinuationToken>${start + maxKeys}</NextContinuationToken>` : '') + '</ListBucketResult>';
    response.writeHead(200, { 'content-type': 'application/xml' }).end(xml);
  }
}
