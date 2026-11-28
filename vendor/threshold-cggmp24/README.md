# threshold-cggmp24, built from threshold/cggmp24-wasm

`threshold-cggmp24.js` and `threshold-cggmp24_bg.wasm` are the WebAssembly build of
`threshold/cggmp24-wasm` (this repository), made by `.github/workflows/threshold-wasm.yml`
with the Rust toolchain, `Cargo.lock` and wasm-bindgen version pinned there. That
workflow rebuilds them on every change and fails unless these copies are byte-identical,
so what is here is what the source and lockfile make. `src/threshold/cggmp24-engine.js`
drives it.

What it runs: `cggmp24` 0.7.0-alpha.3 (LFDT Lockness, started by Dfns; MIT or Apache-2.0;
https://github.com/LFDT-Lockness/cggmp21), threshold ECDSA on secp256k1. Its earlier
releases as `cggmp21` were audited by Kudelski Security; this alpha is the same code
line with big integers in pure Rust (num-bigint) instead of GMP, which does not build
for WebAssembly. The alpha itself has not been audited: until a release is, treat keys
made with it as fit for testing and small stakes.

To update: change the versions in `threshold/cggmp24-wasm/Cargo.toml`, run its tests
(`cargo test --release`), push, and copy the workflow run's `threshold-cggmp24` artifact
here (`gh run download <run> -n threshold-cggmp24 -D vendor/threshold-cggmp24`).
