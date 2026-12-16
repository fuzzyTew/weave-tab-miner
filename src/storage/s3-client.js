// src/storage/s3-client.js — the few S3 requests a chunk store needs (get, put, head),
// signed with AWS Signature Version 4, against any S3-compatible service (AWS, Backblaze
// B2, MinIO, Cloudflare R2), using only fetch.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { TransferStats } from './transfer-stats.js';

export class S3Client {
  /**
   * `endpoint` is the service's base URL (for B2, https://s3.<region>.backblazeb2.com),
   * `bucket` the bucket, `region` the region named in signatures (B2's is in its endpoint,
   * such as us-west-004), and `accessKeyId` / `secretAccessKey` the key pair (for B2, an
   * application key's id and key). Buckets are addressed by path (endpoint/bucket/key),
   * which every S3-compatible service accepts. `fetchImpl` and `now` are for tests.
   *
   * A request that has no answer within `timeoutMs` fails, naming the wait, rather than
   * hanging whatever waits on it; one sending a body gets `bodyBytes / slowestBytesPerSecond`
   * more, so a large upload over a slow or shared link is not cut off and sent again (a Dec
   * 8 fill timed out 57 uploads of 32 MiB at 60 s each, its link shared by 32 at once). One the service says to try again (5xx, 429: B2 answers
   * 503 when busy) or that timed out or lost its connection is tried up to `attempts`
   * times, `retryDelayMs` doubling between tries, as AWS's own clients do.
   *
   * `transfers` (TransferStats) hears every object read ("down") and written ("up"), with
   * its bytes and time, so a page can show the rates this bucket gives.
   *
   * Signing follows AWS Signature Version 4 for a payload sent in one piece: a canonical
   * request (method, path, query, the signed headers, the payload's SHA-256), hashed into
   * a string to sign, signed with a key derived by HMAC-SHA256 from the secret, the date,
   * the region and the service. test/s3-chunk-store.test.mjs checks it against AWS's
   * published "GET Object" example.
   */
  constructor({ endpoint, bucket, region, accessKeyId, secretAccessKey, fetchImpl = globalThis.fetch.bind(globalThis), now = () => new Date(), timeoutMs = 60_000, slowestBytesPerSecond = 64 * 1024, attempts = 3, retryDelayMs = 1000, transfers = new TransferStats() }) {
    Object.assign(this, { endpoint: endpoint.replace(/\/+$/, ''), bucket, region, accessKeyId, secretAccessKey, fetchImpl, now, timeoutMs, slowestBytesPerSecond, attempts, retryDelayMs, transfers });
  }

  /** HMAC-SHA256 (RFC 2104): SHA-256 keyed by inner and outer pads, for SigV4's key derivation. */
  static hmac(key, message) {
    const block = new Uint8Array(64);
    block.set(key.length > 64 ? Sha256.hash(key) : key);
    const inner = block.map((byte) => byte ^ 0x36);
    const outer = block.map((byte) => byte ^ 0x5c);
    return Sha256.hash(outer, Sha256.hash(inner, message));
  }

