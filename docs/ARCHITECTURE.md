# Architecture

How the code is organized, what to keep true as it grows, what a review found, and where
it is headed: a threshold-signing module next, and in the long run a storage library, for
several networks and in several languages, that apps use to keep their users' data safe
off the device, with this page as one demonstration.

Right now the aim is a codebase that is organized, stable and easy to maintain. The
sections below are in that order: rules, the current shape, what to fix, then the plans.

## Rules

These come from the earlier software-architecture discussion and from this project.

- **Library first.** Anything an app does that another app could use lives in `src/`,
  with tests; `apps/` only wires the library to a page or a command line. When a feature
  needs app code to grow, the general part moves into the library first.
- **One owner per piece of state.** Each changing value has one class that holds it and
  changes it; others ask, or are told through an event. (Today's largest exception is
  the page's panels; see Findings.)
- **Functional core.** Where it fits, state is the result of applying a list of inputs
  (blocks, steps, actions) to a starting state: `ChainFollower` is this for accounts,
  `AccountTreeSnapshot` is its saved form, and both make tests replayable from fixtures.
- **No logic at global scope.** A file defines classes; an entry point's last line is one
  call to its class's `main` (`BrowserNodeApp.main()`, `ServerMiner.main(...)`).
- **Competing approaches side by side, behind one interface**, rather than one replacing
  another unseen (VDF steps: `ComputedVdfSteps`, `RecordedVdfSteps`, a server pool).
- **Say so when a change would split or tangle the code**, and improve the library
  instead of branching an app.
- **Fast checks.** Each test runs in well under a second where it can, a few seconds
  where real RandomX must run; the whole local suite is under a minute. Slow work is
  captured once (fixtures, snapshots) and replayed.
- **Every network fact is checked against a real node**: fixtures captured from mainnet
  and a localnet, and a localnet that must take what the page builds.

## Current shape

```
apps/browser   the page: app.js and six panels mixed into it
apps/node      a command-line miner
   │ uses everything below
src/group      mining as a group: membership, evidence of misconduct, shares, payouts,
               re-forming, a cloud's signed public log
src/storage    IndexedDB stores, and stores on the bucket grid (S3-compatible buckets;
               apps/node adds sparse files) (chunks, chain state), moving chunks between copies
src/network    gateways, nodes, peers, VDF servers and spot checks, chunk fetching,
               pending transactions, which network (mainnet or a localnet),
               publishing (PublishingNode), filling (ChunkFiller)
src/peers      devices reaching each other: meshes (WebRTC, a cloud server's relay,
               memory; FallbackMesh prefers direct), invite codes, introductions,
               signed and sealed messages, channels; PeerSession assembles them
src/threshold  keys held as shares among devices: transports, the protocol driver,
               ThresholdBlockKey (a block key whose signature parties make together),
               cggmp24 key making, presigning and signing, presignature stores
src/blocks     accounts, rewards, histories, VDF info, building, signing, checking,
               publishing and following blocks, picking transactions, network rules,
               checking solutions and their Merkle proofs
src/mining     VDF, packing, RandomX, held storage, the miner, odds
src/wallet     keys, transactions, ANS-104 data items
src/core       bytes, SHA-256/384, secp256k1, constants, citations
```

Measured on 2026-11-25: imports only point down this list (`network` also uses
`mining`'s VDF and packing layout, and `blocks`' network rules); there are no import
cycles (`test/library-layers.test.mjs` keeps both true); `src/index.js` exports every
module, which `test/library-index.test.mjs` keeps true. All of `src/` except `core/` and `storage/` is Arweave-specific.

## Findings

From reading the code and from screenshots of each stage of the one-button start
(`scripts/page-story.mjs`, the manual "Page story" workflow, kept on the `page-story`
branch).

### Fixed in this review

- Seven modules were missing from `src/index.js`; a test now keeps the index complete.
- Logic ran at global scope in three files (the page's panel mixing, the command-line
  entry, a shared hasher); each now lives in its class.
- The one-button start reported it was getting ready to publish while the publishing
  line asked the person to press another button, because no node addresses were bundled
  with that copy. Publishing now looks for peers itself.
- Chrome reports a site's quota as its usage plus 10 GiB, not its real limit; the page
  read that as a 10 GiB cap. It now says so and lets an amount past it be typed.
- Smaller texts: a button that named Firefox's limit on Chrome, an eight-line storage
  note, an out-of-date claim under "What is real here".
- Sixteen tests carried the same reporting code; they now extend `test/test-case.mjs`.

### To do, in order

1. **Panels share one bag of state.** The six panels are mixed into one app object and
   share about fifty fields on it (`session`, `follower`, `holdStopper`, `awaitedTip`…);
   none has an owner, so a change in one panel can break another unseen. Plan: each
   panel becomes a controller object that owns its state and is given what it needs (a
   small context: the view, the network target, the gateway, the identity) and reports
   changes through events. One panel at a time, publishing first (most self-contained),
   each step with the page check and a localnet page run passing.
   - Publishing: done. Its state and logic moved to `src/network/publishing-node.js`
     (PublishingNode: chain state, nodes, pending transactions, signer), owned by one
     field, `publishing`; the panel keeps only what is the page's (when publishing is
     allowed, which nodes, the status line). The same pattern suits the others: what a
     node program would also need goes to the library, and the panel adapts it.
   - Storage rules went the same way (StorageAllowance, StorageSizing).
   - Where chunks are kept: done. Any number of storage places (StoragePlace: a chunk
     store with its own target and read budget) are used as one store (ChunkStoreSet):
     saves fill places in order, reads go where the chunk is, and mining's read rate keeps
     within every place's budget. The page's places (this browser, buckets) and the node
     program's repeated `--store` build the same set; only how a place is named differs
     (storage-places-panel.js, apps/node/storage-places.mjs).
   - VDF steps: done. `src/mining/step-sources.js` has the three sources (replay, servers,
     computed) behind one shape and the loop that mines them (StepMiningLoop), tested
     with stand-ins; the panel supplies the pool, the worker and the status text.
   - Filling: done. `src/network/chunk-filler.js` (ChunkFiller) picks positions, fetches,
     packs, holds and saves a batch at a time; the panel says how to save and what to
     show. The node program now uses it and the step sources too, instead of its own
     copies of those loops.
