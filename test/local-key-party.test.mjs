// test/local-key-party.test.mjs — a founder key, held whole, signs through the same interface as
// a committee's party and refuses what its policy refuses.
// Run: node test/local-key-party.test.mjs
import { PoolLedger } from '../src/group/pool-ledger.js';
import { LocalKeyParty } from '../src/network/local-key-party.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';

class LocalKeyPartyTest extends TestCase {
  async run() {
    const key = Secp256k1Key.generate();
    const party = new LocalKeyParty({ key, guard: null, problemWith: () => 'no blocks here', transactionProblemWith: (transaction) => (BigInt(transaction.quantity) > 10n ** 12n ? 'more than the ledger allows' : null) });
    const transaction = PoolLedger.withdrawalTransaction({ memberId: 'm', wallet: 'W'.repeat(43), winston: 10n ** 9n, anchor: 'A'.repeat(64), rewardWinston: 10n ** 7n });
    const signed = await party.signTransaction(transaction, ['ignored']);
    this.report('it signs a transaction its policy allows', /^[A-Za-z0-9_-]{43}$/.test(signed.id) && signed.signature.length > 0 && signed.quantity === transaction.quantity);
    const refused = await party.signTransaction({ ...transaction, quantity: String(10n ** 13n) }).catch((error) => error.message);
    this.report('and refuses one its policy refuses, saying why', refused === 'more than the ledger allows');
    this.report('a block its check refuses is refused too', (await party.sign({}).catch((error) => error.message)) === 'no blocks here');
    this.finish();
  }
}

await new LocalKeyPartyTest().run();
