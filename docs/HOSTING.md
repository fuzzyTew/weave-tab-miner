# Hosting: helping a cloud get started

None of this is required. A browser tab can mine alone, and tabs find each other for a
public cloud through public Nostr relays (Trystero), with no server. Each item below
helps in a particular way. Pick the ones that match what you have.

| You have | Run | It helps by |
|---|---|---|
| A storage bucket (Backblaze B2, R2, S3) and any machine | the Node miner with `--store s3://…` | holding many partitions cheaply, off the machine |
| A storage bucket and only a browser (a public machine, a phone) | the web page, keeping its chunks in the bucket (section 1b) | filling the bucket and mining from it without installing anything |
| A small always-on machine (a VPS, a Pi) | the cloud server, behind Caddy | keeping the cloud's log while every tab is closed; relaying for members no direct link reaches |
| The same machine | your own Nostr relay | meeting without depending on public relays |
| Any static host | the built page | a copy of the page that does not depend on GitHub |

Everything here runs on Node 18 or newer, with no `npm install` needed: the runtime has no
dependencies, and the miner's RandomX is vendored.

```sh
git clone https://github.com/fuzzyTew/weave-tab-miner && cd weave-tab-miner
```

## 1. The Node miner, with chunks on Backblaze B2

Given a wallet (`--keyfile`), the miner builds, signs and posts a block for each solution,
as the page does, and mines on. Given only an address, it mines and stops at the first
solution, which it prints: with no key, there's nothing to sign with. The keyfile stays on
the machine running the miner; only blocks leave it.

**1. Create the bucket.** In the B2 web console, under Buckets, click Create a Bucket. Make
it private. Note its endpoint (shown on the bucket, like `s3.us-west-004.backblazeb2.com`).
The region is the middle part (`us-west-004`).

**2. Make a key.** Under Application Keys, click Add a New Application Key. Limit it to
that one bucket with read and write access. Note the keyID and the applicationKey; the key
is shown only once.

**3. Put the settings in the environment, not on the command line.** Other users on the
machine can see command lines in process lists. Keep the four values in a file only you
can read:

```sh
cat > ~/.weave-b2 <<'EOF'
export WEAVE_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
export WEAVE_S3_REGION=us-west-004
export AWS_ACCESS_KEY_ID=<keyID>
export AWS_SECRET_ACCESS_KEY=<applicationKey>
EOF
chmod 600 ~/.weave-b2
```

**4. Run.** Use your Arweave keyfile, the JSON file a wallet exports. Keep it readable
only by you (`chmod 600`).

```sh
. ~/.weave-b2
node apps/node/miner.mjs --keyfile ~/arweave-wallet.json --store s3://<bucket>/weave --medium hard-drive
```

It keeps two things under `~/.weave-tab-miner` (`--state` moves it):

- **The followed chain state.** A restart then catches up a few blocks rather than reading
  every account again.
- **The record of blocks it signed.** A restart can then never sign a second block at the
  same height, which the network punishes.

Keep that folder with the keyfile. Don't run two miners with one key.

Chunks go under `weave/<your address>/`, one object each, with an index of which are saved beside them, and they outlast the run. Run the
same command again and it picks up what's already there. If a setting is missing, the
miner names which one and exits.

Other S3-compatible stores work the same way. Change only the endpoint and region:

- **Cloudflare R2:** endpoint `https://<account id>.r2.cloudflarestorage.com`, region `auto`.
- **AWS S3:** endpoint `https://s3.<region>.amazonaws.com`, region `<region>`.
- **MinIO:** your server's URL, region `us-east-1`.

**What it costs, and the catch.** B2 stores a terabyte for roughly what a small VPS costs a
month, and B2's downloads are free up to three times what you store. The catch is that
each chunk read is one HTTP request, which takes tens of milliseconds. Mining reads chunks
for every VDF step, so a bucket mines more slowly than a local disk. The miner measures this
as it runs and says how many reads fit each step. A local folder is faster when you have the
disk: `--store /path/to/folder`.

