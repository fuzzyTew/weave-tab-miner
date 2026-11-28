// test/vendored-noble.test.mjs — the vendored noble-secp256k1 is byte-identical to the npm
// package package-lock.json pins (so its provenance is the registry's sha512 integrity).
// Run: node test/vendored-noble.test.mjs (after npm ci)
import { existsSync, readFileSync } from 'node:fs';
import { TestCase } from './test-case.mjs';

class VendoredNobleTest extends TestCase {
  run() {
    const installed = new URL('../node_modules/@noble/secp256k1/', import.meta.url);
    if (!existsSync(installed)) return console.log('SKIP  @noble/secp256k1 is not installed (npm ci)');
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')).packages['node_modules/@noble/secp256k1'];
    const { version } = JSON.parse(readFileSync(new URL('package.json', installed), 'utf8'));
    this.report('the installed package is the version the lockfile pins', version === lock.version, `${version} vs ${lock.version}`);
    const readme = readFileSync(new URL('../vendor/noble-secp256k1/README.md', import.meta.url), 'utf8');
    this.report('the vendor README names that version', readme.includes(lock.version));
    for (const file of ['index.js', 'LICENSE']) {
      const vendored = readFileSync(new URL(`../vendor/noble-secp256k1/${file}`, import.meta.url));
      this.report(`vendor/noble-secp256k1/${file} is byte-identical to the package's`, vendored.equals(readFileSync(new URL(file, installed))));
    }
    this.finish();
  }
}

new VendoredNobleTest().run();
