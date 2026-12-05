// apps/browser/account-panel.js — this member's account (its member key, and its shares of pool
// keys) kept in this browser by default, and, if the person wants, backed up sealed under a
// passphrase: on Arweave (free at this size, through Turbo), or as a file. Its methods are
// mixed into BrowserNodeApp (see app.js), so `this` is the app.
import { AccountBackup } from '../../src/group/account-backup.js';
import { Bytes } from '../../src/core/bytes.js';
import { ArweaveWallet } from '../../src/wallet/wallet.js';
import { BundledResources } from './resources.js';
import { GroupPanel } from './group-panel.js';
import { StoragePlacesPanel } from './storage-places-panel.js';

export class AccountPanel {
  /**
   * Nothing here is required: the account lives in this browser, and earnings with it,
   * with no passphrase asked of anyone. A backup is offered for when this browser's data
   * may be lost. Backing up once keeps the passphrase's derived key (never the passphrase)
   * in this browser's pool secrets, so the backup is renewed by itself when this member
   * comes to hold a new share of a pool key (renewAccountBackup).
   */
  static BACKUP_KEY = 'account-backup-key'; // in poolSecrets: { id, key (CryptoKey), shareCount }
  static OTHER_FIELDS_KEY = 'account-other-fields'; // in poolSecrets: fields other tools keep in the account, passed on unchanged
  static FILE_KIND = 'weave-tab-miner account';

  get accountBackup() {
    this.accountBackupState ??= new AccountBackup();
    return this.accountBackupState;
  }

  setUpAccountPanel() {
    const elements = this.view.elements;
    elements.accountPassphraseInput.addEventListener('input', () => this.showPassphraseStrength());
    elements.showPassphraseInput.addEventListener('change', (event) => { elements.accountPassphraseInput.type = event.target.checked ? 'text' : 'password'; });
    elements.restoreAccountFileInput.addEventListener('change', (event) => this.restoreAccountFromFile(event.target.files[0]));
    this.showKeptBackupCheck();
  }

  setAccountStatus(text) {
    this.view.setText('accountStatus', text);
  }

  showPassphraseStrength() {
    const passphrase = this.view.elements.accountPassphraseInput.value;
    if (!passphrase.trim()) {
      this.view.setText('accountPassphraseStrength', '');
      return;
    }
    const { bits, advice } = AccountBackup.strength(passphrase);
    this.view.setText('accountPassphraseStrength', `About ${bits} bits. ${advice}`);
  }

  /** "Make one for me": a generated passphrase, shown, with what to do with it. */
  makePassphrase() {
    const elements = this.view.elements;
    elements.accountPassphraseInput.value = AccountBackup.generatePassphrase();
    elements.accountPassphraseInput.type = 'text';
    elements.showPassphraseInput.checked = true;
    this.showPassphraseStrength();
    this.setAccountStatus('Keep this passphrase somewhere safe (written down, or in a password manager): it is the only way to open the backup. Then back up, or save the account file.');
  }

  /**
   * What the account holds: { memberKey (hex), keyShares: { formation id: share }, buckets:
   * [storage place settings, with their keys where known] }, so a restore brings back the
   * cloud membership, the pool key shares and where the chunks are kept.
   */
  async accountContents() {
    await this.loadMemberKey();
    const keyShares = {};
    for (const name of await this.poolSecrets.keys('share/')) keyShares[name.slice('share/'.length)] = await this.poolSecrets.get(name);
    // Fields other tools keep in the account (the fill launcher's) are passed on unchanged.
    const others = (await this.poolSecrets.get(AccountPanel.OTHER_FIELDS_KEY)) ?? {};
    return { ...others, memberKey: Bytes.toHex(this.memberKey.secretKey), keyShares, buckets: this.bucketSettingsWithKeys };
  }

  /** The passphrase typed, derived; null (and says why) when there is none. */
  async derivedFromPassphrase() {
    const passphrase = this.view.elements.accountPassphraseInput.value;
    if (!passphrase.trim()) {
      this.setAccountStatus('Type a passphrase, or press "Make one for me".');
      return null;
    }
    this.setAccountStatus('Working out the passphrase\'s key (a moment, on purpose: it slows guessing)…');
    const derived = await this.accountBackup.derive(passphrase);
    this.view.setText('accountCheck', `Passphrase check: ${AccountBackup.checkOf(derived)} (the same passphrase always shows the same, here and in the fill launcher).`);
    return derived;
  }

  /** Shows the passphrase check of the backup this browser keeps renewing, if any, so it can be compared elsewhere. */
  async showKeptBackupCheck() {
    const kept = await this.poolSecrets.get(AccountPanel.BACKUP_KEY).catch(() => null);
    if (kept?.id) this.view.setText('accountCheck', `This browser's backup: passphrase check ${AccountBackup.checkOf(kept)}.`);
  }

  /** "Back up on Arweave": sealed under the passphrase, signed and sent to Turbo's free tier; renewed by itself after. */
  async backUpAccount() {
    const derived = await this.derivedFromPassphrase();
    if (!derived) return;
    await this.sendAccountBackup(derived);
  }