**Several places at once.** Give `--store` more than once and the places are used as one,
filled in the order given, each up to its own `?target=`, each read within its own `&read=`
budget (the page's storage places work the same way):

```sh
node apps/node/miner.mjs --keyfile ~/arweave-wallet.json \
  --store "/mnt/ssd/weave?target=500GB" \
  --store "s3://<bucket>/weave?target=4TiB&read=free"
```

A bucket may also name `&endpoint=` and `&region=` (so two providers can be used at once);
its key still comes only from the environment.

**Reads add up.** Mining a whole partition (3.6 TB) reads both recall ranges each step: 20
chunks, 5 MiB, about once a second. That is about 430 GB a day, 13 TB a month, against B2's
free 10.8 TB for 3.6 TB stored. Past that, B2 charges for downloads; Cloudflare R2 charges
nothing for downloads but more for storage and per read. A bucket that is only partly filled
is read only when a recall range lands on what it holds, so it reads in proportion.

**Reading within the free allowance.** `--read-budget free` (the default for an `s3://`
store; in the page, the setting under the bucket's fields) keeps mining's reads within B2's
free downloads, recomputed as the bucket fills. Recall ranges are read best first, so the
reads given up are the least valuable, and earnings fall only by their share: for a whole
partition, about a fifth of reads, and no download charges. `--read-budget unlimited` suits
R2 and local disks; a number caps it at that many MiB a second.

## 1a. Filling one bucket from many temporary machines

Filling is the slow, expensive part: a bucket's storage is billed while it fills, so the
faster it fills, the less a first block costs. Fetching and packing split cleanly, so
many rented machines (hourly ones, such as vast.ai's) can fill one bucket at once, then be
torn down, leaving one small always-on machine (a $5 Vultr VPS: B2 charges Vultr nothing
for downloads) to mine.

**Each temporary machine** fills its own partition, naming itself as a writer so each
keeps its own index in the bucket (several writers never overwrite each other's):

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… WEAVE_S3_ENDPOINT=https://s3.<region>.backblazeb2.com WEAVE_S3_REGION=<region>
node apps/node/miner.mjs --address <pool or your address> --partition <N> --chunks <how many> \
  --store "s3://<bucket>/weave?writer=host-<N>" --run-buffer 16
```

Give each machine a different `--partition` (and a different `writer=`). Arweave nodes
limit each address separately, so many machines also fetch faster than one.

**Or let the launcher start them** (`apps/node/fill-launcher.mjs`): every machine runs one
script, `miner.mjs --fill-only --fill-slices N --fill-job <id>`, which claims a free slice of
the partition through the bucket and saves a report beside the chunks, both in that launch's
own folder (`fill-jobs/<id>/claims/`, `fill-jobs/<id>/reports/`), so a later launch never
mistakes an earlier one's report for its own. A fill skips chunks the bucket already holds,
so launching again adds chunks. With `--hosts vast` it rents the cheapest Vast.ai machines
with enough cores and bandwidth, and each destroys itself when done. With `--hosts akash`
it writes an Akash Network deployment file asking for N copies of the container, to deploy
in Akash Console with a wallet; the escrow deposit made there is the most it can spend, and
the launcher says when to close the deployment. The launcher watches the reports,
destroys any machine that finishes, crashes, or outlives `--max-hours`, and refuses a plan
whose worst case passes `--max-dollars`. Start with one machine and `--dry-run`, then a
small real run, to measure what one machine does before renting many:

```sh
export VAST_API_KEY=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… WEAVE_S3_ENDPOINT=https://s3.<region>.backblazeb2.com
node apps/node/fill-launcher.mjs --store s3://<bucket>/weave --address <address> --partition <N> \
  --machines 1 --chunks 4000 --max-dollars 1 --max-hours 1 --dry-run
```

On a Windows computer without admin rights, one paste installs Node for this user if it is
missing, fetches this repository and starts the launcher (it asks for everything else):

```powershell
if (!(Get-Command node -ea 0)) { winget install -e --id OpenJS.NodeJS --scope user --accept-package-agreements --accept-source-agreements; $env:Path = [Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine') }; $d="$env:TEMP\weave"; iwr https://github.com/fuzzyTew/weave-tab-miner/archive/refs/heads/main.zip -OutFile "$d.zip"; Expand-Archive -Force "$d.zip" $d; node --use-system-ca "$d\weave-tab-miner-main\apps\node\fill-launcher.mjs" --show-passphrase
```

**Without anyone at a terminal**, the `Test fill` workflow (.github/workflows/test-fill.yml)
runs the same launcher from GitHub, started from the Actions tab or with `gh workflow run
test-fill.yml -f chunks=4000 -f max_dollars=0.10`. It needs one repository secret, `WEAVE_LAUNCHER_PASSPHRASE`: run the launcher once with
`--make-launcher-account`, type your account's passphrase, and it makes a launcher-only account
(the bucket in use, its keys and the Vast.ai key; none of the cloud's member key or key shares)
under a new random passphrase it shows once. Six separate secrets also work (listed at the top of
the workflow). It never prints them, refuses a cap over $0.05, and runs one fill at a time.

`--use-system-ca` trusts the certificates Windows trusts (a network that inspects secure
connections installs its own). Afterwards `Remove-Item -Recurse -Force "$env:TEMP\weave*"`.

The bucket key travels in each machine's start script, which its host can read: use a key
limited to this one bucket. 4000 chunks is about 1 GB, inside B2's free 10 GB.

**Measured, one Vast.ai machine at a time, 4000 chunks each unless the row says otherwise (partition 65 until Dec 15, then the best-held one):**

| Run (2026) | Machine | Seconds | Packing | What limited it |
|---|---|---|---|---|
| Dec 4 | 24 threads, 1 packing | 776 | 139 s | fetching: 6 at once from two gateways |
| Dec 5, 13:05 | 1 packing thread | 781 | 295 s | packing blocked fetching (one thread, main loop) |
| Dec 5, 13:50 | 12 threads | 760 | 226 s | packing asked one entropy at a time (fixed since) |
| Dec 5, 14:37 | 25 threads | 371 | 292 s | each batch waited ~10 s for its upload at ~3.3 MB/s (now beside packing) |
| Dec 7, 23:41 | 19 cores, 8 GB, WebAssembly | 1,403 | 451 s | one node, the pacer down to 2 at once on noise |
| Dec 8, 00:23 | 19 cores, 8 GB, WebAssembly | 233 | 124 s | packing on 7 of 19 cores (8 GB: 640 MiB a thread) |
| Dec 8, 02:30 | 19 cores, 16 GB, native | 260 | 46 s | uploads: 4 at once at about 1 MB/s each (Korea to us-east) |
| Dec 8, 02:49 | 19 cores, native, 32 saves | 185 | 49 s | fetching idle while each batch packed and queued its save |
| Dec 8, 02:59 | 19 cores, native, fetch ahead | 171 | 53 s | 30 s at the start asking positions no node has (now remembered) |
| Dec 8, 03:14 | 23 cores, native | 183 | 58 s | one node serving 99.7% (its answers slowing with load) |
| Dec 8, 07:45 | 13 cores, native, spread | 213 | 137 s | 11,936 entropies: unpacking from 13 nodes' packings |
| Dec 8, 08:17 | 19 cores, native, 3 packings | 140 | 54 s | 3 nodes, 3,456 entropies; uploads 8.6 MB/s |
| Dec 9, 00:29 | 13 cores, native (Korea) | 173 | 55 s | fetching: the pacer held 22 at once on slower answers (3 nodes at 0.39 s) |
| Dec 9, 00:36 | same, 64 fetches at once | 116 | 77 s | fetching (0.55 s an answer, twice as many served) |
| Dec 9, 00:40 | same, 128 at once, 64 saves | 108 | 82 s | packing: fetches often idle, waiting for it |
| Dec 10, 01:37 | 19 cores, 38 threads (2×), Korea | 122 | 91 s | packing: 1,220 entropies; 2× threads gained ~2% on 93 s |
| Dec 12, 11:05 | 12 cores (France), 17 threads | 85 | 49 s | 160 entropies made, 160 distinct |
| Dec 12, 11:08 | same type, 11 threads | 93 | 59 s | 640 entropies made, 640 distinct: about 1 thread-second each |
| Dec 13, 09:49 | 12 cores (France), 1 packing a footprint | 75 | 41 s | packing split: unpack 7, check proofs 12, pack 22 s; RandomX 20 thread-s for 160 entropies |
| Dec 13, 09:56 | same, node:crypto SHA-256, word XOR | 75 | 23 s | unpack 1, check 5, pack 18 s; fetching ramps up and tails off |
| Dec 14, 00:59 | 20 cores (Korea), 12,000 chunks | 312 | 91 s | sources: nothing served for the first ~75 s (footprint probes, failures), then ~65 chunks/s; 0.83 s a chunk request |
| Dec 14, 16:11 | 12 cores (France), host base64 decoding | 132 | 12 s | packing: unpack 0.2, check 3, pack 9 s; still nothing served for the first ~70 s |
| Dec 15, 07:20 | 8 cores, 8 GB (Korea) | 411 | 33 s | sources: ~75 s with nothing served again; 1,837 MiB fetched for 1,000 MiB of chunks (racing) |
| Dec 15, 07:30 | same type | — | — | killed (status 137): sized from the machine's 15.5 GiB, not the container's 8 GB; it skipped 300 positions the run before marked unavailable |
| Dec 15, 22:44 | 12 cores (France), fresh bucket, partition 61 | 87 | 19 s | start fixed: 657 chunks served in the first 15 s; fetching done by ~60 s, then uploads |
| Dec 15, 22:50 | same, prebuilt native packer | 78 | 20 s | packer ready 4 s after the machine ran; 1,348 MiB fetched for 1,000 MiB (racing) |
| Dec 16, 14:01 | 10 cores, 8 GB (Korea), packs in parts | 75 | 38 s | 159 bucket requests in all (32 batches as one pack object); the 8 GB container no longer ran out of memory |
| Dec 17, 05:10 | 20 cores (Korea), partition 86 kept | 123 | 27 s | survey of every reachable node (128, 45 s): partitions held 40–43 times a chunk, so 86 (40.4) stayed |
| Dec 17, 20:26 | same type, binary /chunk2 from nodes | 84 | 28 s | 1,005 MiB fetched for 1,000 MiB of chunks (was 1,348 as base64 JSON); 3,995 of 4,000 from nodes |
| Dec 18, 11:38 | same type, started from the launcher's 127 nodes | 96 | 37 s | 1 /info request (was 257); the first 15 s still went to 643 footprint probes and 213 failing gateway /chunk asks |
| Dec 19, 02:50 | 24 cores (Korea), first fill recorded per host | 117 | 36 s | the job now says which offer each machine was; later launches learn per host and country |
| Dec 19, 18:01 | 12 cores (France), poor gateways asked last | 77 | 24 s | steady 80 chunks/s (20 MiB/s) from the first batch held; gateway /chunk asks 383 (was 795); chunk2 at ~96/s from 15 s |
| Dec 20, 09:11 | 20 cores (Korea), 12,000 chunks | 309 | 85 s | steady 51 chunks/s (12.8 MiB/s), $0.87/TB of machine time; limited by sources: chunk2 ~55/s for 4 min, only ~19 asks in flight on average of 57 allowed; packing 85 s of 309; bucket 479 requests |
| Dec 21, 00:41 | 12 cores (France), 12,000 chunks, 128 at once fixed, one packing a footprint | 205 | 59 s | steady 84 chunks/s; one node served 11,720 of 12,000 chunks: the pace was that node's, and answers slowed as more was asked of it |
| Dec 21, 00:53 | 12 cores (France), 12,000 chunks, auto (three packings a footprint) | 158 | 79 s | steady 108 chunks/s (27 MiB/s), $0.37/TB of machine time; three nodes served 4,757, 3,727 and 3,517; 1,664 entropies made |
| Dec 21, 01:22 | 12 cores (France), 12,000 chunks, four footprints side by side, one packing each | 127 | 64 s | steady 119 chunks/s (30 MiB/s), $0.35/TB of machine time; five nodes served 1,522–3,264 each; 1,120 entropies made (was 1,664); B2 answered 144 of 504 bucket requests 503 (SlowDown), up to 74 s |
| Dec 21, 16:36 | 12 cores (France), 12,000 chunks, every bucket request paced (S3Pace) | 163 | 59 s | steady 129 chunks/s (32 MiB/s), $0.30/TB of machine time; bucket 503s 2 of 435 (was 144 of 504), no pack dropped; four nodes served 94–5,008 each |
| Dec 22, 07:45 | 14 cores (Korea), 12,000 chunks, six footprints side by side | 200 | 91 s | steady 72 chunks/s; still four nodes; the pacer held 60–93 at once all run, nearly every window marked crowded after a first window estimated at 197 a second |
| Dec 22, 07:52 | 10 cores (Korea), 12,000 chunks, pacer's best from the last 12 windows | 352 | 86 s | steady 87 chunks/s; the pacer ranged 64–168 at once; three nodes served 1,080–7,348 each |
| Dec 22, 23:10 | 10 cores (Korea), 12,000 chunks, unknown holders' packing probed once | 253 | 107 s | steady 69 chunks/s; eleven nodes served ~330–2,090 each (was three or four); chunk2 asks averaged ~28 in flight though the pacer allowed 60–145; gateway /chunk asks 599 of 674 failed |
| Dec 23, 14:51 | 12 cores (Korea), 12,000 chunks, fetch waits reported | 368 | 100 s | steady 45 chunks/s (11 MiB/s); 96 positions in flight on average, never idle below the pacer, never held by packing or saving; each served chunk spent 2.7 s being asked though a /chunk2 ask's headers came in 0.54 s: the bodies shared about 11 MiB/s, the host's real download |
| Dec 29, 17:08 | 10 cores (Korea), 8,000 chunks | 214 | 86 s | steady 46 chunks/s (11 MiB/s), $0.041/h |
| Dec 29, 17:15 | 20 cores (Korea) | 124 | 75 s | steady 100 chunks/s (25 MiB/s), $0.042/h |
| Dec 29, 17:20–17:32 | 10 cores (Korea), one machine three times | 145–148 | 73–79 s | steady 69–75 chunks/s (17–19 MiB/s), $0.040/h: the ranking kept renting this known cheap machine |
| Dec 29, 17:51 | 12 cores (Vietnam), --explore | 138 | 106 s | steady 73 chunks/s (18 MiB/s), $0.054/h |
| Dec 29, 17:56 | 8 cores (Germany), --explore | 91 | 63 s | steady 134 chunks/s (34 MiB/s), $0.051/h, $0.42/TB |
| Dec 29, 18:01 | 8 cores (Oregon, 4.5 Gbps), --explore | 115 | 98 s | steady 95 chunks/s (24 MiB/s), $0.052/h; packing-bound on 7 threads |
| Dec 29, 18:05 | 16 cores (Türkiye), --explore | 100 | 42 s | steady 156 chunks/s (39 MiB/s), $0.056/h, $0.40/TB |
| Dec 29, 18:10 | 10.7 cores (Quebec), --explore | 116 | 78 s | steady 87 chunks/s (22 MiB/s), $0.056/h; packed on 64 threads though 10.7 cores were its share |
| Dec 29, 20:21 | 10.2 of 64 cores by quota (Quebec), packer tuned on the machine | 138 | 95 s | 11 at once made 53 entropies a second, 64 at once 19: kept 11; steady 77 chunks/s |
| Dec 31, 02:39 | 12 cores (Missouri), 8,000 chunks, $0.035/h | 116 | 34 s | steady 79 chunks/s (20 MiB/s); the first measurement kept in fill-measurements.json |
| Dec 31, 17:51 | 12 cores (Korea), 8 GB, --explore, RunWatch on | 212 | 88 s | 9.4 MiB/s; the watch read live ask and bucket counts (10 bucket requests at 1 min, none slowed) |
| Dec 31, 18:01 | 24 cores (Korea), --explore | 121 | 84 s | steady 101 chunks/s (25 MiB/s), $0.042/h |
| Dec 31, 18:07 | 10.7 of 64 cores by quota (Quebec), --explore | 137 | 89 s | steady 81 chunks/s (20 MiB/s), $0.056/h; packed 11 at once |
| Dec 31, 18:13 | 16 cores (UK), --explore | 124 | 28 s | steady 72 chunks/s (18 MiB/s), $0.049/h |
| Jan 1, 09:33 | 10 cores (Korea), --explore, with replacement built | 139 | 75 s | steady 80 chunks/s (20 MiB/s), $0.040/h; nothing to replace in a short fill; the report read after the machine ended |
| Jan 2, 15:51 | 10 cores (Korea), run buffer on disk (DiskChunkShelf) | 345 | 80 s | steady 85 chunks/s; 8,000 chunks complete no run (65,536 needed), so none parked, as expected; a slow tail of chunks no holder had |

The Dec 9 Korea machine measured its own uploads to B2 first (`--upload-bench 4,16,64`: 8 MiB
objects): 10.0 MiB/s with 4 at once (2.8 MiB/s each), 19.4 with 16, 19.0 with 64. So from
Korea one upload is slow but about 16 at once reach the machine's path to us-east (~160 Mbit/s
of its advertised 624), and a fill's saves (up to 32 at once) were not what held it. On that
13-core machine the three come close: packing about 12 MiB/s, fetching 15 or more with enough
in flight, uploads 19. The pacer now backs off only when sources serve less (FetchPacer).

Entropies made equal the distinct ones asked for, so nothing is computed twice; what varies
is what the chunks need: 32 a footprint for our packing, plus 32 for each node packing they
arrive in. At about a thread-second an entropy (the Dec 12 guess; Dec 13 measured 0.13, below),
our own packing alone is about 8 MiB a thread-second (1,024 chunks per 32), far above fetching or uploading; unpacking from several
node packings is what makes packing the limit. Threads past the cores add little.

RandomX itself is cheap: about 0.13 thread-seconds an entropy (makingMs over made), so our
own packing is about 64 MiB a thread-second and unpacking one node packing halves that. The
rest of "packing" was the fill's one JavaScript thread: hashing every chunk in plain
JavaScript (proofs, and again for the bucket's signature), byte-wise XOR, and the fetching
it shares the thread with.

The 12,000-chunk fill cost about $0.0044 of machine time (6m20s at $0.042/h) for 3 GB:
about $1.50 a TB of filling, beside B2's storage. Its RandomX took 0.32 thread-s an entropy
(832 in 263 s), against 0.13 on the France machines.

Asking each footprint of 12 random nodes read a partition as 5.5 holders a chunk one day and
2.5 the next; asking every node the launcher reaches (128 on Dec 17) reads 40–43 for the best
partitions, close together, so a bucket now keeps its partition unless another is held twice
as well.

From Dec 19 the launcher learns fill rates per host and country from the reports (each job
records which offer each machine was), starting from the advertised machine as a weak guess
and moving toward what fills measured. It ranks offers by an optimistic bound, half again
better for a host never measured, so new hosts get tried and a host that delivers less than
it advertises sinks.

From Dec 20 offers whose hour would pass the money cap are left out before ranking: the
optimistic bound had put an unmeasured $0.054/h host first, and a $0.05 test fill refused
to start.

**What a block costs (first estimate, Dec 20)**, from `BlockPriceEstimate`
(src/mining/block-price.js) at the Dec 15 network figures (difficulty from blocks
2062825–2062835, weave 393 TB, a block every ~146 s, reward ~0.126 AR). It holds whole
partitions in B2 until a block comes with 95% probability (about 3 expected waits), and
sweeps how many partitions:

| fill $/TB | cheapest holding | expected wait | window | fill | storage | storage while filling (1 day) | reads | transactions | miner | total |
|---|---|---|---|---|---|---|---|---|---|---|
| 0.50 (France, Dec 19) | 26 partitions, 94 TB | 0.8 days | 2.5 days | $47 | $53 | $11 | $0 | $0 | $3 | $114 |
| 0.87 (Korea, Dec 20) | 20 partitions, 72 TB | 1.4 days | 4.1 days | $63 | $68 | $8 | $0 | $0 | $5 | $144 |

Each line against its minimum: fill is the measured machine time (the minimum is packing-
bound, about 3× faster where sources keep up); storage is exactly bytes × time at
$6.95/TB-month (the minimum for the window); reads are free because a step reads only the
first recall range of each held partition and the second only when it lands in held data,
about 2.2× the stored bytes a month, within B2's free 3× egress (reading every second
range would pass it once more than ~70 partitions are held); transactions are free on
pay-as-you-go B2; the miner is one machine at $0.05/h, though reading ~60 MiB/s may need a
dearer one or a few (still a few dollars). Fewer partitions wait far longer (one partition:
275 days); more cost more to fill than they save in storage. At 99% (4.6 waits) the
storage and miner lines grow by half: about $190 at $0.87/TB. Not yet counted: whether the
network serves 72 TB in a day to ~60 machines, and the light node that turns a solution
into a block.

**One node set the pace (Dec 21).** The filler walked one footprint (1,024 chunks sharing
entropies) at a time, and with one node packing allowed per footprint every chunk went to
the same node: 11,720 of 12,000, at about 84 chunks/s however many were asked at once (128
at once only doubled each answer's time). Three packings a footprint spread it over three
nodes (108 chunks/s) but unpack three times. From Dec 21 the filler walks up to four
footprints side by side (`--footprints-at-once`, auto for fills), and each new footprint
prefers a node no other footprint is using: several nodes at one packing a footprint.
A 12,000-chunk fill is about 3 GB in the bucket, so test-fills must be cleared between
them: the third that day met B2's storage cap (12.7 GB were deleted afterwards), and its
packs' completions were refused while parts went on uploading, so it hung ten minutes
until the launcher stopped it. Now a pack refused by the cap makes the next save throw,
and the fill stops.

Side by side (Dec 21, 01:22): 119 chunks/s from five nodes with a third fewer entropies
than three packings a footprint, so $0.35/TB of machine time. At that fill price the
block estimate's cheapest holding is 30 partitions (108 TB) for about $99 at 95%. The
next limit showing is B2 itself: 144 of 504 bucket requests answered 503 SlowDown.

**B2 SlowDown (Dec 21, later).** Those 503s were not a rate limit the fill outran (about
3.5 bucket requests a second) but answers it gave up on too soon: three tries over three
seconds, after which a pack's directory or completion failed and the whole pack was
dropped to be filled again. Only clearing the bucket backed off properly. Now every
request an S3Client makes shares one S3Pace: asked to slow down, the requests at once
halve and the refused one waits 2 s, doubling up to a minute (or the Retry-After named),
up to eight times; the number at once creeps back up as requests go through. Clearing uses
the same pace instead of its own copy. The next 12,000-chunk fill met two 503s in 435
requests and dropped nothing; at $0.30/TB the cheapest block holding is 31 partitions
(112 TB), about $93 at 95%.

**The pacer's memory (Dec 22).** The fetch pacer judged crowding against the most it had
seen served, fading half a percent a window; a fill's first window (fresh sources, an
estimate of 197 a second) then outweighed every later one (40–150), and the pacer stayed
between 60 and 93 requests at once for the whole run. Now the most served is the best of
the last 12 windows (a minute), so a fast window is forgotten and the pacer climbs again.
Six footprints side by side instead of four reached no more nodes (four), so the number of
nodes holding a partition's chunks, not footprints at once, is what spreads a fill now.

**Holders went unasked (Dec 22, later).** A footprint's chunks come from as many node
packings as allowed (one each, side by side); once that room was full, holders whose
packing address was not yet known were deferred behind the gateways, so never asked, so
never known. An operator's other nodes sharing the warm address (165.254.143.*,
38.29.227.*) sat unused. Now each such holder is asked once on the side for the chunk in
hand, to learn its packing; one sharing a warm address then serves at no extra unpacking.
The next fill drew on eleven nodes instead of three or four, but ran no faster on its
Korean host (69 chunks/s): the fetcher kept only ~28 asks in flight of the 60–145 the pacer
allowed, so the next limit is inside the fill (what holds positions back from being asked),
not the nodes.

**Where the time goes (Dec 23).** Fill reports now say where a fetch's time went
(`fetchWaits`). On a Korean host advertising 700 Mbps the fill kept 96 positions in flight
on average, never idled below the pacer, and was never paused by packing or saving; each
served chunk spent 2.7 s being asked while the headers of a /chunk2 ask came in 0.54 s, so
the chunk bodies were sharing the host's real download, about 11 MiB/s. (The ~28 "in
flight" read on Dec 22 counted headers only.) The fill is bound by the host's link, which
is what the offer ranking learns per host and per country (Dec 18): France served 32 MiB/s
at $0.037/h ($0.30/TB), Korean hosts 11–20 MiB/s at $0.04/h ($0.6–1.0/TB). Packing was busy
about a quarter of the time on these hosts, so fewer cores with a fast link is the better
buy, which the ranking already favours as it learns.

**Block price, final estimate (Dec 23).** At the Dec 15 network figures, holding whole
partitions until a block comes with 95% probability, the cheapest holding and total cost:

| fill $/TB | fill takes | holding | window | fill | storage | storage while filling | reads | transactions | miner | total |
|---|---|---|---|---|---|---|---|---|---|---|
| 0.30 (best host) | 1 day | 31 partitions, 112 TB | 1.7 days | $33 | $45 | $13 | $0 | $0 | $2 | $93 |
| 0.50 | 3 days | 22, 79 TB | 3.4 days | $40 | $62 | $28 | $0 | $0 | $4 | $134 |
| 0.50 | 7 days | 18, 65 TB | 5.0 days | $32 | $75 | $53 | $0 | $0 | $6 | $166 |
| 1.00 (Korean hosts) | 7 days | 15, 54 TB | 7.2 days | $54 | $89 | $44 | $0 | $0 | $9 | $196 |

A budget of about $200 covers 95% under the pessimistic row and about $250 covers 99%.
Reads stay within B2's free egress (about 2.2–2.4× stored a month) and B2 transactions are
free, so those lines are at their minimum of zero; storage is at its minimum for the window;
fill is the measured machine time. Not measured: whether the partition's ~37 holders serve
60–100 TB to many machines within days (each Korean or French host drew 11–32 MiB/s from
4–11 of them), a later difficulty change, and the light node that turns a solution into a
block.

**Filling cost from the market (Dec 29).** `FillCostPlan` and the Fill cost plan workflow
(rents nothing) take the Vast.ai offers listed now, each machine once, at the rates fills
measured on their host or country (else the advertised guess), cheapest per TB first,
until together they meet a deadline; a second total has every unmeasured machine give half
its guess. Clearing test fills had been erasing the fill reports the ranking learns from;
it now keeps them, and `--explore` with a shorter `max_hours` rents only hosts not yet
measured, at dearer hourly prices within the $0.05 cap. Ten fills measured 11–39 MiB/s
(Korea 11–25, Vietnam 18, Oregon 24, Germany 34, Türkiye 39). Machine cost for 112 TB,
from 359 offers:

| deadline | machines | machine cost (expected … if unmeasured give half) | from each of 37 holders |
|---|---|---|---|
| 1 day | 32–44 | $57–77 ($0.51–0.69/TB) | 34 MiB/s |
| 3 days | 10–14 | $46–64 ($0.41–0.57/TB) | 11 MiB/s |
| 7 days | 4–7 | $42–57 ($0.38–0.51/TB) | 5 MiB/s |

One node served one machine about 21 MiB/s (Dec 21), answering slower when asked more, so
a one-day fill likely asks more of the holders than they give; three days asks about half
that. At $0.41–0.57/TB and a three-day fill, the block estimate is $126–139 at 95%. How
nodes answer many machines at once is still unmeasured, and would change as use changes.
A Quebec machine packed on 64 threads though its share was 10.7 cores: packing threads
should follow the container's CPU quota as HostMemory follows its memory limit.

**Threads under a CPU quota (Dec 29, later).** HostCpu reads the container's quota (cgroup
v2 cpu.max, v1 cfs_quota_us over cfs_period_us). Under one, the packer starts a thread per
visible core and times asking the quota's number at once against every visible core, in
the order A B B A on fresh keys, keeping the faster. On the Quebec share (10.2 of 64 cores)
11 at once made 53 entropies a second and 64 at once 19, nearly three times slower, as
CFS throttling (the kernel pausing a group that used its quota) and threads competing for
cache would lead one to expect. Without a quota a thread a core stays (two a core gained
~2%, Dec 10). Machines sold as whole-core shares ("10 of 20") were pinned cores, seen as
cores, with no quota.

**Measurements kept, and the mining run's sheet (Dec 31).** The Dec 29 host measurements were
gone two days later: test-fills has a lifecycle rule, and fill reports lived in it. Each
fill's measured facts now also go to fill-measurements.json at the bucket's top
(FillMeasurements), which the offer ranking and plans read. The Fill cost plan workflow now
prints the mining run's approval sheet (MinePlan) from live blocks: at height 2,073,602
(weave 394 TB, a block every 135 s), with no hosts measured, the cheapest run held 17
partitions for $186 expected and 12 for $257 if unmeasured machines give half (3-day fill,
95%). Those totals rest on guessed machine rates; they fall as fills measure hosts again.

Later that day the launcher began feeding RunWatch each progress reading (on by default):
a stop verdict stops every machine, and a machine named for replacement is said until
multi-partition orchestration can replace it; a live fill showed the ask and bucket counts
arriving. Five hosts were measured again (15–25 MiB/s steady). The plan had guessed every
unmeasured machine at the highest fetch peak any report showed, about 51 MiB/s; it now
guesses the median steady rate (20 MiB/s). The sheet then rested 77–100% on measurements,
and its expected and pessimistic totals met: 18 partitions (65 TB), $146 with a 3-day fill
or $166 with a 7-day one, at 95% (height 2,074,042, a block every 146 s).

The "waste" in fetching is mostly encoding, not racing: a chunk comes as base64 in JSON,
4/3 of its bytes (1,348 MiB fetched for 1,000 MiB of chunks is 1.35×); duplicate races
add little. A binary chunk endpoint would save that quarter.

The network log of each fill (NetworkLog; the launcher prints it as the fill ends) is what
found each of these: requests in flight over time, time waiting by kind of request, the
busiest hosts. Machines differ more than the code between some runs: the same offer type
gave uploads of 1 to 6 MB/s.

Each cost about $0.01 and destroyed itself. Fetching now peaks at 8–13 MiB/s, mostly from
arweave.net and turbo-gateway.com; about 13% of positions there are holes in the weave,
found once and remembered (`fill-holes/v2/`). The launcher's `FillThroughputModel` turns
reports like these into each offer's estimated rate and dollars per TB, and gets better as
reports with thread counts and peak fetch rates collect in the bucket.

What a partition (3.6 TB, 13.7 million chunks) costs in machine time, by the 14:37 run:

```python
partition_chunks = 3_600_000_000_000 // 262_144          # 13,732,910
overall_rate = 4000 / 371                                # 10.8 chunks/s as measured (2.7 MiB/s)
hours = partition_chunks / overall_rate / 3600           # about 354 machine-hours
dollars = {price: hours * price for price in (0.045, 0.10)}   # about $16 and $35
source_rate = 13 * 2**20 / 262_144                       # 52 chunks/s: the best fetch seen
hours_source_bound = partition_chunks / source_rate / 3600    # about 73 if packing and uploads keep up
requests_per_second = 500                                # B2's stated limit for one account
run_bytes = 64 * 262_144                                 # one write holds a run of 64 chunks
account_write_limit = requests_per_second * run_bytes    # about 8 GB/s: far past what machines send
```

Machine-hours cost the same split over many machines; more machines shorten the wall time.
B2's limit is on requests (about 500 a second per account), and a run of 64 chunks goes up
in one request, so the account is not what limits the wall time: the one-machine bench's 47
MiB/s measured that machine, not B2. What limits it is the sources chunks are fetched from,
and the machines' budget. Storing the partition
in B2 then costs its storage price per TB-month for 3.6 TB (check the current price), and
mining reads it by range (about $2 a month per partition, from the earlier bench).

**Then compact once**, from any machine: `node apps/node/bucket-compact.mjs
"s3://<bucket>/weave"` turns runs of 64 consecutive chunks into one object each, so mining
reads a recall range in one request (two a step per partition) instead of ten.

**What the bench measured on B2** (`Measure a B2 bucket` workflow, from a GitHub runner):
one object per chunk wrote at 7–11 MiB/s before B2 answered "SlowDown"; runs of 64 chunks
wrote at about 47 MiB/s from 8 writers at once (more writers were slower), and ranged reads
of a recall range ran at about 74 a second, enough for about 37 partitions from one
machine. B2 refuses downloads past an account's daily cap (2,500 free a day while caps are
at $0): raise it under "Caps & Alerts" before mining.

**Writing runs directly.** The filler packs one position across every sector, then the
next, so a run of 64 consecutive chunks is whole only after 64 positions. Add
`--run-buffer <GiB>` to hold chunks in memory until their run is whole and write each run
in one request: a whole partition's runs need 16 GiB, so give a large rented machine
`--run-buffer 16`; with less, the runs waiting longest go as single chunks, and
`bucket-compact` joins them afterwards. A fill smaller than 64 positions of every sector
(65,536 chunks), such as a 4,000-chunk test fill, completes no run, so it saves every chunk
as its own file: packing a run's consecutive chunks first would cost a RandomX entropy per
chunk instead of one per 1,024. Those files are what a clean-up deletes one by one
(`fill-launcher.mjs --clear-bucket`, or the Clear bucket workflow). So the Test fill
workflow fills the folder `test-fills` (`--folder`), not the store's own, and a B2 lifecycle
rule on that folder alone (bucket → Lifecycle Settings → custom: file path `test-fills/`,
days till hide 1, days till delete 1) clears each test about two days later with no
requests, while `weave/` stays permanent.

## 1b. The web page, with chunks in a bucket

The page keeps its chunks in a bucket the same way the Node miner does (the same
`S3ChunkStore`, the same folder layout), so either can fill a bucket and either can mine
from it: seed it from a public machine or a phone, mine from it on a server, or the other
way round.

**1. Let web pages use the bucket, once.** A browser refuses to talk to a bucket unless the
bucket allows it (CORS). From any machine with Node:

```sh
WEAVE_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com WEAVE_S3_REGION=us-west-004 \
AWS_ACCESS_KEY_ID=<keyID> AWS_SECRET_ACCESS_KEY=<applicationKey> \
node apps/node/bucket-cors.mjs <bucket>
```

This allows reading, writing, listing and deleting, with the key, from any page. Add origins
after the bucket name (`https://fuzzytew.github.io`) to allow only those pages. Without
Node: in Cloudflare R2's dashboard, the bucket's settings take a CORS policy (allow GET, PUT,
DELETE and HEAD, and the headers authorization, x-amz-date, x-amz-content-sha256).

**For B2 from a browser only:** B2's web console cannot set this. Its CORS choices ("share
everything…", even for the S3 API) do not answer the page's signed requests. This
repository's GitHub Actions can, with nothing installed:

1. In the repository's Settings, Secrets and variables, Actions, add two secrets:
   `B2_KEY_ID` and `B2_APPLICATION_KEY`, an application key allowed to change the bucket.
   B2's master key does not work with the S3 API, so make an application key.
2. In the Actions tab, choose "Allow the page to use a B2 bucket", Run workflow, and give
   the bucket's name.

It runs the `b2` tool with rules allowing `s3_get`, `s3_head`, `s3_put` and `s3_delete`.
When the page still says the browser blocked it, the browser's console (F12) names the
missing header, and the Activity log holds the page's own details.

**2. In the page**, open Storage, "Where chunks are kept", then "Add a bucket". Fill in the
endpoint, region (`auto` for R2), bucket, folder (`weave/`, as `--store s3://<bucket>/weave`),
key ID and key, how much it may hold, and how fast mining may read it, and press "Add this
bucket". It says what is already there and holds the chunks saved for the address it mines
for. Places fill in order, each to its own amount: this browser first (untick it to keep
everything in buckets), then each bucket as added. Several buckets, or folders of one, can
be in use at once; "Stop using" leaves a bucket's chunks where they are.

**On a public machine:** make a key for this one bucket, untick "Remember the key on this
device" off (it is off by default), use a private window, and delete the key in B2 when you
are done. Anyone at that machine could read a remembered key.

**Phones** can seed too: packing is RandomX work, slow on a phone (it shows its rate), but
every chunk it packs is one a miner elsewhere need not.

**Packing is per address.** Chunks packed for one address are mined only for that address.
Seed for the address you will mine for; to move to another (a private key now, the cloud's
pool key later), "Repack for this address" in Storage reads them back and packs them again.

## 2. The cloud server, on a small always-on machine

It keeps a copy of the cloud's signed log, so a cloud survives every tab closing. It also
relays messages between members who can't link directly. It holds no keys, and members'
directed messages are sealed, so it can't read them. It can drop messages or withhold them,
so run more than one if that matters.

**1. Run it under a service manager.** Here, it's systemd:

```ini
# /etc/systemd/system/weave-cloud.service
[Unit]
Description=weave mining cloud server
After=network-online.target

[Service]
User=weave
WorkingDirectory=/home/weave/weave-tab-miner
ExecStart=/usr/bin/node apps/node/cloud.mjs --port 8787 --data /home/weave/cloud-log.jsonl --name "my cloud" --stun stun:stun.l.google.com:19302
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now weave-cloud
```

**2. Put https in front of it.** The page is served over https, and browsers won't let an
https page call a plain-http server. Caddy gets and renews the certificate by itself. Point a
DNS name at the machine first.

```
# /etc/caddy/Caddyfile
cloud.example.org {
    reverse_proxy 127.0.0.1:8787 {
        flush_interval -1    # members listen over server-sent events: don't buffer them
    }
}
```

**3. Check it.**

```sh
curl https://cloud.example.org/cloud/info
# {"name":"my cloud","iceServers":[...],"listening":0,"events":0}
```

**4. Tell members.** In the page, open Settings, and under Peers put
`https://cloud.example.org` in the cloud server field; then join from Peers.

**Firewalls.** A STUN server lets most members link directly. Members behind strict
NATs need either a TURN server (coturn, on the same machine) or the cloud server's relay.
The relay works with no setup and is slower.

## 3. Your own Nostr relay

Tabs use public Nostr relays to find each other: only to meet, not for the data they
exchange. Your own relay means a cloud doesn't depend on public ones. Any Nostr relay
works, for example [strfry](https://github.com/hoytech/strfry) or
[nostr-rs-relay](https://github.com/scsibug/nostr-rs-relay). Put it behind Caddy the same
way, as `wss://relay.example.org`, and give members that URL for Settings, under Peers, in the
relays field. Members on different relays won't find each other, so a cloud should share
its relay list.

## 4. A copy of the page

`npm run build` writes `dist/weave-tab-miner.html`, one self-contained file. Put it on
any static host: Netlify, Cloudflare Pages, a B2 bucket set to public, or your own Caddy
(`file_server`). It even works opened straight from disk. Tabs on different copies meet
in the same public cloud, because the cloud is named by the app and room, not by where the
page is hosted.

## Checks

- Unit tests: `node --test test/*.test.mjs`
- S3 signing against AWS's published example: `node test/s3-chunk-store.test.mjs`
- Two browsers joining a cloud, with and without a server:
  `node test/cloud-browser.test.mjs` (needs Playwright; see scripts/browser-harness.mjs)
