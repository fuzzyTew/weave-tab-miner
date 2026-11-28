// Cross-checks the browser node's wallet and transaction code against arweave-js 1.15.5.
// Run: node test/transactions.test.mjs
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { TestCase } from './test-case.mjs';


class TransactionCrossCheck extends TestCase {
  constructor() {
    super();
    this.moduleUrl = (name) => new URL(`../src/${name}`, import.meta.url).href;
    // arweave-js is CommonJS, so it is loaded with require.
    const require = createRequire(import.meta.url);
    this.arweave = require('arweave').init({});
    this.arweaveMerkle = require('arweave/node/lib/merkle');
  }

  async run() {
    const { Bytes } = await import(this.moduleUrl('core/bytes.js'));
    const { ArweaveWallet } = await import(this.moduleUrl('wallet/wallet.js'));
    const { DataMerkle, DataTransaction } = await import(this.moduleUrl('wallet/transaction.js'));

    // The 256 KiB + 100 size forces the even split of the last two chunks.
    for (const size of [1, 1000, 262144, 262244, 600000, 786432, 1048576 + 5]) {
      const data = new Uint8Array(randomBytes(size));
      const expected = await this.arweaveMerkle.computeRootHash(data);
      this.report(`data_root for ${size} bytes matches arweave-js`, Bytes.equal(DataMerkle.root(data), new Uint8Array(expected)));
    }

    const jwk = await this.arweave.wallets.generate();
    const wallet = await ArweaveWallet.fromJwk(jwk);
    this.report('address from a keyfile matches arweave-js', wallet.address === await this.arweave.wallets.jwkToAddress(jwk), wallet.address);

    const data = new TextEncoder().encode('a small permanent record');
    const anchor = Bytes.toBase64Url(new Uint8Array(randomBytes(48)));
    const tags = [['Content-Type', 'text/plain'], ['App-Name', 'Weave-Tab-Miner']];
    const ours = new DataTransaction({ data, tags, anchor, rewardWinston: 12345678n });

    const theirs = await this.arweave.createTransaction({ data, last_tx: anchor, reward: '12345678' }, jwk);
    for (const [name, value] of tags) theirs.addTag(name, value);
    const theirSignatureData = await theirs.getSignatureData();
    const ourSignatureData = await ours.signatureData(wallet.ownerBytes);
    this.report('signature data (deep hash) matches arweave-js', Bytes.equal(ourSignatureData, new Uint8Array(theirSignatureData)));

    await ours.sign(wallet);
    const ourJson = ours.toJson();
    const reloaded = this.arweave.transactions.fromRaw({ ...ourJson });
    this.report('arweave-js verifies our signed transaction', await this.arweave.transactions.verify(reloaded), `id ${ours.id}`);
    this.report('our JSON id equals arweave-js id rule', ourJson.id === Bytes.toBase64Url(new Uint8Array(await this.arweave.crypto.hash(Bytes.fromBase64Url(ourJson.signature)))));

    const generated = await ArweaveWallet.generate();
    const exported = await generated.exportJwk();
    this.report('generated wallet exports a keyfile arweave-js accepts', await this.arweave.wallets.jwkToAddress(exported) === generated.address, generated.address);

    this.finish();
  }
}

new TransactionCrossCheck().run();
