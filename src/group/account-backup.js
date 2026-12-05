// src/group/account-backup.js — a member's account (its member key and its shares of pool
// keys) sealed under a passphrase, so it can be kept anywhere public, on Arweave included, and
// opened again from the passphrase alone.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';
import { DataItem, TurboUploader } from '../wallet/bundle.js';

export class AccountBackup {
  /**
   * The passphrase gives both the backup's public ID and its key, so nothing else need be
   * remembered: PBKDF2-SHA256 over the passphrase (`iterations` rounds, so each guess
   * costs real time) gives 64 bytes; the ID is the SHA-256 of the first half (so the
   * published ID says nothing of the key), the AES-GCM key the second half.
   *
   * The salt is fixed, not per person, because the ID must be found from the passphrase
   * alone; so one guess can be tried against every backup at once. That is why a person's
   * own passphrase is checked for strength (strength), and a generated one is offered
   * (generatePassphrase). A memory-hard function (Argon2) would make guesses dearer still;
   * PBKDF2 is what every browser has built in.
   *
   * Backups are public, so anyone may post junk or an old copy under someone's ID:
   * newest() opens every candidate and keeps the one sealed latest that opens.
   */
  constructor({ iterations = AccountBackup.ITERATIONS } = {}) {
    this.iterations = iterations;
  }

  static ITERATIONS = 600_000; // OWASP's figure for PBKDF2-SHA256: about half a second in a browser
  static SALT = 'weave-tab-miner account backup v1';
  static TAG = 'Weave-Account';
  static VERSION = 1;

  /** The passphrase as it is used: Unicode-normalised, with runs of spaces as one, trimmed. */
  static normalized(passphrase) {
    return String(passphrase).normalize('NFKC').replace(/\s+/g, ' ').trim();
  }

