# Mining as a group: goals, and the studied work to build on

A draft for review. Its point is that every piece rests on something already studied
and published, so others can check the whole, and so this page does not invent new
cryptography.

## Why a group at all

A block pays one reward address, and the chance of a block grows with the storage that
address holds. A small device alone may wait years for a block: in practice, it earns
nothing (the page shows this wait from its own numbers). Storage counts per address,
because data is packed for one address, so pooling means mining for one shared address.
The trade:

- **Your own key.** The rewards are yours alone, the wait is set by your storage alone,
  and nobody else is trusted.
- **A plain shared key** (the page's demonstration key). Storage adds up across everyone
  mining for it, so blocks come sooner. But anyone holding the key can spend everything,
  and two devices can sign competing blocks at one height, which gets the key banned.
- **A threshold key** (being built, `src/threshold/`). Storage still adds up. Signing a
  block or spending needs `t` of the `n` members, each of whom refuses a competing block,
  so no one member can take the balance or get the key banned.

## Goals

1. **Paid at once.** A member joins, mines, and is paid for its shares from the group's
   balance straight away, rather than when the group next finds a block.
2. **Surviving a bad member.** A member that built up a false reputation and then
   misbehaves is detected, and the honest members carry on without it automatically,
   with the same key and funds.
3. **Shared resources.** Members provide each other what some lack: VDF steps for those
   without a VDF server, chunks for those filling storage, and later relays to nodes.

## Studied ground for each

### Shares and payouts (goal 1)

- **Shares.** Pools measure each member's work as *shares*: solutions against a much
  easier difficulty than the network's, which prove the same work (here, holding data
  packed for the group's address and reading it each step) at a known rate. A share is
  just an H1 or H2 that passes the easier difficulty, checkable like a real solution.
- **Paying for shares.** Pool reward systems are well analysed (M. Rosenfeld, *Analysis
  of Bitcoin Pooled Mining Reward Systems*, 2011, arXiv:1112.4980). PPLNS ("pay per last
  N shares": each block's reward is split over the most recent shares) resists members
  hopping between pools.
- **No operator.** P2Pool (Bitcoin, 2011; Monero, 2021) keeps a *sharechain*, a side
  chain of shares that every member builds and checks, so there is no operator to trust.
  Monero's P2Pool pays every member straight from the block itself. Arweave cannot do
  that, because a block pays one address. Here the group's threshold key receives the
  reward, and payouts are transactions the members sign together.
- **Why a loan.** Arweave keeps each block's reward locked for 21,600 blocks, about 30
  days (`RewardHistory.LOCKED_REWARDS_BLOCKS`, from ar_rewards.erl), so that a banned key
  forfeits it. Paying members at once therefore needs a balance ahead of rewards. A loan
  of one block reward, repaid from the first released reward, covers this. The lender's
  risk is that the group finds no block, and the group's expected wait (from its combined
  storage) prices that risk.

### Detecting and surviving misbehaviour (goal 2)

- **Naming who broke a run.** CGGMP21 (Canetti, Gennaro, Goldfeder, Makriyannis and
  Peled, *UC Non-Interactive, Proactive, Threshold ECDSA with Identifiable Aborts*, CCS
  2020) has *identifiable aborts*: a member that sends a bad message is named, not just
  noticed. Built so far: signing with a presignature checks each member's partial
  signature against its commitment and names any member whose partial fails.
- **Refusing competing blocks.** Each member keeps its own DoubleSigningGuard and refuses
  to sign a second block at a height, so a quorum with enough honest members never signs
  two. Built, and tested.
- **Refreshing shares.** In *proactive* security, shares are re-randomised now and then
  while the key stays the same, so shares stolen earlier become useless. cggmp24 has key
  refresh for this.
- **Removing a member, keeping the key.** Excluding a member while keeping the same key
  needs *resharing*: honest members hand out fresh shares of the same key to a new set.
  Keeping the key matters, because a new key is a new address and all held data would
  have to be packed again. Studied protocols: Desmedt and Jajodia, *Redistributing
  secret shares to new access structures* (1997); Wong, Wang and Wing, *Verifiable
  secret redistribution* (2002); CHURP (Maram et al., CCS 2019), for committees that
  change often. cggmp24 does not reshare today, so this is the main piece still to choose
  and build.
- **False reputation.** A sharechain records each member's past work, but a patient
  attacker can still build reputation. A bond held by the group and forfeited on a named
  abort makes misbehaviour cost something. With `t` set above any likely coalition,
  misbehaviour short of a quorum can delay the group but not rob it.

### Shared resources (goal 3)

- **VDF steps.** Arweave's VDF output carries checkpoints that can be checked in
  parallel, much faster than computing them. The page already spot-checks steps from
  servers (`src/network/vdf-spot-check.js`), so a member without a server can take steps
  from other members and check them the same way.
- **Transport.** libp2p, whose gossipsub spreads messages among peers, runs in browsers
  over WebRTC and WebTransport. Its Noise channels authenticate and encrypt, which the
  threshold protocols require of any transport between devices.

## Presigning: what it is, and what it costs

CGGMP21 itself defines signing in two phases. Presigning (three rounds) runs before the
message is known, and the online phase is a single round. Its security is proved in the
same paper, so presigning is the normative way to use it, not a shortcut. cggmp24
implements both phases.

- **Measured.** Natively, presigning takes 2.3 s per pair of signers, and a signature
  from a presignature 0.5 ms. In WebAssembly, presigning should cost about what signing
  every round does now (about 15 s for two parties in one thread, so a few seconds for
  each device's own share of the work). The online round is milliseconds plus one
  network trip.
- **Load.** One presignature per signer set is enough, because blocks are rare. It is
  made at start and again after each block, so the work is a few seconds of one core per
  block found, done while nothing waits on it.
- **Rules.** A presignature must sign one message only, since two messages signed with
  one give away the private key. Each member deletes it from storage before signing with
  it (`PresignatureStore.take`). Each member also signs only a message it has seen whole,
  never a bare hash, because with presignatures a crafted hash can forge a signature on
  another message (Groth and Shoup, eprint 2021/1330, section 1.1.2).

## What would make it reviewable

- This document, kept current, with each protocol message written down
  (`ThresholdBlockParty` lists its messages today).
- The protocols run in the open: the Rust wrapper (`threshold/cggmp24-wasm`) is built
  in CI, and the vendored copy is checked byte for byte against that build.
- Where the group's needs touch the Arweave node (peers that are not HTTP servers, a
  sharechain format), propose them upstream rather than diverge.
