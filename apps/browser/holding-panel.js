// apps/browser/holding-panel.js — Holding packed data: fetching, packing, saving, restoring, exporting, repacking and sharing chunks.
// Its methods are mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { Bytes } from '../../src/core/bytes.js';
import { ConsensusConstants } from '../../src/core/constants.js';
import { Replica29Layout, ChunkPacker } from '../../src/mining/packing.js';
import { MiningIdentity } from '../../src/mining/identity.js';
import { HeldStorage } from '../../src/mining/held-storage.js';
import { ChunkFiller } from '../../src/network/chunk-filler.js';
import { FetchPacer } from '../../src/network/fetch-pacer.js';
import { RememberedField } from './remembered-field.js';
import { ChunkShareBridge } from '../../src/storage/chunk-share.js';
import { PackedChunkStore, PackedChunkArchive } from '../../src/storage/chunk-store.js';
import { StorageAllowance } from '../../src/storage/storage-allowance.js';
import { ThroughputMeter } from '../../src/core/throughput-meter.js';
import { PageView } from './page-view.js';

export class HoldingPanel {
  /**
   * Holding packed data: fetching and packing it (ChunkFiller), saving and restoring it
   * in browser storage, the storage allowance, export and import, repacking for another
   * address, and sharing chunks with other copies of the page. Methods mixed into the app.
   */

  // ---- browser storage ----

  // Chunks kept in memory at once (64 × 256 KiB = 16 MiB); the rest are read from storage.
  static RESIDENT_CHUNKS = 64;

  heldStorageFor(identity) {
    return new HeldStorage({ loadChunk: (offset) => this.store.loadOne(identity.address, offset), loadChunks: (offsets) => this.store.loadSome(identity.address, offsets), residentLimit: HoldingPanel.RESIDENT_CHUNKS });
  }

  async restoreStoredChunks() {
    // Stand-in packing is never saved, so anything stored is real packing.
    // Only which chunks are saved (the saved index): the chunks themselves are read from
    // storage when a step needs them.
    await this.store.countHeld();
    this.storage.addSavedIndex(await this.store.savedIndex(this.identity.address));
    const restored = this.storage.chunkCount;
    if (restored) {
      this.view.log(`restored ${restored} packed chunk${restored === 1 ? '' : 's'} saved ${this.storagePlacesText}`, 'good');
      this.view.setText('holdStatus', `Holding ${restored} packed chunk${restored === 1 ? '' : 's'} saved ${this.storagePlacesText} earlier.`);
      this.choosePartitionWithMostHeld();
    }
    await this.refreshStorageNote();
  }

  /** Mining tries one partition; pick the one holding the most chunks, if the current holds none. */
  choosePartitionWithMostHeld() {
    if (this.storage.bytesInPartition(this.partitionNumber) > 0) return;
    const [best] = this.storage.partitionsHeld().sort((left, right) => right[1] - left[1]);
    if (!best) return;
    const chunkCount = best[1] / ConsensusConstants.DATA_CHUNK_SIZE;
    this.view.elements.partitionInput.value = best[0];
    this.view.log(`partition set to ${best[0]}, where ${chunkCount} held chunk${chunkCount === 1 ? ' is' : 's are'}`);
  }

