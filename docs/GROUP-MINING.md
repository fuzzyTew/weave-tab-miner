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
   with the funds: under a new key at first (repacking), and later under the same key
   (resharing). Each attack makes the next one harder.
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
- **Why a loan, and how big.** Arweave keeps each block's reward locked for 21,600
  blocks, about 30 days (`RewardHistory.LOCKED_REWARDS_BLOCKS`, from ar_rewards.erl), so
  that a banned key forfeits it. Paying members at once therefore needs a balance ahead
  of rewards. Built: `ShareLedger`, Shared Maximum Pay Per Share (SMPPS; Rosenfeld). Each
  share is paid its expected value at once while the balance covers it, and what the
  balance cannot cover is owed and paid, oldest first, as rewards arrive, so the group
  never pays out more than it has. Simulating it (`test/share-ledger.test.mjs`; one-off
  runs, numbers below) showed what the loan must be:
  - **A float, not a bridge.** Because of the lock, about one lock period's rewards are
    always in flight. Paying at once needs a standing float of the group's expected
    rewards over the lock, plus a reserve for bad luck. A float of one lock period's
    expected rewards (720 blocks in a run where the group expected 720) paid only 24% to
    44% of shares at once; 800 paid 100%.
  - **Repaid from surplus only.** Repaying the loan out of the float undoes it: shares go
    back to waiting. So the loan is repaid only from what the group holds beyond the
    float (locked rewards counted), and a fee on each share (2% by default, while the loan
    is outstanding) builds that surplus. Without a fee, any pay-per-share balance runs
    dry in time (Rosenfeld's result for PPS).
  - **The reserve does not shrink with the group.** Rosenfeld's reserve, ln(1/δ)/(2f)
    rewards for fee f and ruin chance δ (`ShareLedger.floatNeeded`), is counted in block
    rewards whatever the group's size. For a small group, expecting about one block per
    30 days, simulated over many years: a one-reward float paid 40% of shares at once (56%
    at a 20% fee), 12 rewards paid 60% (82%), and 50 paid 100%. At a 2% fee the formula
    asks for 116, which is cautious; at 20% it asks for 13, which is not enough, because
    few, large rewards swing more than the formula assumes.
  - **So, for a single-reward loan.** It pays the first shares at once and keeps the
    group solvent. After that, a small group's members are paid partly at once and
    partly when rewards release. Paying everything at once takes a float of tens of
    rewards, from a larger loan, a higher fee, or a float the group builds over time.

### Detecting and surviving misbehaviour (goal 2)

Survival comes first. The first way to survive uses only pieces already built or in
cggmp24, and accepts repacking. Resharing, which avoids repacking, is a later saving.

**What an attacker can do.** With `t` of the `n` shares, an attacker can sign anything
and take the balance; nothing at the signing layer stops that, so it must be prevented
by who holds shares, and limited by how much the key holds (below). With fewer than
`t`, an attacker cannot sign or spend, and can only:

- send bad protocol messages, to stall signing;
- stay silent, so a signer set it belongs to cannot finish;
- ask honest members to sign a junk block, using up that height in their guards;
- claim work it did not do, to be paid for shares it never found;
- keep its share, and wait to collude with others until they hold `t` between them.

**Each of these, and the answer.**

- **Bad messages: named, with proof anyone can check.** CGGMP21 (Canetti, Gennaro,
  Goldfeder, Makriyannis and Peled, *UC Non-Interactive, Proactive, Threshold ECDSA with
  Identifiable Aborts*, CCS 2020) has *identifiable aborts*: a member that sends a bad
  message is named, not just noticed. Built so far: signing with a presignature checks
  each partial signature against its signer's commitment. The partials, the commitments
  and the message are themselves the proof, so every member, and other groups, can check
  an accusation for themselves instead of trusting the accuser.
- **Silence: route around it.** Any `t` of the `n` members can sign, so a silent member
  only costs the time to try another signer set. Silence cannot be proven, so it lowers a
  member's place in the order sets are tried, rather than removing it.
- **Junk blocks: checked before signing.** Each co-signer checks a block's solution
  before signing it, and each keeps its own DoubleSigningGuard, so a quorum with enough
  honest members never signs two blocks at one height.
- **False work: shares checked like solutions.** A share is verified exactly as a
  block's solution is, against an easier difficulty.
- **A share kept for later: re-form without it.** Excluding a member only means
  something once its share no longer works. So, on a proven attack:
  1. The other members make a new key among themselves (key generation and auxiliary
     info, already built), leaving the attacker out.
  2. A quorum of the old key, which the attacker alone cannot block, signs a transfer of
     the balance to the new key's address. The old key's locked rewards keep releasing
     to the old address for about 30 days, and are moved across as they arrive.
  3. Members repack their data for the new address and carry on. A new address means new
     packing, so this costs a refill. That is accepted at first.

  Later, *resharing* hands fresh shares of the same key to the members who remain, with
  the old shares made useless, so the address, and the packing, stay. Studied protocols:
  Desmedt and Jajodia, *Redistributing secret shares to new access structures* (1997);
  Wong, Wang and Wing, *Verifiable secret redistribution* (2002); CHURP (Maram et al.,
  CCS 2019). cggmp24 does not reshare today. *Proactive refresh* (in cggmp24) re-randomises
  every share while members stay the same, so shares stolen earlier become useless; run
  it now and then anyway.

**Making each attack make the next harder.**

- **A proven attacker is out for good.** Its member key is listed with the proof, so it
  cannot rejoin, and the proof can be published for other groups to check.
- **Its bond pays for the damage.** Each member's unpaid earnings are held back for a
  while as a bond, and forfeited on a proven attack. Attacking then costs the attacker
  its own work.
- **Admission tightens after each attack.** The work history a newcomer needs before
  holding a share doubles with each proven attack, and relaxes slowly as time passes
  without one. Each attempt costs more than the last. Shares are the history, so a seat
  costs real storage held over real time. Douceur's *The Sybil Attack* (IPTPS 2002) shows
  why identities must cost a resource like this.
- **The threshold rises after each attack.** `t` moves up toward the share of members with
  long histories, so a coalition must be larger, and older, to reach it.
- **Less to steal.** Payouts leave the group key often, to each member's own key, so the
  balance a `t`-coalition could take stays near the loan and recent rewards. The locked
  rewards stay exposed: someone with the key could sign two blocks at one height and get
  the address banned, so they forfeit. The thresholds above are what protect those.

None of these protect against an attacker that already holds `t` shares. That is why
admission is the main defence, and why it should get stricter as attacks are seen.

**If an attacker reaches `t`: suspicion falls on the whole committee.** A theft by `t`
members cannot be traced to them. A threshold ECDSA signature looks the same whoever made
it, and thieves can run the protocol among themselves on their own connection, so
signing and publishing every message does not catch them. Accountable threshold
signatures exist, but they make other kinds of signature, and Arweave takes plain ECDSA.
Honest members cannot prove their innocence to each other either: each knows only that it
did not sign. So the group survives a theft at the level of the committee:
- The key is held by a small committee drawn from the larger pool of members with long
  histories, not by every member.
- After a theft, every member of that committee loses eligibility, the history bar and
  threshold rise (as for a proven attack), and a new committee is drawn from the pool.
  What is lost is the pending balance, the locked rewards (thieves holding the key can
  get the address banned) and a repack; the pool, its record and everyone's history
  remain. Honest members of a robbed committee share its penalty: a small committee in a
  large pool keeps that cost small.
- Drawn at random from the pool and rotated often, a committee holding `t` attackers
  becomes exponentially unlikely as the committee grows, provided attackers are a
  minority of the pool and cannot learn and corrupt a committee in time. YOSO ("You Only
  Speak Once": Gentry et al., 2021) is the studied form, where committees stay anonymous
  until they act. Until rotation is built, the app should say plainly that a small fixed
  committee is weak against a powerful adversary.

**How large `t` can be.** Signing a found block with a presignature is one cheap round
whatever `t` is, so `t` is limited by presigning, which runs ahead. Measured
(`threshold/cggmp24-wasm/tests/presign_scaling.rs`, natively, then WebAssembly at t = 2):

| t | each member's work, native | in a browser (about 8.5×) | sent by each member |
|---|---|---|---|
| 2 | 1.2 s | 10 s | 44 KiB |
| 8 | 8.4 s | about 70 s | 311 KiB |
| 16 | 18.9 s | about 2.7 min | 666 KiB |
| 32 | (about 38 s) | about 5.4 min | (about 1.3 MiB) |
| 64 | (about 76 s) | about 11 min | (about 2.7 MiB) |

Work grows linearly, about 1.2 s and 44 KiB per other signer natively; bracketed rows are
extrapolated. Presigning runs at a quarter of one core by default (`presignDutyCycle`:
cggmp24 pauses after each signer's proof, and the driver rests there), so a device stays
usable as normal and takes four times as long. Blocks are rare, so a presignature or two
per committee is enough: `t` of 32 to 64 in browsers, and more with members running the
Node miner, is within reach. What limits `t` first is that every signer must be online
for minutes at once to presign, and again to sign; that favours committees of long-lived
members (servers, kept-open tabs) and spare presignatures for other signer sets.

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
  from a presignature takes 0.5 ms. In WebAssembly (both parties in one thread, as in the
  tests), presigning takes 16 s, about 8 s of each device's work, and signing a block
  with the presignature takes 0.24 s, against 17 s for every round of signing.
- **Load.** One presignature per signer set is enough, because blocks are rare. It is
  made at start and again after each block, so the work is a few seconds of one core per
  block found, done while nothing waits on it.
- **Rules.** A presignature must sign one message only, since two messages signed with
  one give away the private key. Each member deletes it from storage before signing with
  it (`PresignatureStore.take`). Each member also signs only a message it has seen whole,
  never a bare hash, because with presignatures a crafted hash can forge a signature on
  another message (Groth and Shoup, eprint 2021/1330, section 1.1.2).

## Status

Built and tested, as library pieces (`src/group`, `src/threshold`, `src/blocks`):

- Block signing by a threshold key, with presignatures, each co-signer's guard, and
  co-signers that check a block's solution first (`ThresholdBlockParty.checkingSolutions`,
  `BlockSolutionCheck`, `MerklePath`, `WeaveBlockIndex`).
- Misconduct evidence that anyone can check (`MisconductEvidence`), sent with every
  refusal it causes. A real cheat is tested: a member alters its partial signature, is
  named, and the group verifies the proof itself before putting it out.
- `GroupMembership`: a proven attacker is out for good, re-forming is called for, and
  each proven attack doubles the history newcomers need and raises the next threshold.
- `GroupShare`, which counts a share once, only for the group's address and only while
  it is recent; and `ShareLedger`, which pays shares from a float.
- Transactions signed by the group key (payouts, transfers), each co-signer under its own
  policy, refusing all by default. A signed payout reads back as from the group's
  address, though no node has taken one yet.
- A cloud anyone can join (`apps/node/cloud.mjs`, the page's "Join a mining cloud"): a
  server relays members' messages (sealed end to end, so it reads none), which gets
  through any firewall, and carries the signals that then link members directly where
  their networks allow. It keeps the cloud's log of signed events (who joined, what each
  reports of its mining, shares once checked), so the cloud outlasts every browser
  closing; members keep their member key in the browser and come back as themselves.
- Devices linked directly (`src/peers`): WebRTC links from invite codes, newcomers
  introduced by members, every message signed by its member, and channels for the
  threshold protocols. Tested between three browser pages, which sign a block with the
  group key across their links; the page's "Mine together" panel links tabs by codes.
- `GroupReform`: after a proven attack, the survivors make a new key without the
  attacker, at the raised threshold, and each signs only a move of the balance to it.
  Tested with key making stood in for, since the real one takes minutes.

- The public cloud, in the page (step 1 and step 2 of making it pool; 2026-12-01):
  - **Shares recorded.** Tabs mining for the pool log each share as a small signed claim
    (`CloudShare`: about 600 characters, no chunk proofs). A member holding the same chunks
    and knowing the step recomputes it exactly; others count it unverified. Each member
    picks its own odds from its hashes a step, so the log is not flooded. The peers table
    shows each member's shares and their expected value.
  - **The pool key formed with nobody in charge** (`PoolFormation`, `PoolMember`): members
    who have made their primes (about 4 minutes of one core in WebAssembly, in a worker,
    once) say "ready"; the lowest id proposes a committee (most shares first, up to 5, a
    majority signing); those named make the key over the cloud's channels and report its
    address; it is the pool's once all agree. It is re-made only when too few holders
    remain to sign. Tested with key making stood in for; the engine loads in a browser on
    demand (`ThresholdEngineLoader`, published under `engine/`).
  - **Mining moves to the pool key** once formed: tabs repack for its address.
  - **Blocks signed by the holders** (`RemoteBlockKey`, `PoolSigningService`): a member that
    finds a block asks a holder; the holders check the solution and sign together. Tested
    with the fixture key: a non-holder's localnet block is signed in 148 ms and verifies.
  - **A full run with the real engine** (`scripts/pool-forming-browser.mjs`): two browser
    tabs joined one cloud through a local relay, made their primes, and formed one pool
    key, agreeing on its address, in 10.1 minutes (about 5 for primes, 5 for the key).
  - Members are trusted to follow the protocol: a stalled key making only delays, and
    spending needs a majority of the committee.

Not yet built:

- **Paying members from the pool key by their shares**: the payout transactions
  (`WithdrawalPolicy`, `ShareLedger`) wired to the recorded shares.
- **Key making off the page's main thread**: in the full run below, each tab's page was
  slow to respond while its key was made (aux info's proofs run on the main thread); the
  primes already run in a worker.
- **Agreement on shares.** Each member's ledger is the same if all of them see the same
  shares, so a sharechain (as P2Pool's) is the next piece. Until then, members could
  disagree about who is owed what.
- **Re-forming for real**: running key making among the survivors' devices (primes take
  about a minute each, so each member should keep some made ahead), posting the move,
  moving locked rewards across as they release, and repacking for the new address.
- **A node taking a group-signed transaction**, tried on the localnet, as blocks were.
- **Sharing VDF steps**, and **key making in the page** (the links exist; making a
  group key over them, with primes made ahead in a worker, does not yet).
- **Keeping the cloud when every server is gone**: post its log, as checkpoints, to
  Arweave itself (small bundled items through a bundler such as Turbo, tagged so a
  returning member finds the latest through a gateway's GraphQL). Free tiers' limits per
  person are not confirmed here, so checkpoints should be rare and small.
- **The strict Merkle rulesets**, on which `MerklePath` refuses rebased paths rather
  than reading them, and chunk borders after the strict data split threshold.

## What would make it reviewable

- This document, kept current, with each protocol message written down
  (`ThresholdBlockParty` lists its messages today).
- The protocols run in the open: the Rust wrapper (`threshold/cggmp24-wasm`) is built
  in CI, and the vendored copy is checked byte for byte against that build.
- Where the group's needs touch the Arweave node (peers that are not HTTP servers, a
  sharechain format), propose them upstream rather than diverge.
