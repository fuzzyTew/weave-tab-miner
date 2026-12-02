// apps/browser/storage-places-panel.js — where this tab keeps its packed chunks: this browser
// and any number of S3-compatible buckets (Backblaze B2, Cloudflare R2, MinIO), each with its
// own amount and read budget, used as one store (ChunkStoreSet). A bucket holds the same
// layout as the Node miner's --store s3:// (S3ChunkStore), so a bucket seeded here can be
// mined from there, and the reverse. Its methods are mixed into BrowserNodeApp (see app.js),
// so `this` is the app.
import { ChunkStoreSet } from '../../src/storage/chunk-store-set.js';
import { PackedChunkStore } from '../../src/storage/chunk-store.js';
import { S3ChunkStore } from '../../src/storage/s3-chunk-store.js';
import { S3Client } from '../../src/storage/s3-client.js';
import { StoragePlace } from '../../src/storage/storage-place.js';
import { PageView } from './page-view.js';

export class StoragePlacesPanel {
  /**
   * The places are remembered in this browser as a list of settings, with bucket keys
   * unless the person unticks "remember the key" (on by default, so closing the tab loses
   * nothing; off on a public machine, where a remembered key would stay for the next
   * person). Keys are always kept for this tab's session (sessionStorage), so with
   * "remember" off a reload keeps the bucket and closing the tab forgets it.
   * A bucket remembered without its key, in a new tab, is listed with "Connect", which
   * puts its settings back in the form for the key. The account backup carries the
   * places with their keys, sealed (AccountPanel).
   * Chunks fill the places in the order listed, each up to its own amount: this browser
   * first (up to its Amount), then the buckets in the order added.
   */
  static SETTINGS = 'weave-tab-miner.storage-places';
  static SESSION_KEYS = 'weave-tab-miner.bucket-keys'; // in sessionStorage: place name -> { keyId, secret }
  static OLD_BUCKET_SETTINGS = 'weave-tab-miner.bucket'; // one bucket, before places
  static BUCKET_INPUTS = { endpoint: 'bucketEndpointInput', region: 'bucketRegionInput', bucket: 'bucketNameInput', prefix: 'bucketPrefixInput', keyId: 'bucketKeyIdInput', secret: 'bucketSecretInput', readBudget: 'bucketReadBudgetInput', target: 'bucketTargetInput' };
  static BROWSER_PLACE = 'this browser';
  static DEFAULT_BUCKET_GIB = 100;
  // A bucket request with no answer in 20 s fails (three tries: about a minute), and says why.
  static REQUEST_TIMEOUT_MS = 20_000;

  /** The browser's own place and a store set holding it; buckets join once they answer. */
  makeStoragePlaces() {
    const log = (message) => this.view.log(message, 'warn');
    this.browserPlace = new StoragePlace({ name: StoragePlacesPanel.BROWSER_PLACE, kind: 'browser', store: new PackedChunkStore({ log }) });
    this.store = new ChunkStoreSet({ places: [this.browserPlace], log });
    this.rememberedBuckets = []; // settings of buckets not connected (no key remembered)
  }