  async sendAccountBackup(derived) {
    try {
      const account = await this.accountContents();
      // Any key may sign the item: what it carries is sealed. The shared key needs no setup.
      const wallet = this.identity?.wallet ?? await ArweaveWallet.fromJwk(BundledResources.publicKey().jwk);
      this.setAccountStatus('Sending the sealed account to Arweave (through Turbo)…');
      const itemId = await this.accountBackup.publish(derived, account, { wallet, budget: this.uploadBudget });
      await this.poolSecrets.put(AccountPanel.BACKUP_KEY, { id: derived.id, key: derived.key, shareCount: Object.keys(account.keyShares).length });
      this.setAccountStatus(`Backed up, sealed, as ${itemId}. Your passphrase alone brings it back on any device ("Restore from passphrase"). It is renewed by itself when you come to hold a new share.`);
      this.view.log(`account backed up as ${itemId} (backup id ${derived.id})`, 'good');
    } catch (error) {
      this.setAccountStatus(`Not backed up: ${error.message.split('\n')[0]}. Saving the account file works offline.`);
      this.view.log(`account backup failed: ${error.message}`, 'warn');
    }
  }

  /** After this member comes to hold another share: the backup again, under the key kept from the last one. */
  async renewAccountBackup() {
    const kept = await this.poolSecrets.get(AccountPanel.BACKUP_KEY);
    if (!kept || this.renewingAccountBackup) return;
    const shareCount = (await this.poolSecrets.keys('share/')).length;
    if (shareCount <= kept.shareCount) return;
    this.renewingAccountBackup = true;
    try {
      await this.sendAccountBackup({ id: kept.id, key: kept.key });
    } finally {
      this.renewingAccountBackup = false;
    }
  }

  /** "Save account file": sealed under the passphrase if one is typed, else plain (and said so). */
  async saveAccountFile() {
    const account = await this.accountContents();
    const passphrase = this.view.elements.accountPassphraseInput.value;
    let contents;
    if (passphrase.trim()) {
      const derived = await this.derivedFromPassphrase();
      const { id, sealed } = await this.accountBackup.seal(derived, account);
      contents = { kind: AccountPanel.FILE_KIND, id, sealed: Bytes.toBase64Url(sealed) };
    } else {
      contents = { kind: AccountPanel.FILE_KIND, account };
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(contents)], { type: 'application/json' }));
    link.download = 'weave-tab-miner-account.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    this.setAccountStatus(contents.sealed
      ? 'Saved, sealed under your passphrase: the file and the passphrase together bring the account back.'
      : 'Saved without a passphrase: anyone with this file can act as you in the cloud and use your buckets\' keys, so keep it private (or type a passphrase and save again to seal it).');
  }

  /** "Restore from passphrase": every sealed backup under the passphrase's ID, from Arweave, joined (AccountBackup.joined). */
  async restoreAccount() {
    const derived = await this.derivedFromPassphrase();
    if (!derived) return;
    try {
      // Every backup found, joined: a gateway may not show the newest yet, and an older one may hold a bucket a later one lacks.
      const backups = await this.accountBackup.fetchAll(derived, this.gateway);
      await this.installAccount(AccountBackup.joined(backups));
    } catch (error) {
      this.setAccountStatus(`Not restored: ${error.message.split('\n')[0]}`);
    }
  }

  /** "Restore from file": a sealed file needs the passphrase typed; a plain one does not. */
  async restoreAccountFromFile(file) {
    if (!file) return;
    try {
      const contents = JSON.parse(await file.text());
      if (contents.kind !== AccountPanel.FILE_KIND) throw new Error('this is not an account file of this page');
      let account = contents.account;
      if (contents.sealed) {
        const derived = await this.derivedFromPassphrase();
        if (!derived) return;
        account = (await this.accountBackup.open(derived, Bytes.fromBase64Url(contents.sealed)))?.account;
        if (!account) throw new Error('the passphrase typed does not open this file');
      }
      await this.installAccount(account);
    } catch (error) {
      this.setAccountStatus(`Not restored: ${error.message}`);
    }
  }

  /** Puts a restored account in this browser (its shares beside any held here) and reloads, so this tab speaks as it. */
  async installAccount({ memberKey, keyShares = {}, buckets = [], ...others }) {
    if (!/^[0-9a-f]{64}$/.test(memberKey ?? '')) throw new Error('the account holds no member key');
    await this.poolSecrets.put(AccountPanel.OTHER_FIELDS_KEY, others);
    for (const [formationId, share] of Object.entries(keyShares)) await this.poolSecrets.put(`share/${formationId}`, share);
    if (!(await this.cloudRecords.put(GroupPanel.MEMBER_KEY, memberKey))) throw new Error('this browser would not keep the member key');
    // Buckets join those here; their keys stay for this tab's session unless they were remembered before.
    const known = new Set(this.bucketSettingsWithKeys.map((settings) => StoragePlacesPanel.bucketPlaceName(settings)));
    this.rememberedBuckets.push(...buckets.filter((settings) => settings.endpoint && !known.has(StoragePlacesPanel.bucketPlaceName(settings))));
    this.rememberStoragePlaces();
    this.setAccountStatus(`Restored: ${Object.keys(keyShares).length} share(s) of pool keys and ${buckets.length} bucket(s). Reloading to continue as this member…`);
    setTimeout(() => location.reload(), 1500);
  }
}
