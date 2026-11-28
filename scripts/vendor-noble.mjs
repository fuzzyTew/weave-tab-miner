// scripts/vendor-noble.mjs — copies @noble/secp256k1 from node_modules into
// vendor/noble-secp256k1 unchanged (see that folder's README for why and how it is checked).
// Run: node scripts/vendor-noble.mjs
import { copyFileSync, readFileSync } from 'node:fs';

class NobleVendoring {
  static FILES = ['index.js', 'LICENSE'];
  static SOURCE = new URL('../node_modules/@noble/secp256k1/', import.meta.url);
  static TARGET = new URL('../vendor/noble-secp256k1/', import.meta.url);

  static run() {
    const { version } = JSON.parse(readFileSync(new URL('package.json', NobleVendoring.SOURCE), 'utf8'));
    for (const file of NobleVendoring.FILES) copyFileSync(new URL(file, NobleVendoring.SOURCE), new URL(file, NobleVendoring.TARGET));
    console.log(`copied @noble/secp256k1 ${version}; update the version named in vendor/noble-secp256k1/README.md to match`);
  }
}

NobleVendoring.run();