  /** Remembered places back: the browser's on or off, buckets with a remembered key connected, the rest listed to connect. */
  async restoreStoragePlaces() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(StoragePlacesPanel.SETTINGS) ?? 'null');
      if (!saved) {
        const old = JSON.parse(localStorage.getItem(StoragePlacesPanel.OLD_BUCKET_SETTINGS) ?? 'null');
        if (old?.bucketName) saved = { browser: true, buckets: [StoragePlacesPanel.fromOldSettings(old)] };
      }
    } catch {
      // nothing remembered
    }
    const keepsBrowser = saved?.browser !== false;
    const connecting = [];
    const sessionKeys = StoragePlacesPanel.sessionKeys();
    for (const remembered of saved?.buckets ?? []) {
      const settings = remembered.secret ? remembered : { ...remembered, ...sessionKeys[StoragePlacesPanel.bucketPlaceName(remembered)] };
      if (settings.secret && !settings.stopped) connecting.push(settings); // one the person stopped using stays stopped
      else this.rememberedBuckets.push(settings);
    }
    await this.store.countHeld();
    this.renderStoragePlaces();
    // Buckets with a remembered key connect in the background: a slow or unreachable one must
    // not hold up the page. Until one answers, chunks go to this browser.
    if (connecting.length) this.connectRememberedBuckets(connecting, keepsBrowser);
  }

  /** A bucket place's name: "bucket/folder at host", so two folders of one bucket read apart. */
  static bucketPlaceName({ bucket, prefix, endpoint }) {
    const folder = S3ChunkStore.folder(prefix ?? '').replace(/\/$/, '');
    return `${bucket}${folder ? `/${folder}` : ''} at ${endpoint.replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`;
  }

  /** Connects remembered buckets, then leaves this browser out if it was, once a bucket can take the chunks. */
  async connectRememberedBuckets(settingsList, keepsBrowser) {
    let connected = 0;
    for (const settings of settingsList) {
      if (await this.connectBucket(settings, { quiet: true })) connected++;
      else this.rememberedBuckets.push(settings);
    }
    if (!keepsBrowser && connected) this.store.places = this.store.places.filter((place) => place !== this.browserPlace);
    this.rememberStoragePlaces();
    this.renderStoragePlaces();
    if (connected) await this.reopenStore();
  }

  /** The one-bucket setting of earlier versions, as a place's settings. */
  static fromOldSettings(old) {
    return { endpoint: old.bucketEndpoint, region: old.bucketRegion, bucket: old.bucketName, prefix: old.bucketPrefix, keyId: old.bucketKeyId, secret: old.bucketSecret, readBudget: old.bucketReadBudget || 'free', target: String(StoragePlacesPanel.DEFAULT_BUCKET_GIB) };
  }

  /** This tab's bucket keys: { place name: { keyId, secret } }. */
  static sessionKeys() {
    try {
      return JSON.parse(sessionStorage.getItem(StoragePlacesPanel.SESSION_KEYS) ?? '{}');
    } catch {
      return {};
    }
  }

  /** Every bucket's settings with their keys where known (connected now, or remembered with one), for the account backup. */
  get bucketSettingsWithKeys() {
    return [...this.store.places.filter((place) => place.kind === 's3').map((place) => place.settings), ...this.rememberedBuckets];
  }

  /** Every place's settings as remembered: keys only for buckets whose "remember" was ticked; all known keys for this tab's session. */
  rememberStoragePlaces() {
    const all = this.bucketSettingsWithKeys;
    const buckets = all.map((settings) => (settings.rememberKey ? settings : { ...settings, keyId: '', secret: '' }));
    try {
      const sessionKeys = Object.fromEntries(all.filter((settings) => settings.secret).map((settings) => [StoragePlacesPanel.bucketPlaceName(settings), { keyId: settings.keyId, secret: settings.secret }]));
      sessionStorage.setItem(StoragePlacesPanel.SESSION_KEYS, JSON.stringify(sessionKeys));
    } catch {
      // the key is for this page load only
    }
    try {
      localStorage.setItem(StoragePlacesPanel.SETTINGS, JSON.stringify({ browser: this.store.places.includes(this.browserPlace), buckets }));
      localStorage.removeItem(StoragePlacesPanel.OLD_BUCKET_SETTINGS);
    } catch {
      // this visit only
    }
  }

  /** The add-a-bucket form's settings. */
  bucketFormSettings() {
    const elements = this.view.elements;
    const settings = Object.fromEntries(Object.entries(StoragePlacesPanel.BUCKET_INPUTS).map(([field, id]) => [field, elements[id].value.trim()]));
    return { ...settings, rememberKey: elements.bucketRememberInput.checked };
  }

  /** Puts a bucket's settings in the form (to connect one remembered without its key). */
  fillBucketForm(settings) {
    const elements = this.view.elements;
    for (const [field, id] of Object.entries(StoragePlacesPanel.BUCKET_INPUTS)) elements[id].value = settings[field] ?? '';
    elements.bucketRememberInput.checked = Boolean(settings.rememberKey);
    elements.addBucketDetails.open = true;
    elements.bucketSecretInput.focus();
  }

  /** The form's "Add this bucket". */
  async addBucketFromForm() {
    const settings = this.bucketFormSettings();
    if (await this.connectBucket(settings)) await this.reopenStore();
  }

  /**
   * Checks a bucket answers (by listing what is saved there), then adds it as a place,
   * after those already in use (or in place of the same bucket and folder). Resolves
   * whether it was added; says why not in the bucket status and Activity.
   */
  async connectBucket(settings, { quiet = false } = {}) {
    const say = (text) => this.view.setText('bucketStatus', text);
    if (!settings.endpoint || !settings.bucket || !settings.keyId || !settings.secret) {
      say('The endpoint, bucket, key ID and key are all needed.');
      return false;
    }
    const endpoint = /^https?:\/\//.test(settings.endpoint) ? settings.endpoint.replace(/\/+$/, '') : `https://${settings.endpoint}`;
    let place;
    try {
      const client = new S3Client({ endpoint, bucket: settings.bucket, region: settings.region || 'auto', accessKeyId: settings.keyId, secretAccessKey: settings.secret, timeoutMs: StoragePlacesPanel.REQUEST_TIMEOUT_MS });
      const store = new S3ChunkStore({ client, prefix: settings.prefix, log: (message) => this.view.log(message, 'warn') });
      // A bucket's amount is a number of GiB; one remembered without (an earlier version's) holds 100 GiB until changed.
      if (!(Number(settings.target) >= 0 && settings.target !== '')) settings = { ...settings, target: String(StoragePlacesPanel.DEFAULT_BUCKET_GIB) };
      const targetBytes = StoragePlace.parseBytes(`${settings.target} GiB`);
      place = new StoragePlace({ name: StoragePlacesPanel.bucketPlaceName({ ...settings, endpoint }), kind: 's3', store, targetBytes, readBudget: settings.readBudget || 'free' });
    } catch (error) {
      say(`Not added: ${error.message}`);
      return false;
    }
    place.settings = { ...settings, endpoint, stopped: false };
    say(`Checking ${settings.bucket}… (if it does not answer, this says why within about a minute)`);
    try {
      await place.countHeld();
    } catch (error) {
      say(StoragePlacesPanel.whyNot(error, endpoint));
      this.view.log(`the bucket ${settings.bucket} at ${endpoint} did not answer: ${error.name}: ${error.message}`, 'warn');
      console.error('bucket check failed', error); // the browser's console also says which CORS header was missing
      return false;
    }
    this.store.places = [...this.store.places.filter((other) => other.name !== place.name), place];
    this.rememberedBuckets = this.rememberedBuckets.filter((other) => !(other.bucket === settings.bucket && other.endpoint === settings.endpoint && (other.prefix ?? '') === (settings.prefix ?? '')));
    this.rememberStoragePlaces();
    const saved = await place.store.addresses();
    if (!quiet) say(`Added ${place.name}: ${saved.reduce((total, entry) => total + entry.chunkCount, 0).toLocaleString()} chunks saved there, for ${saved.length} address(es).`);
    this.renderStoragePlaces();
    return true;
  }

  /** Stops using a place (its chunks stay where they are); this browser can be added back with its box. */
  async removeStoragePlace(name) {
    const remaining = this.store.places.filter((place) => place.name !== name);
    if (!remaining.length) {
      this.view.setText('bucketStatus', 'Chunks need somewhere to go: add a bucket before leaving this browser out.');
      this.view.elements.browserPlaceInput.checked = true;
      return;
    }
    const removed = this.store.place(name);
    if (removed?.kind === 's3') this.rememberedBuckets.push({ ...removed.settings, stopped: true });
    this.store.places = remaining;
    this.rememberStoragePlaces();
    this.view.setText('bucketStatus', `No longer using ${name}; its chunks stay there.`);
    this.renderStoragePlaces();
    await this.reopenStore();
  }

  /** The "Keep chunks in this browser" box: the browser's place first in the order, or left out. */
  async setBrowserPlaceUsed(used) {
    if (!used) return this.removeStoragePlace(StoragePlacesPanel.BROWSER_PLACE);
    if (!this.store.places.includes(this.browserPlace)) this.store.places = [this.browserPlace, ...this.store.places];
    await this.browserPlace.countHeld();
    this.rememberStoragePlaces();
    this.renderStoragePlaces();
    await this.reopenStore();
  }

  /** A bucket's own amount (GiB, blank for no limit) or read budget, changed in its row. */
  async changeStoragePlace(name, change) {
    const place = this.store.place(name);
    if (!place) return;
    if ('target' in change && !(Number(change.target) >= 0 && change.target !== '')) {
      this.view.setText('bucketStatus', `An amount is a number of GiB (such as 10), not "${change.target}"; ${name} keeps ${PageView.formatBytes(place.targetBytes)}.`);
      this.renderStoragePlaces();
      return;
    }
    if ('target' in change) place.targetBytes = StoragePlace.parseBytes(`${change.target} GiB`);
    if ('readBudget' in change) place.readBudget = change.readBudget;
    Object.assign(place.settings, change);
    this.rememberStoragePlaces();
    this.renderStoragePlaces();
    this.fillStorageInBackground();
  }

  /** The list of places: each with what it holds of its amount, a bucket's amount and read budget to change, and Remove. */
  renderStoragePlaces() {
    const elements = this.view.elements;
    if (!elements.storagePlaces) return;
    elements.browserPlaceInput.checked = this.store.places.includes(this.browserPlace);
    this.browserPlace.targetBytes = this.storageTargetBytes; // follows this browser's Amount slider
    // This browser's own place is the block above the list, with its slider; the list is the buckets, in fill order.
    const rows = this.store.places.filter((place) => place.kind === 's3').map((place) => {
      const item = document.createElement('li');
      // The same parts as this browser's block: what it holds of its amount, as text and a meter.
      const meter = Object.assign(document.createElement('meter'), { min: 0, max: 1, value: StoragePlacesPanel.filled(place), title: 'How much of its amount is filled' });
      item.append(Object.assign(document.createElement('strong'), { textContent: place.name }),
        Object.assign(document.createElement('span'), { textContent: StoragePlacesPanel.heldText(place) }), meter);
      const target = Object.assign(document.createElement('input'), { type: 'number', min: '0', step: '1', placeholder: 'GiB', value: place.settings.target ?? '', title: 'How much this bucket may hold, in GiB' });
      target.style.width = '6em';
      target.addEventListener('change', () => this.changeStoragePlace(place.name, { target: target.value.trim() }));
      const budget = elements.bucketReadBudgetInput.cloneNode(true);
      budget.removeAttribute('id');
      budget.value = place.readBudget;
      budget.addEventListener('change', () => this.changeStoragePlace(place.name, { readBudget: budget.value }));
      const remove = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Stop using' });
      remove.addEventListener('click', () => this.removeStoragePlace(place.name));
      const amountLabel = document.createElement('label');
      amountLabel.append('amount ', target, ' GiB');
      const budgetLabel = document.createElement('label');
      budgetLabel.append('reads ', budget);
      item.append(amountLabel, budgetLabel, remove);
      return item;
    });
    const waiting = this.rememberedBuckets.map((settings) => {
      const item = document.createElement('li');
      item.append(Object.assign(document.createElement('span'), { textContent: `${StoragePlacesPanel.bucketPlaceName(settings)}: not connected (its key is not remembered)` }));
      const connect = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Connect' });
      connect.addEventListener('click', () => this.fillBucketForm(settings));
      const forget = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Forget' });
      forget.addEventListener('click', () => {
        this.rememberedBuckets = this.rememberedBuckets.filter((other) => other !== settings);
        this.rememberStoragePlaces();
        this.renderStoragePlaces();
      });
      item.append(connect, forget);
      return item;
    });
    elements.storagePlaces.replaceChildren(...rows, ...waiting);
  }

  /** A place's share of its amount filled, 0 to 1 (full when it holds anything and its amount is 0). */
  static filled(place) {
    if (!place.targetBytes) return place.heldBytes ? 1 : 0;
    return Math.min(1, place.heldBytes / place.targetBytes);
  }

  /** "421.0 MiB held of 10.0 GiB (4%)", and when past its amount, that nothing more goes there. */
  static heldText(place) {
    const percent = place.targetBytes ? ` (${Math.round(place.heldBytes / place.targetBytes * 100)}%)` : '';
    const over = place.heldBytes >= place.targetBytes ? '; at or past its amount, so nothing more is saved there' : '';
    return `${PageView.formatBytes(place.heldBytes)} held of ${PageView.formatBytes(place.targetBytes)}${percent}${over}`;
  }

  /** Where the held chunks were saved, for messages: "in this browser", "in weave at s3…", or "in 2 places". */
  get storagePlacesText() {
    const places = this.store.places;
    return places.length === 1 ? `in ${places[0].name}` : `in ${places.length} places`;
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
    return `The bucket refused: ${error.message}.${hints.length ? ` ${hints.join('; ')}.` : ''} The details are in the Activity log.`;
  }

  /** After the places change: the held storage is read again from their index, and filling goes on into them. */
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
}
