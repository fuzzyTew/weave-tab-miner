// test/account-backup.test.mjs — an account sealed under a passphrase opens with that passphrase
// alone (from its ID, published, and its key, never), not with another; junk and old copies
// posted under the same ID do not win; weak passphrases are called weak; generated ones are
// strong. Few PBKDF2 rounds here, for speed: the rounds change the cost, not the logic.
// Run: node test/account-backup.test.mjs
import { AccountBackup } from '../src/group/account-backup.js';
import { TestCase } from './test-case.mjs';

class AccountBackupTest extends TestCase {
  async run() {
    const backup = new AccountBackup({ iterations: 1000 });
    const account = { memberKey: 'ab'.repeat(32), keyShares: { f1: '{"share":1}' } };
    const derived = await backup.derive('  lunar  kettle orchard 42 ');
    const again = await backup.derive('lunar kettle orchard 42');
    this.report('one passphrase gives one ID, spaces aside', derived.id === again.id && /^[A-Za-z0-9_-]{43}$/.test(derived.id));
    const { sealed } = await backup.seal(derived, account, { now: 2000 });
    const opened = await backup.open(again, sealed);
    this.report('the passphrase alone opens the account', opened?.account.memberKey === account.memberKey && opened.account.keyShares.f1 === account.keyShares.f1);
    this.report('the sealed bytes do not show the account', !new TextDecoder().decode(sealed).includes(account.memberKey));
    const other = await backup.derive('lunar kettle orchard 43');
    this.report('another passphrase has another ID and opens nothing', other.id !== derived.id && (await backup.open(other, sealed)) === null);

    const older = (await backup.seal(derived, { ...account, keyShares: {} }, { now: 1000 })).sealed;
    const junk = crypto.getRandomValues(new Uint8Array(200));
    const newest = await backup.newest(derived, [junk, sealed, older]);
    this.report('of copies under one ID, junk is skipped and the newest that opens wins', newest?.sealedAt === 2000 && newest.account.keyShares.f1);

    const weak = AccountBackup.strength('password1');
    const strong = AccountBackup.strength('correct horse battery staple');
    this.report('a short common passphrase is called weak, a long one is not', weak.weak && !strong.weak, `${weak.bits} and ${strong.bits} bits`);
    const generated = [1, 2, 3].map(() => AccountBackup.generatePassphrase());
    this.report('generated passphrases are six sayable words, all different, and strong',
      generated.every((phrase) => /^([bdfghjklmnprstvz][aeiou]){3}( ([bdfghjklmnprstvz][aeiou]){3}){5}$/.test(phrase) && !AccountBackup.strength(phrase).weak) && new Set(generated).size === 3, generated[0]);
    this.finish();
  }
}

await new AccountBackupTest().run();
