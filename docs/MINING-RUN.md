# Mining run: plan, expected performance, and when to stop

A mining run fills whole partitions into the bucket with rented machines, then mines them
from the bucket until a block comes, a limit is reached, or a check below fails. This page
is the plan the launcher (`MineLaunch`, being built) checks itself against while it runs.
Figures are from docs/HOSTING.md (Dec 15 network figures, Dec 29 host measurements); the
launcher recomputes them from live figures before it starts and shows them for approval.

## Phases

1. **Plan** (spends nothing). Live network figures (difficulty, weave size, block time);
   the Fill cost plan on the offers listed now; BlockPriceEstimate for the cheapest holding
   at the chosen confidence. Shows partitions, machines, expected rates, cost lines and the
   stop checks below, with their thresholds. Nothing is rented without a yes.
2. **Fill** — FillLauncher per partition, machines taken cheapest per TB first, each machine
   once; reports every minute into the bucket (fill-jobs/).
3. **Mine** — one machine (or a few, if reads need it) runs `miner.mjs --store s3://… --read-budget free`
   on every filled partition, signing and posting any solution as a block.
4. **End** — a block is accepted, the money or time limit is reached, or a check fails.
   Machines are destroyed; what is stored stays until the person decides (deleting it is
   their call, and B2 bills by the byte-hour).

## Expected performance (95% confidence, 3-day fill, Dec 29 figures)

| what | expected | measured from |
|---|---|---|
| partitions held | 21–23 (76–83 TB) | BlockPriceEstimate at $0.41–0.57/TB |
| fill machines | 10–14 | Fill cost plan, 359 offers |
| each machine, steady | 45–156 chunks/s (11–39 MiB/s); median about 85 | ten hosts, Dec 29 |
| all machines together | about 400 MiB/s (1,600 chunks/s) | plan |
| from each of ~37 holders | about 11 MiB/s | plan; one node gave one machine ~21 MiB/s |
| fill cost | $34–43 machines, $26–29 storage while filling | BlockPriceEstimate |
| bucket answers 503 | under 1% of requests | Dec 21 after S3Pace (2 of 435) |
| mining reads | 63–70 MiB/s, 2.25–2.3× stored a month | within B2's free 3× |
| VDF steps | about 1 a second | network |
| expected wait for a block | 1.0–1.2 days; window 3.1–3.7 days for 95% | BlockPriceEstimate |
| total | $126–139 | BlockPriceEstimate |

## Stop checks

Each check names what it watches, the threshold, and what happens. "Replace" destroys the
machine and rents the next offer; "stop" ends the run, destroys every machine, and reports.

Fill:
- A machine's steady rate under 30 chunks/s ten minutes after its first batch: replace
  (its host is then measured, so the ranking passes over it). Built (Jan 1): the next best
  offer on another host is rented within the per-machine share of the money cap, the slice's
  claim is freed so the new machine takes it (skipping what is already saved), and the old
  machine destroyed; with no spare it keeps filling.
- All machines together under half the planned rate for 30 minutes: stop and report;
  the holders or the market are not what the plan assumed.
- Chunk asks failing (4xx and timeouts) over 30% for 15 minutes: stop; holders may be
  refusing or overloaded, and pushing harder would not be fair to them.
- Bucket 503s over 10% of requests for 10 minutes, or any pack dropped: stop.
- Spend passing the plan's fill lines by 25%: stop.
- A machine with no report for 10 minutes: replace (the machine also stops itself at its
  hour limit, so a lost launcher costs at most that).

Mine:
- VDF steps under 0.8 a second for 10 minutes: stop (mining would be behind the network).
- Recall ranges read late (after their step's deadline) over 5% for 10 minutes: add a
  reading machine once, then stop if still late.
- Reads on pace to pass 2.8× stored a month: slow to the free budget (the miner's
  --read-budget free does this already).
- Spend passing the plan's total by 25%: stop.
- No block by the end of the window (3× the expected wait at 95%): stop and report; this is
  the 5% the plan allowed for, not a fault.

Always:
- B2 storage under the account's cap minus 5% (B2 refuses writes past it).
- Every machine has its own hour limit; the launcher's total dollar limit is set before
  renting and cannot be raised while running.

## Reading from B2 while mining (Dec 31)

What the miner already does, and why it suits B2:
- **Reads by value** (RecallScheduler, docs/SLOW-STORAGE-MINING.md): each step's range 1
  in every held partition, and range 2 only when it lands in held data (about 100× the value
  for twice the reading); the most kept value per second of cost first; a step's reads
  dropped when a block arrives. Value decays only as blocks come (about every 2 minutes),
  so a B2 read's latency of tenths of a second costs well under 1% of a step's value.
- **Stays within free egress** (ReadBudget.freeEgressRate: 3× stored a month, billed by
  byte-hours); the plan reads about 2.3×, so the budget is headroom, not a limit. If it
  ever binds, the least valuable reads go first.
- **Transactions are free** on pay-as-you-go B2 (classes A–C since May 2026), so the
  number of requests costs nothing; only B2's request rate (about 500 a second an account,
  measured before) and latency limit them.

The open choice, layout: fills write packs in entropy order (one bucket across every
sector), so a recall range's 10 consecutive chunks sit in 10 packs.
- **Read packs as they are**: 10 ranged reads a range. 18 partitions at about 1.05 ranges
  a step is about 190 requests a second: under the account's rate, free, no extra pass.
- **Compact first** (bucket-compact): runs of 64 consecutive chunks, one ranged read a
  range (about 20 a second). Costs one read of everything (1× stored egress, inside the
  free 3× if spread over the month) and a rewrite (free), and days of a machine.
Measure ranged-read rate and latency on packs from the mining machine's region before
choosing; reading packs as they are is the default if the rate holds.

- **Write runs directly** (Jan 2, built): fills park chunks on the machine's disk
  (DiskChunkShelf, --run-buffer-place disk) until their run of 64 is whole, then write it
  as one object: one ranged read a range, no compaction pass. It needs 16 GiB of disk a
  machine (asked of Vast with the machine) and a share of at least 65,536 chunks (every
  real fill's is far more). Mining fills use --run-buffer 16.