  /** { id (base64url, published as the Weave-Account tag), key (AES-GCM CryptoKey) } for `passphrase`. */
  async derive(passphrase) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(AccountBackup.normalized(passphrase)), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(AccountBackup.SALT), iterations: this.iterations }, material, 512));
    const key = await crypto.subtle.importKey('raw', bits.slice(32), 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { id: Bytes.toBase64Url(Sha256.hash(bits.slice(0, 32))), key };
  }

  /**
   * The account (any JSON: { memberKey, keyShares, buckets, and any other fields a tool
   * keeps there, which every tool passes on unchanged }) sealed with the derived key:
   * resolves { id, sealed } where sealed is 12 bytes of IV, then AES-GCM ciphertext. The
   * time sealed goes inside, so newest() can tell an old copy from a new one.
   */
  async seal(derived, account, { now = Date.now() } = {}) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify({ version: AccountBackup.VERSION, sealedAt: now, account }));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(derived.id) }, derived.key, plain));
    return { id: derived.id, sealed: Bytes.concat(iv, ciphertext) };
  }

  /** The { sealedAt, account } a sealed backup holds, or null when it does not open with this key (wrong passphrase, or junk). */
  async open(derived, sealed) {
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: new TextEncoder().encode(derived.id) }, derived.key, sealed.subarray(12));
      const { version, sealedAt, account } = JSON.parse(new TextDecoder().decode(plain));
      return version === AccountBackup.VERSION ? { sealedAt, account } : null;
    } catch {
      return null;
    }
  }

  /** Of several sealed backups found under one ID, the one sealed latest that opens, or null. */
  async newest(derived, candidates) {
    let best = null;
    for (const sealed of candidates) {
      const opened = await this.open(derived, sealed);
      if (opened && (!best || opened.sealedAt > best.sealedAt)) best = opened;
    }
    return best;
  }

  /**
   * A short check of the passphrase that derived `derived`: the start of its backup ID. The
   * ID is public (backups are tagged with it), and the same passphrase always gives the
   * same check, so a person can compare it between devices to catch a typo.
   */
  static checkOf(derived) {
    return derived.id.slice(0, 6);
  }

  /**
   * The newest backup under `derived`'s ID that opens, fetched from Arweave through
   * `gateway` (ArweaveGateway: taggedIds, dataBytes): { sealedAt, account }. Throws, saying
   * which, when none is found or none opens.
   */
  async fetchNewest(derived, gateway) {
    return (await this.fetchAll(derived, gateway))[0];
  }

  /**
   * Every backup under `derived`'s ID that opens, newest first: [{ itemId, sealedAt,
   * account }]. A gateway's search may miss a recent one (each indexes on its own), so a
   * caller can join what several copies hold rather than trust the newest alone. Throws,
   * saying what each gateway gave, when none is found or none opens.
   */
  async fetchAll(derived, gateway) {
    const ids = await gateway.taggedIds(AccountBackup.TAG, derived.id);
    if (!ids.length) {
      // Which gateways searched and found nothing, and why the rest did not answer (refused, GraphQL down), so a blocked network shows plainly.
      const search = gateway.lastTaggedSearch;
      const failed = search?.failures?.length ? `; ${search.failures.length} did not answer:\n  ${search.failures.join('\n  ')}` : '';
      throw new Error(`no backup is found under this passphrase's ID (check ${AccountBackup.checkOf(derived)}): ${search?.answered ?? 'the'} of ${search?.asked ?? 'the'} gateway(s) asked searched and found none (a typo, or a new backup not indexed by them yet)${failed}`);
    }
    const opened = [];
    const findings = [];
    for (const itemId of ids) {
      // Every gateway's copy: one may answer with an error page or nothing yet, another with the data.
      for (const answer of await gateway.dataBytesFromEach(itemId)) {
        const host = answer.gatewayUrl.replace(/^https?:\/\//, '');
        if (answer.error) {
          findings.push(`${itemId.slice(0, 8)}… from ${host}: ${answer.error}`);
          continue;
        }
        const backup = await this.open(derived, answer.bytes);
        if (backup) {
          opened.push({ itemId, ...backup });
          break; // one good copy of an item is enough
        }
        findings.push(`${itemId.slice(0, 8)}… from ${host}: ${await this.explain(derived, answer.bytes)}`);
      }
    }
    if (!opened.length) throw new Error(`backups were found under this passphrase's ID, but none opens with it:\n  ${findings.join('\n  ')}`);
    // What the search saw, kept for a caller to show even when some opened: a newer backup a
    // search missed, or whose copies failed, would otherwise leave an older one standing in silently.
    const search = gateway.lastTaggedSearch;
    this.lastFetch = { found: ids.length, opened: opened.length, searched: search?.answered ?? null, asked: search?.asked ?? null, searchFailures: search?.failures ?? [], findings };
    return opened.sort((left, right) => right.sealedAt - left.sealedAt);
  }

  /**
   * One account from several backups (newest first, as fetchAll gives them): the newest's
   * fields, with every bucket any of them holds (the newest's settings for each, or the
   * first with keys), since a gateway may not show the newest backup yet, and an older one
   * may hold a bucket a later one lacks. Other tools' fields (fillLauncher) come from the
   * newest that has them.
   */
  static joined(backups) {
    const buckets = new Map(); // endpoint, bucket and folder -> settings
    for (const { account } of backups) {
      for (const settings of account.buckets ?? []) {
        const name = `${settings.endpoint}|${settings.bucket}|${(settings.prefix ?? '').replace(/^\/+|\/+$/g, '')}`;
        if (!buckets.has(name) || (!buckets.get(name).secret && settings.secret)) buckets.set(name, settings);
      }
    }
    const fillLauncher = backups.map(({ account }) => account.fillLauncher).find(Boolean);
    return { ...backups[0].account, buckets: [...buckets.values()], ...(fillLauncher ? { fillLauncher } : {}) };
  }

  /** Why `sealed` does or does not open with `derived`, in a few words (for a person finding out why a backup will not open). */
  async explain(derived, sealed) {
    if (sealed.length < 12 + 16) return `${sealed.length} bytes: too short to be a sealed backup`;
    const start = new TextDecoder().decode(sealed.subarray(0, 40));
    if (/^\s*[<{[]/.test(start)) return `${sealed.length} bytes of text, not a sealed backup: ${JSON.stringify(start.slice(0, 30))}…`;
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: new TextEncoder().encode(derived.id) }, derived.key, sealed.subarray(12));
      const { version } = JSON.parse(new TextDecoder().decode(plain));
      return version === AccountBackup.VERSION ? 'opens' : `opens, but is version ${version} (this reads ${AccountBackup.VERSION})`;
    } catch (error) {
      return `${sealed.length} bytes that do not decrypt with this passphrase (${error.name})`;
    }
  }

  /**
   * Seals `account` and sends it to Arweave through Turbo's free tier, as a data item
   * signed by `wallet` (any key: what it carries is sealed) and counted against `budget`
   * (UploadBudget). Resolves the item's id.
   */
  async publish(derived, account, { wallet, budget, uploader = new TurboUploader({ budget }) }) {
    const { sealed } = await this.seal(derived, account);
    if (sealed.length > TurboUploader.FREE_BYTES - 2048) throw new Error(`the sealed account is ${sealed.length} bytes, past Turbo's free 100 KiB; save the account file instead`);
    const item = await new DataItem({ data: sealed, tags: [['Content-Type', 'application/octet-stream'], ['App-Name', 'Weave-Tab-Miner'], [AccountBackup.TAG, derived.id]] }).sign(wallet);
    const receipt = await uploader.upload(item);
    if (receipt.id !== item.id) throw new Error(`Turbo answered for a different id, ${receipt.id}`);
    return item.id;
  }

  /**
   * A rough guess at a passphrase's strength: { bits, weak, advice }. Bits are estimated
   * from its length and the kinds of character in it, less for repeats; under
   * `weakBelowBits` it is called weak. A guess, not a proof: a phrase from a song is weaker
   * than its length says.
   */
  static strength(passphrase, { weakBelowBits = 60 } = {}) {
    const text = AccountBackup.normalized(passphrase);
    const alphabet = AccountBackup.CHARACTER_KINDS.filter(([kind]) => kind.test(text)).reduce((total, [, size]) => total + size, 0);
    // Repeats add little: count at most two characters per distinct one. People's phrases are
    // far from random, so the total is cut by 0.7; a dictionary-based estimate (zxcvbn) would be truer.
    const counted = Math.min(text.length, new Set(text).size * 2);
    const bits = Math.round(counted * Math.log2(Math.max(alphabet, 2)) * 0.7);
    const weak = bits < weakBelowBits;
    return { bits, weak, advice: weak ? 'Someone could guess this by trying many. Make it longer (several unrelated words), or let the page make one for you.' : 'Long enough to resist guessing.' };
  }

  static CHARACTER_KINDS = [[/[a-z]/, 26], [/[A-Z]/, 26], [/[0-9]/, 10], [/[^a-zA-Z0-9\s]/, 32], [/ /, 1]];

  static CONSONANTS = 'bdfghjklmnprstvz';
  static VOWELS = 'aeiou';

  /**
   * A passphrase made from random syllables: `words` words of three consonant-vowel
   * pairs, about 19 bits each (6 words: about 114 bits), easy to say and to copy by hand.
   */
  static generatePassphrase(words = 6) {
    // A byte modulo 16 is exact; modulo 5 favours "a" by 1 in 256, a negligible loss of entropy.
    const random = crypto.getRandomValues(new Uint8Array(words * 6));
    const syllable = (index) => AccountBackup.CONSONANTS[random[index * 2] % 16] + AccountBackup.VOWELS[random[index * 2 + 1] % 5];
    return Array.from({ length: words }, (_, word) => [0, 1, 2].map((part) => syllable(word * 3 + part)).join('')).join(' ');
  }
}