2. **Move app logic the library should own.** From `holding-panel.js` (620 lines, the
   largest file): reading the browser's allowance, including Chrome's floating figure,
   becomes `src/storage/storage-allowance.js`; deciding how much to fetch and when to
   go on becomes a fill policy beside `ChunkFetcher`. From `mining-panel.js`: the three
   VDF step sources (server pool, a worker computing steps, replay) become one
   `StepSource` interface the mining loop takes, so the loop is testable without a page.
3. **Packing starved mining.** In the page-story run the tab mined 122 of about 240
   steps in four minutes, because background packing and each step's H0 share one
   RandomX worker, which answered in order. `RandomxWorkerHost` now keeps one request in
   the worker and sends H0 before waiting entropies, and the pace note says how much
   packing slowed H0 (StepPace.packingEffect, in `src/mining/step-pace.js`). Done; a
   later page-story run mined 279 steps in its first 5 minutes while filling.

## Mining from slow storage

Every partition held is mined each step, and reads are scheduled by expected value per
second of reading; see [SLOW-STORAGE-MINING.md](SLOW-STORAGE-MINING.md).

## User stories

Each is checked by a script where it can be, and by the page-story screenshots.

- **A newcomer presses the one button.** Sources, the live block, 64 chunks packed,
  VDF steps from a server, mining, ready to publish, each stage listed with what to do if
  it fails. Checked by the page story (mainnet) and the localnet page run (blocks taken).
- **Someone sets how much to hold.** Slider or a typed amount; the note says what the
  browser allows and whether it keeps the data. Chrome's figure floats; Firefox's is a
  limit until the browser agrees to keep the site's data.
- **A returning visitor.** Held chunks and the chain state come back from the browser;
  within a day the state catches up block by block instead of reading every account.
- **A lab or library computer.** Storage may be cleared, persistence refused, nodes
  blocked by the network: the page says which, and export and import move held chunks.
- **A phone.** Not yet measured: the first account read and hash, and whether the
  installed app keeps its storage.
- **A developer using the library.** Everything is exported from `src/index.js`; the
  README's layout lists each module. Missing: a short guide with one example per task.
- **(Later) An app keeping its users' data.** See the storage library below.

## Threshold signing, its own module

Tabs sharing a key on different devices could each sign a block at one height, which
gets the key banned. A threshold key fixes this by construction: a block needs a quorum
of devices to sign, so only one block per height can get a signature.

- **Scheme.** Arweave takes block signatures from RSA-PSS or secp256k1 ECDSA keys, not
  Schnorr, so FROST (RFC 9591) does not apply to blocks. Threshold ECDSA does: DKLs23
  (Silence Laboratories' implementation, audited by Trail of Bits) or CGGMP21 (the
  `cggmp21` crate, audited by Kudelski, which leaves networking to the caller as a
  stream of incoming messages and a sink for outgoing ones). Both are Rust, so in the
  page they would run as WebAssembly, as RandomX does now.
