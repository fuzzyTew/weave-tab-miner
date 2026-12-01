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
      // A browser hides why a cross-origin request failed; the bucket's CORS rules are the usual reason.
      this.view.setText('bucketStatus', `The bucket did not answer: ${error.message}. If the key and names are right, the bucket needs a CORS rule allowing this page (docs/HOSTING.md, "From the web page").`);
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
