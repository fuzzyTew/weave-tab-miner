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
import { StoragePlaceRow } from './storage-place-row.js';
import { StorageAllowance } from '../../src/storage/storage-allowance.js';
import { StorageScale } from '../../src/storage/storage-scale.js';
import { ConsensusConstants } from '../../src/core/constants.js';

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
    this.renderStoragePlaces(); // this browser's row exists from the start: the page wires its buttons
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
    setInterval(() => this.renderStoragePlaces(), StoragePlacesPanel.RATES_EVERY_MS); // buckets' rates move as they work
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
      if (await this.connectBucket(settings)) connected++;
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
  async connectBucket(settings) {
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
    this.rememberedBuckets = this.rememberedBuckets.filter((other) => StoragePlacesPanel.bucketPlaceName(other) !== place.name);
    this.rememberStoragePlaces();
    // Said every time, so "Checking…" never outlives the check.
    say(`Connected to ${place.name}: ${PageView.formatBytes(place.heldBytes)} saved there.`);
    this.renderStoragePlaces();
    return true;
  }

  /** Stops using a place (its chunks stay where they are); this browser can be added back with its box. */
  async removeStoragePlace(name) {
    const remaining = this.store.places.filter((place) => place.name !== name);
    if (!remaining.length) {
      this.view.setText('bucketStatus', 'Chunks need somewhere to go: keep at least one place in use (tick another before unticking this one).');
      this.renderStoragePlaces();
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

  /**
   * A bucket's own amount (GiB, as text) or read budget, changed in its row; for a bucket
   * not connected, kept in its settings for when it is.
   */
  async changeStoragePlace(name, change) {
    const place = this.store.place(name);
    const settings = place?.settings ?? this.rememberedBuckets.find((other) => StoragePlacesPanel.bucketPlaceName(other) === name);
    if (!settings) return;
    if ('target' in change && !(Number(change.target) >= 0 && change.target !== '')) {
      this.view.setText('bucketStatus', `An amount is a number of GiB (such as 10), not "${change.target}".`);
      this.renderStoragePlaces();
      return;
    }
    if (place && 'target' in change) place.targetBytes = StoragePlace.parseBytes(`${change.target} GiB`);
    if (place && 'readBudget' in change) place.readBudget = change.readBudget;
    Object.assign(settings, change);
    this.rememberStoragePlaces();
    this.renderStoragePlaces();
    this.fillStorageInBackground();
  }

  /**
   * Runs a change to the places from a row's box, says why if it failed, and always shows
   * the places as they really are after, so a box never stays ticked for a change that
   * did not happen.
   */
  async changingStoragePlace(change) {
    try {
      await change();
    } catch (error) {
      this.view.setText('bucketStatus', `Not changed: ${StoragePlacesPanel.whyNot(error, '')}`);
    } finally {
      this.renderStoragePlaces();
    }
  }

  /** A bucket's box ticked again: connected with the key known, or its settings put in the form for the key. */
  async useBucketAgain(settings) {
    if (settings.secret) {
      if (await this.connectBucket({ ...settings, stopped: false })) await this.reopenStore();
      return;
    }
    this.fillBucketForm(settings);
    this.view.setText('bucketStatus', `${StoragePlacesPanel.bucketPlaceName(settings)} needs its key: type it under "Add a bucket", below.`);
    this.renderStoragePlaces();
  }

  static BROWSER_SCALE = new StorageScale({ withMax: true }); // none, 256 MiB doubling to 4 TiB, all it allows
  static BUCKET_SCALE = new StorageScale({ largestBytes: 2 ** 47 }); // none, 256 MiB doubling to 128 TiB

  /** The row for a place, made once and kept (StoragePlaceRow), so one being used keeps its state. */
  rowFor(key, make) {
    this.placeRows ??= new Map();
    if (!this.placeRows.has(key)) this.placeRows.set(key, make());
    return this.placeRows.get(key);
  }

  /** This browser's row: its parts keep the element ids the rest of the page uses, and it adds the browser's note and "keep" button. */
  browserRow() {
    return this.rowFor(StoragePlacesPanel.BROWSER_PLACE, () => {
      const note = Object.assign(document.createElement('p'), { className: 'stage-note', id: 'storageNote' });
      const keep = Object.assign(document.createElement('button'), { type: 'button', id: 'keepStorageButton', hidden: true, textContent: 'Ask the browser to keep this site\'s data' });
      const keepRow = Object.assign(document.createElement('div'), { className: 'row' });
      keepRow.append(keep);
      return new StoragePlaceRow({
        scale: StoragePlacesPanel.BROWSER_SCALE, extras: [note, keepRow],
        ids: { used: 'browserPlaceInput', slider: 'storageTargetInput', amount: 'storageAmountInput', meter: 'storageFillMeter', held: 'storageTargetText' },
        onUsedChange: (used) => this.changingStoragePlace(() => this.setBrowserPlaceUsed(used)),
        onAmountChange: (amount) => this.setStorageTarget(amount === 'max' || amount === 0 ? amount : StorageAllowance.roundedToStep(amount)),
      });
    });
  }

  /** A bucket's row: the same parts, with its read budget and, while not in use, "Forget". */
  bucketRow(name) {
    return this.rowFor(name, () => {
      const budget = this.view.elements.bucketReadBudgetInput.cloneNode(true);
      budget.removeAttribute('id');
      budget.addEventListener('change', () => this.changeStoragePlace(name, { readBudget: budget.value }));
      const budgetLabel = document.createElement('label');
      budgetLabel.append('Mining reads it at most ', budget);
      const copyHere = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Copy this browser\'s chunks here' });
      copyHere.addEventListener('click', () => this.copyBrowserChunksTo(name));
      const forget = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Forget this bucket' });
      forget.addEventListener('click', () => {
        this.rememberedBuckets = this.rememberedBuckets.filter((other) => StoragePlacesPanel.bucketPlaceName(other) !== name);
        this.placeRows.delete(name);
        this.rememberStoragePlaces();
        this.renderStoragePlaces();
      });
      const settingsOf = () => this.store.place(name)?.settings ?? this.rememberedBuckets.find((other) => StoragePlacesPanel.bucketPlaceName(other) === name);
      const row = new StoragePlaceRow({
        scale: StoragePlacesPanel.BUCKET_SCALE, extras: [budgetLabel, copyHere, forget],
        onUsedChange: (used) => this.changingStoragePlace(() => (used ? this.useBucketAgain(settingsOf()) : this.removeStoragePlace(name))),
        onAmountChange: (bytes) => this.changeStoragePlace(name, { target: String(bytes / 2 ** 30) }),
      });
      return Object.assign(row, { budget, forget, copyHere });
    });
  }

  /** The places export may read from, this browser first and chosen unless another is. */
  renderExportChoices() {
    const select = this.view.elements.exportPlaceInput;
    if (!select) return;
    const names = [this.browserPlace, ...this.store.places.filter((place) => place !== this.browserPlace)].map((place) => place.name);
    if ([...select.options].map((option) => option.value).join('\n') === names.join('\n')) return;
    const chosen = select.value;
    select.replaceChildren(...names.map((name) => Object.assign(document.createElement('option'), { value: name, textContent: name })));
    select.value = names.includes(chosen) ? chosen : names[0];
  }

  /** "Copy this browser's chunks here": this address's chunks in this browser copied into the bucket (ChunkStoreSet.copyChunks). */
  async copyBrowserChunksTo(name) {
    const place = this.store.place(name);
    const say = (text) => this.view.setText('bucketStatus', text);
    if (!place || !this.identity) return say('Connect the bucket (and load the page fully) first.');
    try {
      const { copied, skipped } = await this.store.copyChunks({
        from: this.browserPlace, to: place, address: this.identity.address,
        onProgress: (done, total) => say(`Copying this browser's chunks to ${name}: ${done.toLocaleString()} of ${total.toLocaleString()}…`),
      });
      say(copied ? `Copied ${copied.toLocaleString()} chunk(s) to ${name}${skipped ? ` (${skipped} skipped)` : ''}. They are in both places now; untick this browser to keep chunks only in buckets.` : `${name} already holds every chunk this browser has for this address.`);
    } catch (error) {
      say(`Copying stopped: ${StoragePlacesPanel.whyNot(error, place.settings?.endpoint ?? '')}`);
    }
    this.renderStoragePlaces();
  }

  /** Every place's row, as it is now: this browser, the buckets in use in fill order, then buckets not in use. */
  renderStoragePlaces() {
    const list = this.view.elements.storagePlaces;
    if (!list) return;
    this.browserPlace.targetBytes = this.storageTargetBytes; // follows this browser's amount
    const position = (place) => this.store.places.indexOf(place) + 1;
    const browserUsed = this.store.places.includes(this.browserPlace);
    const browser = this.browserRow();
    browser.update({
      name: browserUsed ? `${position(this.browserPlace)}. This browser` : 'This browser', used: browserUsed, heldBytes: this.browserPlace.heldBytes,
      targetBytes: this.browserPlace.targetBytes, amount: this.storageAllowance.setting, detail: this.browserAllowanceText(),
    });
    const rows = [browser];
    for (const place of this.store.places.filter((candidate) => candidate.kind === 's3')) {
      const row = this.bucketRow(place.name);
      row.update({ name: `${position(place)}. ${place.name}`, used: true, heldBytes: place.heldBytes, targetBytes: place.targetBytes, amount: place.targetBytes, detail: StoragePlacesPanel.transferText(place) });
      row.budget.value = place.readBudget;
      row.forget.hidden = true;
      row.copyHere.hidden = false;
      rows.push(row);
    }
    for (const settings of this.rememberedBuckets) {
      const name = StoragePlacesPanel.bucketPlaceName(settings);
      const row = this.bucketRow(name);
      const gibibytes = Number(settings.target) >= 0 && settings.target !== '' ? settings.target : StoragePlacesPanel.DEFAULT_BUCKET_GIB;
      const targetBytes = StoragePlace.parseBytes(`${gibibytes} GiB`);
      row.update({ name, used: false, heldBytes: null, targetBytes, amount: targetBytes, detail: settings.secret ? 'Not in use: tick it to use it again (its chunks stayed there).' : 'Not connected: its key is not remembered on this device. Tick it, then type the key under "Add a bucket".' });
      row.budget.value = settings.readBudget ?? 'free';
      row.forget.hidden = false;
      row.copyHere.hidden = true;
      rows.push(row);
    }
    this.renderExportChoices();
    // Rows move only when the order changed, so one being typed in keeps its focus.
    const wanted = rows.map((row) => row.element);
    if (wanted.length !== list.children.length || wanted.some((element, index) => list.children[index] !== element)) list.replaceChildren(...wanted);
  }

  // Mining a whole partition reads both recall ranges each step: about 20 chunks, once a second.
  static FULL_PARTITION_CHUNKS_PER_SECOND = 20;
  static RATES_EVERY_MS = 5000;

  /**
   * A bucket's rates over the last two minutes (TransferStats, from its S3Client): up and
   * down while busy, how long a read takes, and how many chunks a second mining could read
   * at that pace, `concurrency` at a time, against what a whole partition needs.
   */
  static transferText(place) {
    const transfers = place.store.client?.transfers;
    if (!transfers) return '';
    const up = transfers.summary('up');
    const down = transfers.summary('down');
    const rate = (summary) => (summary.bytesPerSecond === null ? 'none yet' : `${PageView.formatBytes(summary.bytesPerSecond)}/s`);
    const failures = up.failures + down.failures ? `; ${up.failures + down.failures} failed (see the Activity log)` : '';
    const parts = [`In the last two minutes: uploads ${rate(up)}, downloads ${rate(down)} while busy${failures}.`];
    if (down.msPerRequest !== null) {
      const concurrency = place.store.concurrency ?? 1;
      const byLatency = concurrency / (down.msPerRequest / 1000);
      const byBandwidth = down.bytesPerSecond ? down.bytesPerSecond / ConsensusConstants.DATA_CHUNK_SIZE : byLatency;
      const chunksPerSecond = Math.min(byLatency, byBandwidth);
      parts.push(`A read takes about ${Math.round(down.msPerRequest)} ms, so mining could read about ${chunksPerSecond.toFixed(1)} chunks a second from it, ${concurrency} at a time (a whole partition needs about ${StoragePlacesPanel.FULL_PARTITION_CHUNKS_PER_SECOND}).`);
    }
    return parts.join(' ');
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
    if (/storage cap is reached/.test(error.message)) {
      return 'The bucket refused to store more: its account\'s storage cap is reached (B2 keeps 10 GB free while caps are at $0). Delete files from the bucket, or raise the cap in B2\'s web console under "Caps & Alerts"; nothing in the bucket is lost.';
    }
    if (error.capExceeded || /daily cap is used up/.test(error.message)) {
      return 'The bucket refused: its account\'s daily cap is used up (B2 allows 2,500 free downloads a day while caps are at $0). Raise it in B2\'s web console under "Caps & Alerts", or wait until tomorrow; nothing in the bucket is lost.';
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
