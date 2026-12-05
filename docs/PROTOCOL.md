# The mining cloud's protocol

How browser tabs and servers mine Arweave together as one pool, with nobody in charge:
what they say to each other, what they agree on, and who can do what with the pool's
money. Each part names the code that carries it out. Design reasons and measurements are
in [GROUP-MINING.md](GROUP-MINING.md); hosting is in [HOSTING.md](HOSTING.md).

## 1. Members and how they reach each other

- **A member** is a browser tab or a server with a **member key**: a secp256k1 key kept in
  that browser (IndexedDB) or on that machine. Its id is the key's public key, in hex.
  The member key signs what the member says; it holds no money.
- **Meeting.** Members of a cloud named `name` find each other through Nostr relays
  (`TrysteroMesh`; the meeting place is this app's ID, `fuzzytew.github.io/weave-tab-miner`, then the cloud's name, which is also its password: Trystero's `joinRoom({ appId, password }, roomId)`), then link
  directly over WebRTC. Members that cannot link directly reach each other through members
  that can, or through an optional cloud server (`RelayMesh`, `CloudServer`).
- **Every message is signed** by its sender's member key and carries a sequence number,
  so it cannot be forged or replayed (`AuthenticatedMesh`). A message for one member is
  also **sealed**: encrypted (AES-GCM) under a key only the two members can derive (ECDH of
  their member keys). Relays carry sealed messages without reading them.
- **Channels.** Over those links, members open named channels among a list of members
  (`ChannelMux`): the key-making and signing protocols each run on one.

## 2. The cloud's log

Members keep one shared record: the **log**, a set of signed events (`CloudLog`).

```
event  = { signed: JSON text, signature: base64url (secp256k1, recoverable) }
signed = { author: member id, seq: number, at: milliseconds, kind, data }
```

- An event is genuine when its signature recovers its author's key. A member's events are
  told apart by `seq`; a repeated `(author, seq)` is the same event. Events over 8 KiB are
  refused, so a log stays small enough for every member to keep.
- Members pass the log on to each other (`CloudLogSync`): a member joining gets everything
  its peers hold, and each new event spreads to all. Each member keeps its copy in
  IndexedDB, so a cloud survives every tab closing; a cloud server, if any, keeps one more.
- The log is **not a consensus ledger**: two members can briefly hold different events.
  Every rule below is computed from the events a member holds, and is written so that
  members converge once they hold the same events.

Kinds of event:

| kind | data | meaning |
|---|---|---|
| `joined` | `{ name }` | a member arrived |
| `status` | `{ chunksHeld, mining }` | what a member says of itself (shown as self-reported) |
| `share` | a share claim (section 3) | a piece of mining work |
| `ready` | `{}` | offers to hold a share of the pool key (section 4) |
| `propose` | `{ formationId, members, threshold }` | a committee to make a pool key |
| `keymade` | `{ formationId, address, publicKey }` | a member's share is made; the key it found |
| `leaving` | `{}` | asks to be handed over: the members staying form a key without the author |
| `wallet` | `{ address }` | where the author's withdrawals go (section 6) |
| `paid` | `{ memberId, winston, transactionId }` | a key holder signed this withdrawal (only holders' count) |

## 3. Shares: recording the work

Mining is a lottery: each hash has a tiny chance of winning a block. A **share** is a
hash that was merely lucky enough to count as evidence of work: it falls in the top
1-in-`odds` of all hashes (`Miner.isShare`). A member mining for the pool's address
records each share in the log (`CloudShare`):

```
claim = { address, height, step, partition, nonce, kind: "H1" | "H2",
          recallByte1, recallByte2, hash, odds, vdfOutput, seed,
          partitionUpperBound, networkDiff, rewardWinston }
```

- **Odds** are each member's own, a power of two, at least 64, chosen from how many hashes
  it makes a step so that it records about one share in 20 steps. A member holding much
  data does not flood the log.
- **Value.** A share stands for `odds` hashes, so on average it is worth
  `rewardWinston × P(a hash of this kind wins a block at networkDiff) × odds`, where H1 (one
  chunk) and H2 (two chunks) hashes have different chances.
- **Checking.** Every member refuses a claim for another address, from a VDF step more than
  120 steps from its own, with odds that are not a power of two, or whose hash is not a
  share at its odds. A member that saw the step checks its VDF output; one on the same block
  checks its seed, bound and difficulty; one holding the same chunks recomputes the hash
  itself (`Miner.hashesAt`, the same code that mines). A claim that passes everything a
  member could check is **verified** there; one it could only partly check is counted as
  **unverified**. Each member shows both counts.
- **Audits** (`ShareAudit`). The chunks a claim names are public, so a member can check any
  claim by fetching them from a gateway and packing them for the pool's address itself
  (seconds of work). Each member audits a sample of others' unverified shares (one in 20 by
  default). One that fails is announced (`audit` `{ share, problem }`), but an accusation
  alone changes nothing: each member audits that share itself and, if it agrees, **refutes**
  the author: every share of theirs, past and future, counts for nothing there, and they
  are shown as caught. A chunk no gateway serves leaves an audit undecided, never failed.
  Committees read the accusation itself, so every member agrees: an accused member is
  chosen last for 30 days (last, not never, so a false accusation cannot shut anyone out).

## 4. The pool key: who holds the money

The pool mines to one address, the **pool key**'s. No one holds that key. It exists only
as **shares** held by a committee of members, any majority of whom can sign together
(section 7), and it is formed from the log (`PoolFormation`, `PoolMember`):

1. A member willing to hold a share first makes its **primes** (minutes of work, once, in
   a worker), then says `ready`, and says it again every few minutes while it stays.
2. When no pool key exists, or too few of its holders are still ready to sign with it,
   the ready member with the **lowest id** proposes a committee: up to 5 ready members,
   those with the most shares first (ties by id), signing threshold a **majority**
   (`floor(n/2) + 1`), at least 2 members.
3. The members named run **key making** together on the channel `pool/<formationId>`, each
   ending with its own share of the key, and say `keymade` with the key's address.
4. The key is the pool's once **every** member named has said `keymade` with **one**
   address: each computed it from its own share, so their agreement is the check.

Rules that keep this from going wrong:

- Members follow the fresh proposal by the lowest id; two proposals at once settle on one.
- A proposal made before the latest key finished is stale: it is not followed, and its key
  does not count. The first key to finish stands, so members do not move twice.
- A key's **health** is how many of its holders are ready now against its threshold:
  healthy with at least one to spare, at risk with none to spare or a holder leaving,
  lost below the threshold.
- A key is **not re-made merely because more members are ready**: a new key is a new
  address, and every member repacks its data for it. It is re-made when it is at risk or
  lost and the members ready would make a committee with more ready signers, or a holder
  asked to be handed over and the members staying are enough. So the pool moves on while
  enough of the old key remain to sign the move of its balance, and a pool with nothing
  better to offer does not churn. A 2-of-2 key, with none to spare, grows into a 2 of 3
  as soon as a third member is ready.
- **Handing over.** A holder leaving for good presses "Hand over and leave (no penalty)":
  it says `leaving`, the members staying form a key without it, and its tab stays open
  just long enough to sign the move of the balance, then says it may close.
- **A founder** may start a pool alone: with "found the pool alone" on in Settings and no
  one else ready, its `ready` says `{ founding: true }` and it makes a key of its own,
  1 of 1, held whole in its browser (and in its account backup). Members who join trust
  the founder until the key grows: with no holder to spare it is at risk from the start,
  so a second member ready moves the pool to a shared key, and its balance with it.
- **Several committees** (PoolCommittees, as tBTC spreads deposits over many wallets):
  healthy older keys may keep what they hold, so one committee vanishing strands only its
  part; a key at risk moves its balance to the healthiest key while it can still sign,
  never to one that is not healthy; past `maxCommittees` keys the oldest moves on, and
  payouts come from any healthy key: the one holding most that covers the withdrawal, or
  in part from the one holding most when none covers it all (`PoolCommittees.payment`).
- A holder that **vanished** (went quiet without `leaving` while its key was the pool's)
  is chosen for a committee only after every other ready member, for a week. It may still
  mine and earn; if everyone vanished (laptops asleep), a committee still forms from them.
- A member named by a proposal that went stale without its `keymade` is left out until it
  says `ready` again, so a member that went away is not chosen again and again.
- **Older keys join the current one.** Two groups can form keys apart: a group mines,
  everyone leaves, a year later another group starts the same cloud knowing nothing of
  it. When the first comes back, the logs join, both keys stand (the newer is the pool's),
  and every share for either still counts. The older key's holders keep their shares of
  it and move its balance to the current key: a transfer tagged `Weave-Sweep`, which each
  of them signs only if it goes to the current key as its own log shows it (PoolSweep),
  started by the lowest id among them online. Until it moves, the older balance is not
  counted in what members may withdraw, so nothing is paid twice.

Until the first pool key forms, members mine for the **shared key** that comes with the
page, whose keyfile is public: shares are recorded, but anyone can spend what it earns.

## 5. Mining and signing blocks

- Once a pool key exists, a member mining for the cloud mines for its address: its data
  is repacked for that address (Arweave's packing is per address).
- A member that finds a block builds it (`PublishingNode`) and asks a holder of the pool
  key to sign it (`RemoteBlockKey`). That holder runs the signing protocol with enough other
  holders to reach the threshold (`PoolSigningService` over `ThresholdBlockParty`).
- **Each signing holder checks the block before signing**: its solution against the block
  it follows (`BlockSolutionCheck`), and never a second block at one height (the
  double-signing guard). It signs the block itself, not a bare hash, so it knows what it
  signs.
- The finder posts the signed block to Arweave nodes. Its reward goes to the pool key.

## 6. Paying members

Every member works out the same ledger from the log (`PoolLedger`):

- **Earned**: the expected value of a member's shares mined for an address the cloud
  counts: every pool key's, and the shared key's before the first pool key, so early work
  is not lost.
- **Withdrawn**: what the pool key's holders recorded signing for it (`paid`; only holders'
  records count, and each transaction once).
- **Unpaid** = earned − withdrawn.

A member may withdraw, at any time:

```
withdrawable = min(unpaid, payableShare × balance × unpaid / active members' unpaid)
```

with `payableShare` one half, `balance` the pool key's balance on the chain, as each
holder reads it, and a member **active** when the log has anything from it in the last
week (the one asking always counts). So:

- **Paid at once.** A share's value can be drawn on as soon as it is in the log.
- **Never dry.** Each payout takes part of what is there; the balance shrinks
  geometrically, never to zero, and what it cannot cover yet stays owed, not lost.
- **No cut.** Nothing is held back for anyone. Seed money and donations (anything sent to
  the pool's address) simply raise what everyone may draw.
- **Fair when short.** Members draw in proportion to what they are owed, whoever asks first.
- **Dormant claims are lent, not lost.** A member gone quiet (a tab closed and forgotten)
  stays owed in full; meanwhile its share of the pot pays active members early. When it
  returns it counts again and draws by the same rule, from what the pool then holds.

To withdraw, a member names its payout wallet (`wallet`), then draws up a transfer from
a healthy pool key (`PoolCommittees.payment`; the ledger counts every key's balance) to that wallet, tagged `Weave-Member` with its id, and asks a holder to have
it signed (`RemoteBlockKey.signTransaction`). **Each signing holder checks it against its
own ledger** (`WithdrawalPolicy`): only to the registered wallet, no data, a bounded fee
(the pool pays it), at least a minimum (so fees do not eat it), and at most what that
holder's ledger allows. The holder that coordinated records it (`paid`), so no holder signs
the same money twice. The member posts the signed transfer. Withdrawals open once the
first pool key exists: before that, the shared key's balance is anyone's.

## 7. The threshold library: how a key can exist without anyone holding it

The pool key is an ordinary Arweave key on the network: blocks it signs are ordinary
signatures. What is unusual is how it is held. The library is **CGGMP** threshold ECDSA
(the `cggmp24` Rust crate by Dfns, built to WebAssembly in `threshold/cggmp24-wasm`,
vendored in `vendor/threshold-cggmp24`, wrapped by `Cggmp24Engine`).

- **Key shares.** In key making, each of `n` members picks secret numbers and the members
  exchange commitments and proofs. Each ends with a **share** of a secret key that no one,
  at any point, ever holds whole. The public key, and so the address, comes out the same
  for all.
- **Threshold signing.** Any `t` of the `n` holders can sign together: each computes a
  partial signature from its share, and the partials combine into one ordinary signature.
  Fewer than `t` learn nothing usable and can sign nothing.
- **Primes and aux info.** The protocol's proofs need each member to have a Paillier key,
  built from two large safe primes. Finding those primes is the slow part (about 4 minutes
  of one core in WebAssembly), so a member makes them once, ahead of time, and keeps them.
- **Presignatures.** Most of signing's work does not depend on what is signed, so holders
  can do it ahead (a **presignature**), and a signature then takes one round. Presigning
  for `t` signers takes each about 1.2 s per other signer natively, about 8.5 times that
  in WebAssembly, which is what limits how large `t` can usefully be.
- **Identifiable abort.** If a holder sends a bad partial signature, the others can name
  it, with evidence anyone can check (`MisconductEvidence`). A holder that cheats in
  signing is caught, not merely stopped.
- **What it does not stop.** `t` holders acting together can sign anything, and nothing in
  the math can tell which `t` did it. That is why the threshold is a majority, why each
  holder checks what it signs, and why committees are re-formed (GROUP-MINING.md discusses
  recovering from a theft by a threshold).

## 8. Trust, and what is not yet built

- Members are trusted to follow the protocol. A member who stalls key making only delays
  it; spending needs a majority of the committee; every holder checks blocks before
  signing; shares are checked by every member that can check them.
- Not yet built: agreement on shares beyond the gossiped log (a
  sharechain), committees chosen by more than share counts (history, rotation), and keeping
  the log on Arweave itself so it outlasts every member.
