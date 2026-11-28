# noble-secp256k1, vendored

`index.js` and `LICENSE` are copied unchanged from the npm package `@noble/secp256k1`
3.2.0 (Paul Miller, MIT; https://github.com/paulmillr/noble-secp256k1, audited; see
its README). It signs blocks with secp256k1 keys (`src/wallet/secp256k1-key.js`) in
constant time, which `src/core/secp256k1.js` (key recovery only) does not try to do.

Provenance: `package.json` pins the same version as a dev dependency, so
`package-lock.json` records the registry tarball and its sha512 integrity, and
`test/vendored-noble.test.mjs` fails unless this copy is byte-identical to the
installed package. To update: change the version in `package.json`, `npm install`,
then `node scripts/vendor-noble.mjs` and read the upstream changelog.

Copied rather than imported because the page is built by concatenating relative
modules into one file (`scripts/build-single-file.mjs`), and the library promises
no runtime dependencies.