- **Prerequisite.** `BlockSigner` now takes a block key (address, addressBytes,
  ownerBytes, sign) rather than a wallet, so any signer fits, and `Secp256k1Key`
  (`src/wallet/secp256k1-key.js`) signs blocks with secp256k1, through the audited
  noble-secp256k1, vendored with its provenance checked (vendor/noble-secp256k1/README.md).
  A localnet block re-signed with it passes BlockVerifier. Not yet tried: posting such a
  block to the localnet, and the page offering secp256k1 keys (the single-file build
  concatenates modules, so noble's top-level names must not clash with ours).
  Copying has costs (porting forward, no history of its own): the pinned dev dependency
  and the byte-identity test keep the link to the registry's copy and its versions.
- **Where it is.** `src/threshold/`, with no Arweave imports. Transports (memory, and
  BroadcastChannel between tabs) carry `{from, to, payload}`; `ProtocolDriver` runs any
  protocol shaped as a step machine (`proceed()` → send, wait, output or error;
  `receive(message)`) over one, failing fast when a party goes quiet; `ThresholdBlockKey`
  turns a signer (`publicKey`, `sign(digest)` → `{r, s}`) into a block key, finding the
  recovery id itself. `SinglePartySigner` is the stub (1 of 1). The real scheme is
  `cggmp24` (MIT/Apache-2.0; the renamed `cggmp21`, whose lineage Kudelski audited; an
  alpha, because 0.6's big integers need GMP, which does not build for WebAssembly) in
  `threshold/cggmp24-wasm`, a small Rust crate exposing key making and signing as JSON
  step sessions. CI builds it to WebAssembly and checks the copy in
  `vendor/threshold-cggmp24` is that build; `Cggmp24Engine` drives it.
- **Transports must be authenticated.** The protocol trusts each message's `from`, and
  some messages carry secrets meant for one party: a transport between devices must
  authenticate every message and encrypt the point-to-point ones (libp2p's Noise
  channels do both). BroadcastChannel needs neither only because it never leaves one
  browser.
- **Signing a block together.** `ThresholdBlockParty` (`src/network/`) is one device's
  part: it asks the others to sign a block it mined, and signs when asked, each party
  running its own `BlockSigner` with its own `DoubleSigningGuard`, so a competing block
  is refused by any honest party in the quorum, and the refusal ends the run for all at
  once. Tested with the fixture shares: 2 of 3 sign a localnet block that passes
  BlockVerifier, and a competing one is refused.
- **Presigning.** The slow rounds of signing run ahead (`keepPresigned`), leaving a
  found block one round to sign: milliseconds, against about 15 s in WebAssembly for
  every round. Each presignature is deleted before it signs, since two messages signed
  with one leak the key, and partial signatures are checked so a cheating member is
  named. Signing every round remains the fallback.
- **Next.** The group protocol: shares, payouts from a loan-seeded balance, re-forming
  without a proven attacker (a new key at first, resharing later), shared VDF steps (docs/GROUP-MINING.md, a draft for review, with the
  studied work each part rests on). Before then: a co-signer that checks a block's
  solution before signing (a signed junk block still uses up its height in every honest
  guard), key making in the page (primes take about a minute per party, so make them
  ahead, in a worker), and libp2p between devices.
- **Mirroring the official node.** Where a p2p client needs something the node does not
  offer (peers that are not HTTP servers, say), propose it upstream rather than diverge.

## Later: a storage library for apps, several networks, several languages

The long-term product: a library app developers use to keep their users' data safe off
the device, by storing it on networks such as Arweave and by sharing storage between
users' own devices (a peer-to-peer CDN), with this page as one demonstration.

- **Layers**, each a separate module with its own tests:
  1. core: bytes, hashes, keys, Merkle proofs (today's `src/core/`);
  2. records: a user's data as signed, content-addressed items, independent of any network;
  3. network adapters, one per network: store, find, prove and pay (Arweave first, from
     today's `blocks/`, `network/`, `wallet/`; others such as Autonomi, Filecoin or Crust
     later), each optionally offering a way to contribute storage, as mining does here;
  4. sharing: devices holding each other's encrypted pieces, with proofs they still do;
  5. the app-facing API: save a record, get receipts from each network, load it back.
- **Reorganizing by network** (tried once and reverted, because only one page section
  used the interface): `src/core/` for what every network shares, `src/networks/arweave/`
  for today's Arweave code, `src/networks/<other>/` later, and the page using `core`
  interfaces throughout. Done when a second network is actually added, not before.
- **Several languages.** The formats and protocols are defined once, with conformance
  vectors: captured inputs and expected outputs as plain files, like this repository's
  mainnet and localnet fixtures. Each language's implementation runs the same vectors
  (JavaScript here; Python by way of `pyarweave`; others later), so ports stay in step
  without sharing code.

## Following the Arweave node's source

Code that reproduces the node's protocol (hashing, packing, difficulty, block fields,
the VDF) cites the Erlang function it follows, as `module:function` in its comment
(`ar_nonce_limiter:maybe_add_entropy`, `arweave_lib_replica_2_9:get_entropy_key/3`).
`scripts/check-arweave-citations.mjs <arweave checkout>` checks every citation still
resolves, and names where a moved function went; a weekly workflow runs it against the
node's newest source. When the protocol changes upstream, start from what it reports.
Last checked by hand against ArweaveTeam/arweave 933a8a99 (2026-11-25): three functions
had moved, from ar_block and ar_replica_2_9 into arweave_lib_constants and
arweave_lib_replica_2_9, unchanged.

