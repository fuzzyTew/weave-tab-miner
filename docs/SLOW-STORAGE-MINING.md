# Mining from slow storage

How this miner reads held data when storage cannot read every recall range each step: a
hard drive holding many partitions, a USB stick, a disc or tape library. Code:
`src/mining/recall-scheduler.js` (the rule), `src/mining/scheduled-miner.js` (on the real
clock), `src/mining/recall-simulation.js` and `scripts/recall-schedule-bench.mjs`
(measurement).

## What a step offers

Each VDF step, each partition mined gives a **recall plan**: H0 (one RandomX hash, no
storage read), then **range 1** in that partition and **range 2** anywhere in the weave,
10 contiguous chunks (2.6 MB) each. Reading range 1's held chunks gives one-chunk (H1)
tries. Two-chunk (H2) tries need the matching range-2 chunk as well, and pass about 100
times as often; H2 is built from H1, so **range 2 is worth nothing without range 1**.

A step is worth trying only until the next block arrives (about every 2 minutes, at
random); after that its solutions cannot make a block.

## The rule

1. Plan every partition as each step arrives. Planning costs no reads.
2. Queue each plan's reads: range 1's held chunks, and range 2's where both partners are
   held. A plan with nothing held is not queued.
3. Value: a plan's **expected solutions** = one-chunk tries × their pass chance +
   two-chunk tries × theirs. A read's value is what it adds: range 1 adds the one-chunk
   value, range 2 the two-chunk value once range 1 is read; before its partner is read,
   each counts half the two-chunk value.
4. Decay: value read `t` seconds after its step arrived keeps `exp(-t / 120 s)` (the
   chance no block has come yet).
5. Cost: the medium's time to read it **from where the reader is now** (seek or volume
   swap, plus transfer).
6. Each reader takes the waiting read with the **most kept value per second of cost**.
7. When a block arrives, drop every read for its step and earlier ones.
8. Try a plan (hash it) once its range 1 and any range 2 it needs are read.

Consequences, not extra rules: plans whose range 2 is held come first (about 101 times
the value for twice the reading), and once a reader has paid to reach a place, nearby
reads there are cheap and come next: an elevator order, and a mounted disc read out
before the next swap. With fast storage everything is read each step and the order does
not matter.

## Measured (simulated clock, `node scripts/recall-schedule-bench.mjs`)

24 of 80 partitions held (30% of the weave), 10 minutes, blocks every 2 minutes on average:

| medium | readers | scheduled | arrival order |
|---|---|---|---|
| NVMe drive | 1 | 100% | 100% |
| hard drive | 1 | 99.9% | 99.8% |
| USB flash stick | 1 | 76.8% | 36.2% |
| disc library (100 GB discs, 15 s swaps) | 1 / 8 / 32 | 0.7% / 6.7% / 29.2% | 0.1% / 1.6% / 6.2% |

Percentages are of an ideal miner's expected solutions. At a difficulty eased about 8×10⁸
times, the real `Miner` hashing what was read found 134 solutions where 143.5 ± 12 were
expected, and 97 where 110 ± 10.5 were expected on the USB stick (a plan stops at its
first solution, so counts run slightly under).

So: a hard drive keeps up (Arweave 2.9 asks about 5 MiB/s per partition), a slow stick
keeps most of its value by reading the right half, and a disc library needs many drives:
swaps, not bytes, are its limit.

## Not yet

- Media are modelled with weave offsets as positions and one position per reader; a real
  drive's layout, and several devices each with their own, would make costs exact.
- On the real clock, a plan's two ranges are read together when it is tried (browser
  storage has no positions to exploit); reading them apart needs a cache holding range 1
  until range 2 arrives.
- The node program keeps chunks on a drive with `--store <folder>` (apps/node/file-chunk-store.mjs:
  one sparse file per partition, chunks in weave order); the scheduler does not yet plan
  with that drive's real positions, only with measured read times.
- Each choice scans every waiting read (O(n)); an index by position would make it O(log n).