  /** UriEncode as SigV4 defines it: every byte but A–Z a–z 0–9 - . _ ~ escaped, and "/" too unless in a path. */
  static uriEncode(text, keepSlash) {
    return [...new TextEncoder().encode(text)].map((byte) => {
      const character = String.fromCharCode(byte);
      if (/[A-Za-z0-9\-._~]/.test(character) || (keepSlash && character === '/')) return character;
      return `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }).join('');
  }

  /**
   * The headers to send for one request, Authorization included: `method`, `path` (the
   * full path, bucket included, unencoded), `query` ({ name: value }), `headers` (extra
   * ones to sign, such as range), `payloadHash` (hex SHA-256 of the body).
   */
  signedHeaders({ method, host, path, query = {}, headers = {}, payloadHash }) {
    const amzDate = this.now().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const date = amzDate.slice(0, 8);
    const all = { ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value).trim()])), host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    const names = Object.keys(all).sort();
    const canonicalQuery = Object.keys(query).sort().map((name) => `${S3Client.uriEncode(name, false)}=${S3Client.uriEncode(String(query[name]), false)}`).join('&');
    const canonicalRequest = [method, S3Client.uriEncode(path, true), canonicalQuery, ...names.map((name) => `${name}:${all[name]}`), '', names.join(';'), payloadHash].join('\n');
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, Bytes.toHex(Sha256.hash(new TextEncoder().encode(canonicalRequest)))].join('\n');
    const text = (value) => new TextEncoder().encode(value);
    let key = text(`AWS4${this.secretAccessKey}`);
    for (const part of [date, this.region, 's3', 'aws4_request']) key = S3Client.hmac(key, text(part));
    const signature = Bytes.toHex(S3Client.hmac(key, text(stringToSign)));
    return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}` };
  }

  /**
   * The response (null for 404), after up to `attempts` tries; throws with every try's
   * reason, as the last try's kind of error (a TypeError when the browser refused or lost
   * the connection, which is how a missing CORS rule shows).
   */
  async request(method, key, options = {}) {
    const reasons = [];
    let last = null;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        return await this.requestOnce(method, key, options);
      } catch (error) {
        reasons.push(error.message);
        last = error;
        if (!error.retryable || attempt === this.attempts) break;
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
      }
    }
    if (reasons.length === 1) throw last;
    throw new last.constructor(`${reasons.at(-1)} (after ${reasons.length} tries: ${reasons.slice(0, -1).join('; ')})`, { cause: last });
  }

  /**
   * Plain words for a provider's spending cap refusing a request: B2 answers 403 with
   * "cap exceeded". Its storage cap (10 GB free with caps at $0) refuses uploads, which say
   * "Cannot upload files, storage cap exceeded", until files are deleted or the cap raised;
   * its daily caps (2,500 free downloads a day) refuse downloads until the next day or a
   * raise. '' for anything else.
   */
  static capHint(status, body) {
    if (!(status === 403 && /cap.{0,40}exceeded|cap_exceeded/i.test(body))) return '';
    return /storage cap/i.test(body)
      ? ' (the account\'s storage cap is reached: delete files from the bucket, or raise the cap in B2\'s web console under "Caps & Alerts")'
      : ' (the account\'s daily cap is used up: raise it in B2\'s web console under "Caps & Alerts", or wait until tomorrow)';
  }

  /** One try: the response, null for 404, or an error marked `retryable` when trying again may help. */
  async requestOnce(method, key, { body = null, headers = {}, query = {} } = {}) {
    const url = new URL(`${this.endpoint}/${this.bucket}/${S3Client.uriEncode(key, true)}`);
    // URLSearchParams writes spaces as +; S3 signs %20, so the query is written as signed.
    url.search = Object.keys(query).sort().map((name) => `${S3Client.uriEncode(name, false)}=${S3Client.uriEncode(String(query[name]), false)}`).join('&');
    const payload = body ?? new Uint8Array(0);
    const waitMs = Math.ceil(this.timeoutMs + (payload.length / this.slowestBytesPerSecond) * 1000);
    const signed = this.signedHeaders({ method, host: url.host, path: `/${this.bucket}/${key}`, query, headers, payloadHash: Bytes.toHex(Sha256.hash(payload)) });
    delete signed.host; // fetch sets it
    let response;
    try {
      // The signal covers reading the body too, which get() does after this returns.
      response = await this.fetchImpl(url, { method, headers: signed, body: body ?? undefined, signal: AbortSignal.timeout(waitMs) });
    } catch (error) {
      const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
      if (timedOut) throw Object.assign(new Error(`S3 ${method} ${key}: no answer within ${waitMs / 1000} s`), { retryable: true, cause: error });
      throw Object.assign(new TypeError(`${error.message} (${method} ${key})`), { retryable: true, cause: error });
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      const body = (await response.text()).slice(0, 300);
      throw Object.assign(new Error(`S3 ${method} ${key}: ${response.status} ${body}${S3Client.capHint(response.status, body)}`), { retryable: response.status >= 500 || response.status === 429, capExceeded: S3Client.capHint(response.status, body) !== '' });
    }
    return response;
  }

  /**
   * The object's bytes, or null if there is none; with `range` ({ first, last }, byte
   * offsets, both inclusive), only that part, in one request (an HTTP Range read), which is
   * how a run of chunks stored together is read for the cost of one.
   */
  /**
   * The region an endpoint's host names (B2's s3.<region>.backblazeb2.com, AWS's
   * s3.<region>.amazonaws.com), or "auto" (Cloudflare R2's, and what most others accept).
   */
  static regionOf(endpoint) {
    return /^(?:https?:\/\/)?s3[.-]([a-z0-9-]+)\.(?:backblazeb2|amazonaws)\.com/i.exec(endpoint ?? '')?.[1] ?? 'auto';
  }

  async get(key, range = null) {
    const startedAt = this.transfers.now();
    try {
      const response = await this.request('GET', key, range ? { headers: { range: `bytes=${range.first}-${range.last}` } } : {});
      const bytes = response ? new Uint8Array(await response.arrayBuffer()) : null;
      this.transfers.record({ direction: 'down', bytes: bytes?.length ?? 0, startedAt });
      return bytes;
    } catch (error) {
      this.transfers.record({ direction: 'down', startedAt, failed: true });
      throw error;
    }
  }

  async put(key, bytes) {
    const startedAt = this.transfers.now();
    try {
      await this.request('PUT', key, { body: bytes });
      this.transfers.record({ direction: 'up', bytes: bytes.length, startedAt });
    } catch (error) {
      this.transfers.record({ direction: 'up', startedAt, failed: true });
      throw error;
    }
  }

  /**
   * Multipart upload (S3's way of building one object from parts sent separately): starts
   * one for `key` and answers its upload id. The object does not exist until
   * completeMultipartUpload; the parts are stored (and count toward a storage cap) until
   * then or abortMultipartUpload. B2 takes parts of 5 MB to 5 GB (only the last may be
   * smaller) and up to 10,000 of them.
   */
  async createMultipartUpload(key) {
    const response = await this.request('POST', key, { query: { uploads: '' } });
    const uploadId = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(await response.text())?.[1];
    if (!uploadId) throw new Error(`S3 POST ${key}?uploads: no UploadId in the answer`);
    return S3Client.xmlText(uploadId);
  }

  /** Sends part `partNumber` (1 to 10,000) of an upload; answers its ETag, which completing needs. */
  async uploadPart(key, uploadId, partNumber, bytes) {
    const startedAt = this.transfers.now();
    try {
      const response = await this.request('PUT', key, { body: bytes, query: { partNumber, uploadId } });
      this.transfers.record({ direction: 'up', bytes: bytes.length, startedAt });
      const etag = response.headers.get('etag');
      if (!etag) throw new Error(`S3 PUT ${key} part ${partNumber}: no ETag in the answer`);
      return etag;
    } catch (error) {
      this.transfers.record({ direction: 'up', startedAt, failed: true });
      throw error;
    }
  }

  /** Joins an upload's parts ([{ partNumber, etag }], any order) into the object, in part-number order. */
  async completeMultipartUpload(key, uploadId, parts) {
    const ordered = [...parts].sort((first, second) => first.partNumber - second.partNumber);
    const xml = `<CompleteMultipartUpload>${ordered.map(({ partNumber, etag }) => `<Part><PartNumber>${partNumber}</PartNumber><ETag>${S3Client.xmlEscaped(etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const response = await this.request('POST', key, { query: { uploadId }, body: new TextEncoder().encode(xml) });
    // S3 can answer 200 and still have failed, with an <Error> in the body.
    const text = await response.text();
    if (/<Error>/.test(text)) throw new Error(`S3 POST ${key}?uploadId: ${text.slice(0, 300)}`);
  }

  /** Drops an unfinished upload and its stored parts. */
  async abortMultipartUpload(key, uploadId) {
    await this.request('DELETE', key, { query: { uploadId } });
  }

  /** Unfinished uploads under `prefix`: [{ key, uploadId }] (first page: up to 1,000). */
  async listMultipartUploads({ prefix = '' } = {}) {
    const response = await this.request('GET', '', { query: { uploads: '', prefix } });
    const xml = response ? await response.text() : '';
    return [...xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)].map(([, upload]) => ({
      key: S3Client.xmlText(/<Key>([\s\S]*?)<\/Key>/.exec(upload)?.[1] ?? ''),
      uploadId: S3Client.xmlText(/<UploadId>([\s\S]*?)<\/UploadId>/.exec(upload)?.[1] ?? ''),
    }));
  }

  /** Text escaped for XML. */
  static xmlEscaped(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * Deletes a key; with `versionId`, that version for good. Without one, a bucket that keeps
   * versions (B2's default) only hides the key behind a delete marker and keeps its bytes,
   * which still count toward the storage cap: deleteEverything removes every version.
   */
  async delete(key, { versionId = null } = {}) {
    await this.request('DELETE', key, versionId ? { query: { versionId } } : {});
  }

  /**
   * Every version under `prefix`, delete markers included (ListObjectVersions, all pages):
   * [{ key, versionId, size }] (size 0 for a marker).
   */
  async listVersions({ prefix = '' } = {}) {
    const versions = [];
    let markers = null;
    do {
      const query = { versions: '', prefix, ...(markers ? { 'key-marker': markers.key, 'version-id-marker': markers.versionId } : {}) };
      const response = await this.request('GET', '', { query });
      if (!response) throw new Error(`S3 list versions: 404 NoSuchBucket: no bucket ${this.bucket} at ${this.endpoint}`);
      const xml = await response.text();
      const field = (entry, name) => S3Client.xmlText(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(entry)?.[1] ?? '');
      for (const [, kind, entry] of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
        versions.push({ key: field(entry, 'Key'), versionId: field(entry, 'VersionId'), size: kind === 'Version' ? Number(field(entry, 'Size')) : 0 });
      }
      markers = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? { key: field(xml, 'NextKeyMarker'), versionId: field(xml, 'NextVersionIdMarker') } : null;
    } while (markers);
    return versions;
  }

  /**
   * Removes every version of every key under `prefix` (the whole bucket by default), so its
   * storage is freed, up to `concurrency` deletes at a time. When the service asks to slow
   * down (503 SlowDown, after the usual tries), that delete waits `slowDownMs`, doubling up
   * to `longestWaitMs`, and the deletes at once are halved; they creep back up by one every
   * `concurrency` deletes that go through. One delete asked to slow down more than
   * `slowDownsInARow` times (about five minutes of waiting by default) gives up. `onProgress(done, total)` after each delete, `onSlowDown(waitMs, allowed)` on each ask; `sleep`
   * is injectable so tests run quickly. Answers { objects, bytes } removed.
   */
  async deleteEverything({ prefix = '', concurrency = 16, slowDownMs = 2000, longestWaitMs = 60_000, slowDownsInARow = 8, onProgress = () => {}, onSlowDown = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    const versions = await this.listVersions({ prefix });
    const queue = [...versions];
    const pace = { allowed: concurrency, wait: slowDownMs, sinceSlowDown: 0, done: 0 };
    const deleteOne = async (version) => {
      for (let slowDowns = 0; ; slowDowns++) {
        try {
          await this.delete(version.key, { versionId: version.versionId });
          pace.wait = slowDownMs;
          if (++pace.sinceSlowDown >= concurrency && pace.allowed < concurrency) {
            pace.allowed++;
            pace.sinceSlowDown = 0;
          }
          onProgress(++pace.done, versions.length);
          return;
        } catch (error) {
          if (!/\b503\b|SlowDown/.test(error.message) || slowDowns >= slowDownsInARow) throw error;
          pace.allowed = Math.max(1, Math.floor(pace.allowed / 2));
          pace.sinceSlowDown = 0;
          const wait = Math.max(pace.wait, Math.min(longestWaitMs, slowDownMs * 2 ** slowDowns));
          pace.wait = Math.min(longestWaitMs, wait * 2);
          onSlowDown(wait, pace.allowed);
          await sleep(wait);
        }
      }
    };
    // Workers past the allowed number wait their turn, so slowing down takes effect at once.
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async (_, worker) => {
      while (queue.length) {
        if (worker >= pace.allowed) {
          await sleep(pace.wait);
          continue;
        }
        await deleteOne(queue.shift());
      }
    }));
    return { objects: versions.length, bytes: versions.reduce((sum, version) => sum + version.size, 0) };
  }

  /**
   * One page of a listing (ListObjectsV2): { keys, prefixes, nextToken } for keys under
   * `prefix`; with `delimiter`, keys past it are grouped into `prefixes` (as folders).
   * nextToken is null on the last page. Read with a regular expression, not an XML
   * parser, so it runs in Node too: S3's listing is simple, regular XML.
   */
  async listPage({ prefix = '', delimiter = null, token = null } = {}) {
    const query = { 'list-type': '2', prefix };
    if (delimiter) query.delimiter = delimiter;
    if (token) query['continuation-token'] = token;
    const response = await this.request('GET', '', { query });
    if (!response) throw new Error(`S3 list: 404 NoSuchBucket: no bucket ${this.bucket} at ${this.endpoint}`);
    const xml = await response.text();
    const all = (pattern) => [...xml.matchAll(pattern)].map((match) => S3Client.xmlText(match[1]));
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    return {
      keys: all(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>/g),
      prefixes: all(/<CommonPrefixes>[\s\S]*?<Prefix>([\s\S]*?)<\/Prefix>/g),
      nextToken: truncated ? all(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/g)[0] ?? null : null,
    };
  }

  /** Every key and folder under `prefix`, all pages: { keys, prefixes }. */
  async list({ prefix = '', delimiter = null } = {}) {
    const keys = [];
    const prefixes = [];
    let token = null;
    do {
      const page = await this.listPage({ prefix, delimiter, token });
      keys.push(...page.keys);
      prefixes.push(...page.prefixes);
      token = page.nextToken;
    } while (token);
    return { keys, prefixes };
  }

  /** XML text with its five escapes undone. */
  static xmlText(text) {
    return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }
}
