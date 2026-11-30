# Trystero, bundled for the page

`trystero.iife.js` is [Trystero](https://github.com/dmotz/trystero) 0.27.0 (MIT, Dan Motzenbecker)
with its Nostr strategy, bundled by `scripts/vendor-trystero.mjs` into one self-contained script
that defines the global `Trystero` (so none of its names meet the page's own).

Provenance: the package is pinned exactly in `package.json`, and npm checks it against the
`integrity` hash in `package-lock.json` when installing. The bundle is made with pinned esbuild,
and CI rebuilds it and fails unless this copy is byte-identical (`node scripts/vendor-trystero.mjs
--check`), so what is here is what that source makes. It carries its own copy of
`@noble/secp256k1` (3.2.x, inside the bundle, unconnected to vendor/noble-secp256k1).

To update: change the pinned version, `npm install`, run `node scripts/vendor-trystero.mjs`,
and run the Trystero tests (`test/trystero-mesh.test.mjs`, `test/trystero-browser.test.mjs`).

The library does not import it: `TrysteroMesh` takes `joinRoom` as a parameter, given this
bundle's in the page and the npm package's in Node.
