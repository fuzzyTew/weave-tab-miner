// apps/browser/bucket-panel.js — where this tab keeps its packed chunks: in this browser, or
// in an S3-compatible bucket (Backblaze B2, Cloudflare R2, MinIO), the same store the Node
// miner's --store s3:// uses (S3ChunkStore), so a bucket seeded here can be mined from there,
// and the reverse. Its methods are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { S3ChunkStore } from '../../src/storage/s3-chunk-store.js';
import { S3Client } from '../../src/storage/s3-client.js';
import { PackedChunkStore } from '../../src/storage/chunk-store.js';

export class BucketPanel {
  /**
   * The bucket's settings are remembered in this browser without the key unless the person
   * ticks "remember the key" (off by default: on a public machine, a remembered key stays
   * for the next person). A bucket has no browser quota, so the storage slider spans
   * BUCKET_ALLOWANCE_BYTES, and the person's setting decides.
   */
  static SETTINGS = 'weave-tab-miner.bucket';
  static BUCKET_ALLOWANCE_BYTES = 2 ** 47; // 128 TiB: past what a tab will fill
  static FIELDS = ['bucketEndpoint', 'bucketRegion', 'bucketName', 'bucketPrefix', 'bucketReadBudget', 'bucketKeyId', 'bucketSecret'];

  /** Puts remembered bucket settings back in the fields; uses the bucket at once when its key was remembered too. */
  restoreBucketSettings() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(BucketPanel.SETTINGS) ?? '{}');
    } catch {
      // nothing remembered
    }
    const elements = this.view.elements;
    for (const field of BucketPanel.FIELDS) if (saved[field]) elements[`${field}Input`].value = saved[field];
    elements.bucketRememberInput.checked = Boolean(saved.bucketSecret);
    if (saved.inUse && saved.bucketSecret) this.useBucket();
  }

  bucketSettings() {
    const elements = this.view.elements;
    return Object.fromEntries(BucketPanel.FIELDS.map((field) => [field, elements[`${field}Input`].value.trim()]));
  }

  rememberBucketSettings(inUse) {
    const settings = this.bucketSettings();
    if (!this.view.elements.bucketRememberInput.checked) {
      delete settings.bucketKeyId;
      delete settings.bucketSecret;
    }
    try {
      localStorage.setItem(BucketPanel.SETTINGS, JSON.stringify({ ...settings, inUse }));
    } catch {
      // this visit only
    }
  }

  /**
   * Keeps chunks in the bucket from now on: checks it answers (by listing what is saved
   * there), then holds and mines from it. Chunks already packed in this browser stay
   * here; moving them is "Repack for this address" in Storage, which reads from the
   * store in use.
   */
  async useBucket() {
    const { bucketEndpoint, bucketRegion, bucketName, bucketPrefix, bucketKeyId, bucketSecret } = this.bucketSettings();
    if (!bucketEndpoint || !bucketName || !bucketKeyId || !bucketSecret) {
      this.view.setText('bucketStatus', 'The endpoint, bucket, key ID and key are all needed.');
      return;
    }
    const endpoint = /^https?:\/\//.test(bucketEndpoint) ? bucketEndpoint.replace(/\/+$/, '') : `https://${bucketEndpoint}`;
    const client = new S3Client({ endpoint, bucket: bucketName, region: bucketRegion || 'auto', accessKeyId: bucketKeyId, secretAccessKey: bucketSecret });
    const store = new S3ChunkStore({ client, prefix: bucketPrefix, log: (message) => this.view.log(message, 'warn') });
    this.view.setText('bucketStatus', `Checking ${bucketName}…`);
    let saved;
    try {
      saved = await store.addresses();
    } catch (error) {
      this.view.setText('bucketStatus', BucketPanel.whyNot(error, endpoint));
      this.view.log(`the bucket ${bucketName} at ${endpoint} did not answer: ${error.name}: ${error.message}`, 'warn');
      console.error('bucket check failed', error); // the browser's console also says which CORS header was missing
      return;
    }
    this.store = store;
    this.bucketInUse = { endpoint, bucket: bucketName, prefix: store.prefix };
    this.rememberBucketSettings(true);
    this.view.setText('bucketStatus', `Chunks are kept in ${bucketName}${store.prefix ? `, folder ${store.prefix}` : ''} at ${new URL(endpoint).host}: ${saved.reduce((total, entry) => total + entry.chunkCount, 0).toLocaleString()} saved there, for ${saved.length} address(es).`);
    await this.reopenStore();
  }

  /** Keeps chunks in this browser again (the bucket's stay where they are). */
  async useBrowserStorage() {
    this.store = new PackedChunkStore({ log: (message) => this.view.log(message, 'warn') });
    this.bucketInUse = null;
    this.rememberBucketSettings(false);
    this.view.setText('bucketStatus', 'Chunks are kept in this browser.');
    await this.reopenStore();
  }

  /**
   * What to tell the person when the bucket does not answer. A request the browser itself
   * blocked (CORS) reaches the page as a bare TypeError, its reason only in the browser's
   * console; a request the bucket refused comes back with its HTTP status and error code.
   */
  static whyNot(error, endpoint) {
    const b2 = /backblazeb2\.com/.test(endpoint);
    if (error instanceof TypeError) {
      return `The browser blocked the request (${error.message}), so the bucket must allow this page (CORS) for its S3 API.`
        + (b2 ? ' B2\'s web console cannot: its "share everything" choices do not answer signed requests. Run this repository\'s "Allow the page to use a B2 bucket" workflow (Actions tab), or the b2 tool (docs/HOSTING.md).' : ' See docs/HOSTING.md, section 1b.')
        + ' The browser\'s console (F12) names the missing header. A wrong endpoint looks the same.';
    }
    const hints = [];
    if (/InvalidAccessKeyId|403/.test(error.message)) hints.push(b2 ? 'B2\'s master key does not work with the S3 API: make an application key for this bucket' : 'check the key ID');
    if (/SignatureDoesNotMatch/.test(error.message)) hints.push('check the key, and that the region matches the endpoint');
    if (/NoSuchBucket|404/.test(error.message)) hints.push('check the bucket name and that the endpoint is the bucket\'s region');
    return `The bucket refused: ${error.message}.${hints.length ? ` ${hints.join('; ')}.` : ''} The details are in Activity.`;
  }

  /** After the store changes: the held storage is the new store's, read from its index, and filling goes on into it. */
  async reopenStore() {
    const wasRunning = this.running;
    if (wasRunning) this.stop();
    if (this.identity) {
      this.storage = this.heldStorageFor(this.identity);
      await this.restoreStoredChunks();
    }
    await this.refreshStorageNote();
    this.fillStorageInBackground();
    if (wasRunning) await this.start();
  }

  /** How fast mining may read the bucket (ReadBudget.rateFor): the setting, "free" by default. */
  get bucketReadBudget() {
    return this.view.elements.bucketReadBudgetInput.value || 'free';
  }

  /** What the storage note shows for a bucket: its usage, and an allowance with no browser limit. */
  bucketEstimate() {
    return { usage: this.storage?.byteCount ?? 0, quota: BucketPanel.BUCKET_ALLOWANCE_BYTES };
  }
}