  /** Lists every address with chunks saved here, each with a button to mine for it. */
  async refreshSavedAddresses() {
    const list = this.view.elements.savedAddresses;
    const saved = await this.store.addresses();
    list.replaceChildren(...saved.map(({ address, chunkCount }) => {
      const item = document.createElement('li');
      const current = address === this.identity?.address;
      item.append(`${current ? 'This address' : 'Saved here'}: ${address}, ${chunkCount} chunk${chunkCount === 1 ? '' : 's'}`);
      const addButton = (label, action) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.addEventListener('click', action);
        item.append(button);
      };
      if (!current) {
        addButton('Mine for it', () => {
          this.view.elements.addressInput.value = address;
          this.useAddress();
        });
        if (this.identity && !this.identity.verificationOnly) addButton('Repack for this address', () => this.repackFrom(address));
      }
      addButton('Delete', () => this.deleteSaved(address, chunkCount));
      return item;
    }));
  }

  /**
   * Turns chunks saved for another address into chunks for this one, with no download:
   * unpacking and packing are both XORs with entropy (ChunkPacker.repackChunks).
   */
  async repackFrom(address, { deleteOriginals = false } = {}) {
    this.view.setText('holdStatus', 'Waiting for RandomX to be ready…');
    await this.randomxReady;
    if (!this.usingRealRandomx) {
      this.view.setText('holdStatus', 'Repacking needs real RandomX, which this browser could not start.');
      return;
    }
    const offsets = await this.store.offsets(address);
    const started = performance.now();
    const target = this.identity;
    let repackedCount = 0;
    // A batch at a time from storage, so a large set never sits in memory whole.
    for (let start = 0; start < offsets.length; start += ChunkFiller.BATCH_SIZE) {
      const batch = await this.store.loadSome(address, offsets.slice(start, start + ChunkFiller.BATCH_SIZE));
      const repacked = await ChunkPacker.repackChunks({
        entries: batch, fromIdentity: MiningIdentity.fromAddress(address), toIdentity: target, entropySource: this.entropySource,
        onEntropy: (done, total) => this.view.setText('holdStatus', `Repacking chunks ${start + 1}–${start + batch.length} of ${offsets.length}: entropy ${done} of ${total}…`),
      });
      if (target !== this.identity) return; // the person switched identity meanwhile
      for (const [offset, chunk] of repacked) this.storage.add(offset, chunk);
      await this.saveChunks(repacked);
      repackedCount += repacked.length;
    }
    if (deleteOriginals) await this.store.deleteAddress(address);
    this.choosePartitionWithMostHeld();
    this.view.setText('holdStatus', `Repacked ${repackedCount} chunks from ${address.slice(0, 8)}… for this address in ${((performance.now() - started) / 1000).toFixed(0)} s.${deleteOriginals ? '' : ' The originals are still saved; delete them if you no longer need them.'}`);
    this.view.log(`repacked ${repackedCount} chunks from ${address} for ${this.identity.address}`, 'good');
    await this.refreshStorageNote();
  }

  /**
   * Before mining, moves every chunk saved for other addresses to this one, so all the
   * storage counts: repacked for this address, then the old copies deleted (they can be
   * repacked back the same way). Not for verification-only identities, which never pack.
   */
  async repackEverythingForThisAddress() {
    if (this.identity.verificationOnly || !this.usingRealRandomx) return;
    const others = (await this.store.addresses()).filter(({ address }) => address !== this.identity.address);
    for (const { address, chunkCount } of others) {
      this.view.log(`moving ${chunkCount} chunks packed for ${address.slice(0, 8)}… to this address before mining`);
      await this.repackFrom(address, { deleteOriginals: true });
    }
  }

  async deleteSaved(address, chunkCount) {
    if (!confirm(`Delete ${chunkCount} packed chunks saved for ${address}?`)) return;
    await this.store.deleteAddress(address);
    if (address === this.identity?.address) this.storage = this.heldStorageFor(this.identity);
    this.view.log(`deleted ${chunkCount} saved chunks for ${address}`);
    await this.refreshStorageNote();
  }

  /** From a copy on disk: open the website copy, which sends its saved chunks here. */
  async bringChunksFromWebsite() {
    this.view.setText('holdStatus', 'Opening the website copy; agree there to send its chunks…');
    try {
      const received = await ChunkShareBridge.receive({
        sourceUrl: localStorage.getItem('weave-tab-miner.share-source') ?? ChunkShareBridge.DEFAULT_SOURCE_URL,
        saveBatch: async (address, entries) => {
          if (!(await this.store.save(address, entries))) throw new Error('the storage places did not keep them all (full, or one refused; see Activity)');
          if (address === this.identity?.address) for (const [offset] of entries) this.storage.addOnDisk(offset);
        },
        onOffer: (addresses) => this.view.log(`the website copy offers ${addresses.map(({ address, chunkCount }) => `${chunkCount} for ${address.slice(0, 8)}…`).join(', ') || 'nothing'}`),
        onProgress: (counts) => this.view.setText('holdStatus', `Received ${Object.values(counts).reduce((sum, count) => sum + count, 0)} chunks…`),
      });
      const total = Object.values(received).reduce((sum, count) => sum + count, 0);
      this.view.setText('holdStatus', total ? `Brought over ${total} packed chunks; they are saved here now.` : 'The website copy had no saved chunks.');
      this.view.log(`brought ${total} chunks from the website copy`, 'good');
      this.choosePartitionWithMostHeld();
      await this.refreshStorageNote();
    } catch (error) {
      this.view.setText('holdStatus', `Nothing brought over: ${error.message}`);
      this.view.log(`chunk sharing failed: ${error.message}`, 'error');
    }
  }

  /** In a window opened by another copy asking for chunks: say so and wait for consent. */
  async offerShare() {
    const addresses = await this.store.addresses();
    const total = addresses.reduce((sum, { chunkCount }) => sum + chunkCount, 0);
    this.view.elements.shareRequest.hidden = false;
    this.view.setText('shareRequestNote', `It would receive ${total} packed chunks (${PageView.formatBytes(total * ConsensusConstants.DATA_CHUNK_SIZE)}) for ${addresses.length} address${addresses.length === 1 ? '' : 'es'}. Packed chunks are public data, so nothing secret is shared; no key is ever sent.`);
    this.view.elements.sendChunksButton.addEventListener('click', async () => {
      this.view.elements.sendChunksButton.disabled = true;
      const sent = await ChunkShareBridge.send({ store: this.store, onProgress: (count) => this.view.setText('shareRequestNote', `Sent ${count} of ${total}…`) });
      this.view.setText('shareRequestNote', `Sent ${sent} chunks. You can close this window.`);
    }, { once: true });
  }

  /**
   * Saves this address's packed chunks to a file, a batch at a time (a few GB never sit in
   * memory). Above STREAM_TO_FILE_BYTES, where the browser can write a chosen file directly
   * (the File System Access API), it streams there, asking where to save; otherwise the
   * batches become one download. Progress and any failure show in the Hold data status.
   */
  static STREAM_TO_FILE_BYTES = 256 * 2 ** 20;

  async exportChunks() {
    // One place only (this browser unless another is picked): exporting from a bucket
    // downloads everything in it, which costs and counts against a provider's daily caps.
    const place = this.store.place(this.view.elements.exportPlaceInput.value) ?? this.browserPlace;
    const offsets = this.identity ? await place.store.offsets(this.identity.address) : [];
    if (!offsets.length) {
      this.view.setText('holdStatus', `Nothing saved in ${place.name} for this address to export. Only real (RandomX) packing is saved.`);
      return;
    }
    if (place.kind === 's3' && this.exportConfirmedFor !== place.name) {
      this.exportConfirmedFor = place.name;
      this.view.setText('holdStatus', `Exporting from ${place.name} downloads ${PageView.formatBytes(offsets.length * ConsensusConstants.DATA_CHUNK_SIZE)} in ${offsets.length.toLocaleString()} requests: that can cost, and counts against the provider's daily caps (B2: 2,500 free a day). To put this browser's chunks in the bucket, use "Copy this browser's chunks here" in its row instead. Press Export again to go ahead.`);
      return;
    }
    this.exportConfirmedFor = null;
    const address = this.identity.address;
    const fileName = PackedChunkArchive.fileName(address, offsets.length);
    const size = PageView.formatBytes(offsets.length * ConsensusConstants.DATA_CHUNK_SIZE);
    const onProgress = (done, total) => this.view.setText('holdStatus', `Exporting: ${done.toLocaleString()} of ${total.toLocaleString()} chunks (${size} in all)…`);
    const parts = PackedChunkArchive.parts(address, offsets, (wanted) => place.store.loadSome(address, wanted), { onProgress });
    try {
      if (window.showSaveFilePicker && offsets.length * ConsensusConstants.DATA_CHUNK_SIZE > HoldingPanel.STREAM_TO_FILE_BYTES) {
        let handle;
        try {
          handle = await window.showSaveFilePicker({ suggestedName: fileName });
        } catch (error) {
          if (error.name === 'AbortError') {
            this.view.setText('holdStatus', 'Export cancelled.');
            return;
          }
          throw error;
        }
        const writable = await handle.createWritable();
        try {
          for await (const part of parts) await writable.write(part);
          await writable.close();
        } catch (error) {
          await writable.abort().catch(() => {});
          throw error;
        }
      } else {
        const collected = [];
        for await (const part of parts) collected.push(part);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob(collected, { type: 'application/octet-stream' }));
        link.download = fileName;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 600000);
      }
      this.view.setText('holdStatus', `Exported ${offsets.length.toLocaleString()} packed chunks (${size}) as ${fileName}.`);
      this.view.log(`exported ${offsets.length} packed chunks as ${fileName}`, 'good');
    } catch (error) {
      this.view.setText('holdStatus', `Export stopped: ${error.message}. Nothing was lost; try again, or free disk space if the browser ran out.`);
      this.view.log(`export failed: ${error.message}`, 'error');
    }
  }

  /** Loads an exported file, a batch at a time, into this browser's storage. */
  async importChunks() {
    const [file] = this.view.elements.importChunksInput.files;
    if (!file) return;
    this.view.elements.importChunksInput.value = '';
    let address = null;
    let imported = 0;
    try {
      for await (const batch of PackedChunkArchive.batches(file)) {
        address = batch.address;
        if (!(await this.store.save(address, batch.entries))) throw new Error('the storage places did not keep them all (full, private browsing, or a bucket refused; see Activity)');
        if (address === this.identity?.address) for (const [offset] of batch.entries) this.storage.addOnDisk(offset);
        imported += batch.entries.length;
        this.view.setText('holdStatus', `Importing: ${imported.toLocaleString()} chunks so far…`);
      }
      if (address === this.identity?.address) {
        this.choosePartitionWithMostHeld();
        this.view.setText('holdStatus', `Imported ${imported.toLocaleString()} packed chunks for this address.`);
      } else {
        this.view.setText('holdStatus', `Imported ${imported.toLocaleString()} packed chunks for ${address}. They only work for that address: use "Mine for it" below.`);
      }
      this.view.log(`imported ${imported} packed chunks for ${address} from ${file.name}`, 'good');
    } catch (error) {
      const kept = imported ? ` The ${imported.toLocaleString()} chunks before that were kept.` : '';
      this.view.setText('holdStatus', `Import stopped: ${error.message}.${kept}`);
      this.view.log(`import of ${file.name} failed: ${error.message}`, 'error');
    }
    await this.refreshStorageNote();
    this.refreshSummary();
  }

  /** Saves packed chunks for this address; resolves whether they were saved (stand-in packing never is). */
  async saveChunks(entries) {
    if (!this.usingRealRandomx) return false;
    const count = `${entries.length} packed chunk${entries.length === 1 ? '' : 's'}`;
    this.view.setText('packStatus', `Packed; saving ${count} ${this.storagePlacesText}…`);
    const heldBefore = new Map(this.store.places.map((place) => [place, place.heldBytes]));
    this.lastSaveFailed = !(await this.store.save(this.identity.address, entries));
    const where = this.store.places.filter((place) => place.heldBytes > heldBefore.get(place)).map((place) => place.name).join(' and ') || 'nowhere';
    this.view.setText('packStatus', this.lastSaveFailed ? `Packed ${count}, but not all were saved (${where} took some): the reason is in the Activity log.` : `Packed and saved ${count} in ${where}.`);
    if (!this.lastSaveFailed) {
      this.storage.markReloadable(entries.map(([offset]) => offset));
      this.fillMeter.note(entries.length * ConsensusConstants.DATA_CHUNK_SIZE);
      this.view.log(`saved ${count} in ${where}${this.storageKept === false && where.includes('this browser') ? ' (the browser may clear it if disk runs low)' : ''}`);
      const sources = this.gateway.chunkSources.summary();
      if (sources) this.view.log(`chunks served so far, by source (served of asked): ${sources}`);
    }
    await this.refreshStorageNote();
    return !this.lastSaveFailed;
  }

  // ---- how much storage to use ----

  // A new key: settings saved under the first slider were clamped to its 2 GiB range.
  static STORAGE_TARGET_KEY = 'weave-tab-miner.storage-target';
  // "All the browser allows", until the browser says how much that is.
  static TARGET_BEFORE_ALLOWANCE_KNOWN = 2 ** 31;

  /** The browser's allowance and the person's setting (rules in StorageAllowance). */
  get storageAllowance() {
    this.storageAllowanceState ??= new StorageAllowance();
    return this.storageAllowanceState;
  }

  /** The browser's reported allowance in bytes, or null before it is known. */
  get storageQuotaBytes() {
    return this.storageAllowance.quotaBytes;
  }

  /** Bytes to fill toward; the slider's own range stands in before the allowance is known. */
  get storageTargetBytes() {
    return this.storageAllowance.targetBytes ?? HoldingPanel.TARGET_BEFORE_ALLOWANCE_KNOWN;
  }

  /** Bytes a second fetched, packed and saved, over the recent fill (StorageSizing uses it). */
  get fillMeter() {
    this.fillMeterState ??= new ThroughputMeter();
    return this.fillMeterState;
  }

  /** Remembers the storage setting ("max" or bytes) and fills toward it. */
  setStorageTarget(setting) {
    this.storageAllowance.setting = setting;
    try {
      localStorage.setItem(HoldingPanel.STORAGE_TARGET_KEY, String(setting));
    } catch {
      // Not remembered; applies to this visit.
    }
    this.renderStoragePlaces();
    this.fillStorageInBackground();
  }

  /**
   * Restores this browser's storage setting: a number of bytes, or "max" (the default): all
   * the browser allows, which grows when the browser allows more. Its row (StoragePlaceRow,
   * from renderStoragePlaces) shows and changes it.
   */
  setUpStorageSetting() {
    try {
      this.storageAllowance.setting = StorageAllowance.parseSetting(localStorage.getItem(HoldingPanel.STORAGE_TARGET_KEY));
    } catch {
      // Storage refused: the default applies each visit.
    }
    this.renderStoragePlaces();
  }

  /**
   * Holding data is the slow part of mining and worth having before mining starts, so
   * with a live block loaded the tab fetches toward the places' amounts in the background,
   * mining or not (packing shares the CPU with mining, slowing each step a little;
   * storage is by far the larger factor). Quick start fetches its own first batch.
   */
  async fillStorageInBackground() {
    if (this.holdStopper || this.quickStarting || this.blockOrigin !== 'live' || !this.identity || !this.chunksToReachTarget()) return;
    this.view.log(`filling storage toward ${PageView.formatBytes(this.storageTargetBytes)} in the background`);
    await this.holdChunks();
  }

  /** What this browser allows, for its row: the allowance as the browser reports it, or nothing before it is known. */
  browserAllowanceText() {
    const allowance = this.storageAllowance;
    if (!allowance.quotaBytes) return '';
    return allowance.quotaFloats
      ? `Chrome now reports ${PageView.formatBytes(allowance.quotaBytes)}, a figure that grows as chunks are saved.`
      : `This browser allows about ${PageView.formatBytes(allowance.quotaBytes)} (the last tenth is left free).`;
  }

  /**
   * Chunks still to fetch: the room left in every place (this browser's up to "Storage to
   * use in this browser", each bucket's up to its own amount), or the network's limit (a
   * localnet's) if lower.
   */
  chunksToReachTarget() {
    this.browserPlace.targetBytes = this.storageTargetBytes; // follows this browser's Amount slider
    const room = Math.floor(this.store.roomBytes / ConsensusConstants.DATA_CHUNK_SIZE);
    const limit = this.network.heldChunkLimit;
    return Math.max(0, limit === null || limit === undefined ? room : Math.min(room, limit - this.storage.chunkCount));
  }

  /**
   * Asks the browser to keep this site's storage: then it is not cleared when space runs
   * low, and Firefox raises the site's limit from 10 GiB (or a tenth of the disk) to up to
   * half the free disk. Chrome decides silently; Firefox may ask the person. The slider
   * then shows the new limit.
   */
  async askToKeepStorage() {
    this.storageKeepAsked = true;
    this.storageKept = await PackedChunkStore.persist();
    if (this.storageKept !== null) this.view.log(this.storageKept ? 'the browser keeps this site\'s storage' : 'the browser did not agree to keep this site\'s storage; it may clear it when space runs low, and may keep its limit low', this.storageKept ? 'good' : 'warn');
    await this.refreshStorageNote();
  }

  async refreshStorageNote() {
    this.renderStoragePlaces();
    if (!this.store.places.includes(this.browserPlace)) {
      this.view.elements.keepStorageButton.hidden = true;
      this.view.setText('storageNote', `Not used for chunks now (its ${PageView.formatBytes(this.browserPlace.heldBytes)} stay here); tick it to fill it first again.`);
      await this.refreshSavedAddresses();
      this.refreshSummary();
      return;
    }
    if (this.storageKept === undefined) this.storageKept = await PackedChunkStore.persisted();
    this.view.elements.keepStorageButton.hidden = this.storageKept !== false;
    const estimate = await PackedChunkStore.estimate();
    this.storageAllowance.estimate = estimate ?? null;
    this.renderStoragePlaces();
    const kept = { true: ' The browser keeps it when space runs low.', false: ' The browser may clear it when space runs low; asking it to keep it (below) prevents that, and in Firefox raises the limit.', null: '' }[String(this.storageKept ?? null)];
    const floating = this.storageAllowance.quotaFloats
      ? ' (Chrome reports 10 GiB more than is used, not its real limit, so this grows as chunks are saved.)'
      : '';
    this.view.setText('storageNote', estimate
      ? `This site uses ${PageView.formatBytes(estimate.usage ?? 0)} of browser storage, of ${PageView.formatBytes(estimate.quota ?? 0)} allowed.${floating}${kept}`
      : 'This browser does not report its storage limits.');
    await this.refreshSavedAddresses();
    this.refreshSummary();
  }

  // ---- holding data ----

  static PARTITION_STORAGE_KEY = 'weave-tab-miner.partition';

  /**
   * A partition picked at random once per browser and remembered, so tabs mining with the
   * same (shared) key spread over the weave instead of all packing the same partition:
   * distinct data means more one-chunk tries in all and more range-2 lookups landing on
   * held data. Within the partition, each fetch also starts at a random position.
   */
  browserPartition() {
    if (this.network.seededDataBytes !== null) return 0; // a localnet's data is all at its start
    const partitionCount = Number((this.session.partitionUpperBound + ConsensusConstants.PARTITION_SIZE - 1n) / ConsensusConstants.PARTITION_SIZE);
    let remembered = null;
    try {
      remembered = localStorage.getItem(HoldingPanel.PARTITION_STORAGE_KEY);
    } catch {
      // Storage refused: a fresh random pick each visit still spreads tabs out.
    }
    // The last partition may be partly filled, and the first few hold chunks that do not
    // fill whole buckets (see Replica29Layout.firstBucketAlignedPartition), whose holding is
    // not yet proven on the mainnet; the pick avoids both.
    const first = Replica29Layout.firstBucketAlignedPartition();
    if (remembered !== null && Number(remembered) >= first && Number(remembered) < partitionCount) return Number(remembered);
    const picked = first + Math.floor(Math.random() * Math.max(1, partitionCount - 1 - first));
    try {
      localStorage.setItem(HoldingPanel.PARTITION_STORAGE_KEY, String(picked));
    } catch {
      // Not remembered; used for this visit.
    }
    this.view.log(`partition ${picked} picked for this browser, out of ${partitionCount}, so tabs sharing a key hold different data`);
    return picked;
  }

  get partitionNumber() {
    return Number(this.view.elements.partitionInput.value || 0);
  }

  packingProgress(done, total) {
    this.view.setText('packStatus', `Packing: entropy ${done} of ${total} (about a second each; chunks at the same position reuse them)…`);
  }

  /** Fetches and packs toward the storage slider's setting, or `chunkCount` chunks if given. */
  async holdChunks({ chunkCount = null } = {}) {
    if (this.holdStopper) {
      this.view.setText('holdStatus', 'Already fetching; "Stop early" ends it.');
      return;
    }
    // Asked once, as data is first fetched, unless already asked from the storage note.
    if (!this.storageKeepAsked) await this.askToKeepStorage();
    if (!this.identity || !this.session) {
      this.view.log('pick an identity and load a block first', 'warn');
      return;
    }
    await this.randomxReady;
    if (this.identity.verificationOnly && !(this.blockOrigin === 'sample' && this.identity.address === this.block.reward_addr)) {
      this.view.setText('holdStatus', 'This address belongs to the sample block\'s miner and is for checking only: packing for it would only help them. Use the shared key, generate one, or load your own.');
      return;
    }
    if (this.blockOrigin === 'sample') {
      await this.holdSampleChunks(chunkCount ?? 1);
    } else {
      const wanted = chunkCount ?? this.chunksToReachTarget();
      if (!wanted) {
        this.view.setText('holdStatus', `Already holding ${PageView.formatBytes(this.storage.byteCount)}, and every place is at its amount (${this.store.places.map((place) => `${place.name}: ${PageView.formatBytes(place.heldBytes)}`).join('; ')}). Raise an amount under "Where chunks are kept", or add a bucket, to hold more${this.storageAllowance.setting === 'max' ? '; this browser\'s is at the most it allows (a browser setting, or more free disk, raises that)' : ''}.`);
        return;
      }
      this.holdStoppedByPerson = false;
      const heldBefore = this.storage.chunkCount;
      this.fillMeter.start();
      await this.holdLiveChunks(wanted);
      // Time between fills (stopped, or waiting for a larger allowance) is not fill time.
      if (!this.chunksToReachTarget() || this.holdStoppedByPerson) this.fillMeter.restart();
      if (this.storage.chunkCount > heldBefore) this.continueFillingIfAllowedMore(chunkCount);
    }
    this.renderStoragePlaces();
    this.refreshSummary();
  }

  /**
   * Chrome reports a site's quota as what it uses plus 10 GiB (hiding private browsing),
   * not its real limit (about 60% of the disk), so the figure rises as chunks are saved.
   * With the slider at its end, a fill toward it goes on while the figure keeps rising,
   * and stops when the person stops it, a save fails (the real limit), it no longer grows,
   * or a fill adds nothing (the caller checks that, so this cannot loop on an empty fill).
   */
  continueFillingIfAllowedMore(chunkCount) {
    if (chunkCount !== null || this.storageAllowance.setting !== 'max' || this.holdStoppedByPerson || this.lastSaveFailed) return;
    if (!this.chunksToReachTarget()) return;
    this.view.log(`the browser now allows about ${PageView.formatBytes(this.storageQuotaBytes)}; filling on toward it`);
    setTimeout(() => this.fillStorageInBackground(), 0);
  }

  /**
   * The sample block's recall chunks, packed for this address: `chunkCount` of its one or
   * two (one by default: the sample shows packing; the second only doubles the wait).
   */
  async holdSampleChunks(chunkCount) {
    const proofs = [['poa', 'recall_byte'], ['poa2', 'recall_byte2']];
    if (this.identity.address === this.block.reward_addr) {
      // The block carries the packed sub-chunk its own miner used, for its own address:
      // real packed data with no packing work, though only that one sub-chunk of each chunk.
      const subChunkIndex = Number(Bytes.toBigInt(Bytes.fromBase64Url(this.block.nonce))) % ConsensusConstants.SUB_CHUNK_COUNT;
      for (const [proof, byteField] of proofs) {
        const packedChunk = new Uint8Array(ConsensusConstants.DATA_CHUNK_SIZE);
        packedChunk.set(Bytes.fromBase64Url(this.block[proof].chunk), subChunkIndex * ConsensusConstants.SUB_CHUNK_SIZE);
        this.storage.add(Replica29Layout.bucketEndOffsetForByte(BigInt(this.block[byteField])), packedChunk);
      }
      this.view.setText('holdStatus', `Holding the block's own packed sub-chunk ${subChunkIndex} of each recall chunk, exactly as its miner held them.`);
      return;
    }
    // Approximation: below the strict data split threshold a chunk's entropy comes from its
    // own end offset, which the block's proof gives only with the block's start offset; the
    // bucket's end is used, so packing there differs from a real miner's (mining still runs).
    const chunks = proofs.slice(0, chunkCount).map(([proof, byteField]) => ({
      bytes: Bytes.fromBase64Url(this.block[proof].unpacked_chunk),
      endOffset: Replica29Layout.bucketEndOffsetForByte(BigInt(this.block[byteField])),
    }));
    await this.chunkFiller().packAndHold(chunks);
  }

  static KEPT_ENTROPIES = 32;

  showFetchProgress(progress, heldSoFar) {
    const { elements } = this.view;
    elements.holdProgress.hidden = false;
    elements.holdProgress.value = isFinite(progress.wanted) ? progress.fetched / progress.wanted : 0;
    this.lastFetchBytesPerSecond = progress.bytesPerSecond; // for saying whether fetching or packing sets the pace
    const left = isFinite(progress.secondsLeft) ? `, about ${PageView.formatDuration(progress.secondsLeft)} left` : '';
    const skipped = progress.skipped ? `; skipped ${progress.skipped} that no source had` : '';
    const pace = this.fetchPacer ? `, ${this.fetchPacer.concurrency} at once${this.fetchPacer.bytesPerSecondCap ? `, capped at ${PageView.formatBytes(this.fetchPacer.bytesPerSecondCap)}/s` : ''}` : '';
    this.view.setText('holdStatus', `Fetched ${progress.fetched} of ${isFinite(progress.wanted) ? progress.wanted : 'as many as the places take'} chunks (${PageView.formatBytes(progress.bytes)}) at ${PageView.formatBytes(progress.bytesPerSecond)}/s${pace}${left}${skipped}. Packed and saved: ${heldSoFar}.`);
  }

  static DOWNLOAD_CAP_KEY = 'weave-tab-miner.download-cap';

  /** The download cap the person set in Settings, in bytes a second, or null for none. */
  downloadCapBytesPerSecond() {
    this.downloadCapField ??= new RememberedField({ input: this.view.elements.downloadCapInput, key: HoldingPanel.DOWNLOAD_CAP_KEY });
    const megabytes = Number(this.downloadCapField.value);
    return megabytes > 0 ? megabytes * 1e6 : null;
  }

  static MOST_REQUESTS_KEY = 'weave-tab-miner.most-chunk-requests';
  static MOST_REQUESTS_DEFAULT = 24;

  /** The most chunk requests to keep in flight, as set in Settings (24 when unset). */
  mostChunkRequests() {
    this.mostRequestsField ??= new RememberedField({ input: this.view.elements.mostRequestsInput, key: HoldingPanel.MOST_REQUESTS_KEY });
    const most = Math.round(Number(this.mostRequestsField.value));
    return most >= 1 ? Math.min(most, 256) : HoldingPanel.MOST_REQUESTS_DEFAULT;
  }

  /** Fetches, packs, holds and saves up to `wanted` chunks of this partition (ChunkFiller), showing progress. */
  async holdLiveChunks(wanted) {
    const partitionStart = BigInt(this.partitionNumber) * ConsensusConstants.PARTITION_SIZE;
    if (partitionStart >= this.session.partitionUpperBound) {
      this.view.log(`partition ${this.partitionNumber} is past the end of the weave`, 'error');
      return;
    }
    if (this.network.isMainnet && this.partitionNumber < Replica29Layout.firstBucketAlignedPartition()) {
      this.view.log(`partition ${this.partitionNumber} holds the weave's oldest data, whose chunks do not fill whole 256 KiB buckets; they are held by their own ends, which has not yet been seen to make a mainnet block`, 'warn');
    }
    const stopper = new AbortController();
    this.holdStopper = stopper;
    this.view.elements.stopHoldButton.hidden = false;
    let outcome = { held: 0, aborted: false, lastProgress: null };
    try {
      outcome = await this.chunkFiller().fill({ partitionNumber: this.partitionNumber, partitionUpperBound: this.session.partitionUpperBound, wanted, signal: stopper.signal });
    } finally {
      this.view.elements.stopHoldButton.hidden = true;
      this.view.elements.holdProgress.hidden = true;
      this.holdStopper = null;
    }
    const { held, aborted, lastProgress } = outcome;
    const speed = lastProgress ? ` at ${PageView.formatBytes(lastProgress.bytesPerSecond)}/s` : '';
    this.view.setText('holdStatus', held
      ? `Holding ${held} new chunk${held === 1 ? '' : 's'}${aborted ? ' (stopped early)' : ''}, fetched${speed}, packed and saved.`
      : 'No chunks could be fetched.');
  }

  /** A ChunkFiller for this identity and storage, reporting to the page and saving to this browser. */
  chunkFiller() {
    // As many requests at once as raise the rate, up to the person's most (a browser holds about 6 per host, so more pays only across many sources), under their cap.
    this.fetchPacer = new FetchPacer({ startConcurrency: 6, maxConcurrency: this.mostChunkRequests(), bytesPerSecondCap: this.downloadCapBytesPerSecond() });
    return new ChunkFiller({
      pacer: this.fetchPacer,
      // Packing entropies kept between batches (EntropyCache: 256 MiB); a device reporting under 4 GB goes without.
      entropyCacheEntries: (navigator.deviceMemory ?? 8) >= 4 ? 32 : 0,
      gateway: this.gateway, network: this.network, identity: this.identity, entropySource: this.entropySource, storage: this.storage,
      save: (entries) => this.saveChunks(entries),
      onProgress: (progress, heldSoFar) => this.showFetchProgress(progress, heldSoFar),
      onSkip: (weaveByte, error) => this.view.log(`skipping the chunk at byte ${weaveByte}: no source had it (${error.message.split('\n')[1] ?? error.message})`, 'warn'),
      onPackProgress: (done, total) => this.packingProgress(done, total),
      onProofsUnplaced: (error) => this.view.log(`checking chunks' proofs against themselves only, not their blocks: ${error.message}`, 'warn'),
      onBatchHeld: ({ count, seconds }) => {
        // Fetching runs one batch ahead of packing, so the slower of the two sets the pace of filling.
        const packBytesPerSecond = count * ConsensusConstants.DATA_CHUNK_SIZE / Math.max(seconds, 0.001);
        const fetchBytesPerSecond = this.lastFetchBytesPerSecond ?? Infinity;
        const pace = fetchBytesPerSecond < packBytesPerSecond
          ? `Fetching sets the pace (${PageView.formatBytes(fetchBytesPerSecond)}/s): packing waits for chunks.`
          : 'Packing sets the pace: fetching waits for it.';
        this.view.setText('packStatus', `Packed ${count} chunk${count === 1 ? '' : 's'} in ${seconds.toFixed(0)} s, ${PageView.formatBytes(packBytesPerSecond)}/s${this.usingRealRandomx ? '' : ' with stand-in packing, which is not saved'}. ${pace}`);
        this.view.log(`packed ${count} chunks for ${this.identity.address.slice(0, 8)}…`, 'good');
      },
    });
  }

  stopHolding() {
    this.holdStoppedByPerson = true;
    this.holdStopper?.abort();
    this.view.setText('holdStatus', 'Stopping: requests already sent will finish, then what arrived is packed and saved.');
  }
}
