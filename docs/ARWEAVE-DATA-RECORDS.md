# How Arweave nodes say which data they hold

A fill asks sources for chunks. Asking a node for a chunk it does not hold costs a request,
and here often a timeout. Nodes publish which parts of the weave they hold, and the way they
do it has changed several times. This page follows those changes through the node's own
history (github.com/ArweaveTeam/arweave, read on 2026-12-05 at 933a8a99). Each entry gives
the commit it comes from.

## Timeline

| When | Commit | Change |
|---|---|---|
| 2020-06-15 | fbc381e0 | `GET /data_sync_record` added. Nodes index chunks by global end offset and share the *intervals* they hold. A node fetches a chunk from a peer only if the peer's record covers it. Records over 10,000 intervals (about 800 KiB in Erlang Term Format) are shared as a **random subset**. |
| 2020-12-14 | 45b2bfd4 | `GET /data_sync_record/{start}/{limit}` added: the intervals from `start` on, at most `limit`, so a whole record can be read in small requests. The commit gives observability as the reason; nodes kept syncing from the bare form. |
| 2021-11-05 | 15ede982 | New data discovery: `GET /sync_buckets` gives the *share* of each 10 GB bucket that a node holds. Nodes now find peers for a range by buckets first, then read intervals. |
| 2025-02-24 | 09b2af3e | **Replica 2.9 storage left out of `/data_sync_record`** (`AR_GLOBAL_SYNC_RECORD_SKIP_REPLICA_2_9`). A node that packs replica 2.9 no longer lists that data here at all. |
| 2025-03-28 | cc00e0d2 | `GET /data_sync_record/{start}/{end}/{limit}` added (a right bound). Peers are asked once per weave range, at most 100 intervals per GB. |
| 2025-08-12 | d7f23709 | Nodes use the right-bound form only with peers at release 83 or later, which older peers do not serve. |
| 2026-01-15 | 4302eaf7, 1261f60b | **Footprints.** `GET /footprint_buckets` and `GET /footprints/{partition}/{footprint}` (release 89). Replica 2.9 data is recorded and synced by footprint, not left to right. |
| 2026-10-15 | 38d9ca32, aee633f0 | Syncing moved into its own application (`arweave_sync`, discovery and planning), with the same endpoints. |

## What each form answers, as of 933a8a99

- **`GET /data_sync_record`**: a random subset of the node's intervals, at most
  `MAX_SHARED_SYNCED_INTERVALS_COUNT` (10,000).
- **`GET /data_sync_record/{start}/{limit}`** and **`/{start}/{end}/{limit}`**: the
  intervals overlapping (start, end], at most `limit` (≤ 10,000, else 400). Intervals that
  run past `end` are cut at it.
- **Format.** By default the answer is Erlang Term Format: a list of `{<<End:256>>,
  <<Start:256>>}`. With the request header `Content-Type: application/json` (sent on a GET;
  the node reads that header, not `Accept`) it is JSON instead: a list of one-key objects
  `{"<end>": "<start>"}`, each the byte interval (start, end], highest first.
- **`GET /sync_buckets`** and **`GET /footprint_buckets`**: shares per bucket, in Erlang
  Term Format only. Byte buckets are 10 GB; footprint buckets hold 37,888 footprint offsets.
- **`GET /footprints/{partition}/{footprint}`**: JSON `{"intervals": [["start", "end"], …]}`
  of *footprint record offsets* (start excluded, end included) present on the node, for
  any packing. Answers 404 when the node has no storage module for that partition.

### Footprint offsets

A footprint is the set of chunks that share one replica 2.9 entropy: chunks spread across a
partition, one per footprint step (`arweave_lib_footprint.erl`). The record numbers them
so that each footprint is a run of consecutive offsets:

```
partitionOffset = (paddedEnd - partition * PARTITION_SIZE) / DATA_CHUNK_SIZE - 1
footprint       = partitionOffset mod FOOTPRINTS_PER_PARTITION
positionInIt    = partitionOffset div FOOTPRINTS_PER_PARTITION
recordOffset    = partition * CHUNKS_PER_PARTITION + footprint * FOOTPRINT_SIZE + positionInIt + 1
```

where `FOOTPRINT_SIZE` is the number of sub-chunks per entropy (8 MiB / 8 KiB = 1024),
`FOOTPRINTS_PER_PARTITION` is the entropy count divided by the sub-chunk count
(429,184 / 32 = 13,412 on mainnet), and
`CHUNKS_PER_PARTITION` is the partition size padded up to a whole number of footprints, in
chunks.

## What this means for a fill

- Since 2025-02 most miners pack replica 2.9, so **`/data_sync_record` shows only the data
  they hold in other packings**. A node can hold a partition and not list it there. For
  replica 2.9 data, `/footprints` is the record to ask.
- Our fill order (Replica29Layout's entropy-sharing positions) walks footprint by
  footprint, the same grouping `/footprints` answers in. One request per node per footprint
  tells which of a footprint's chunks it holds.
- Nodes older than release 89 answer neither footprint endpoint, and those older than 83
  lack the right-bound record form. A client tries the newer form and falls back to the older one when it fails.
- Gateways (ar.io) publish none of these records. They fetch from nodes themselves, so
  they stay worth asking for anything no known node lists.

## How this project uses it

`SourceHoldings` (src/network/source-holdings.js) asks each known node `GET
/footprints/{partition}/{footprint}` once per footprint a fill reaches, and `ArweaveGateway`
then skips nodes that said they lack a chunk and asks those that hold it first. A node's 404
never makes a chunk a hole: a node stores only part of the weave, so its 404 says nothing
about the weave (and a node that lists a chunk serves it). Holes are called from gateways'
answers: a gateway's 404 counts once it has served, or when several nodes answered and none
lists the chunk. test/fill-simulation.test.mjs
compares this with asking blind over sparse simulated nodes. Asking blind wasted about 500
asks on nodes that lacked the chunk and marked real chunks as holes before these rules;
knowing holdings wastes none and is about 1.5 times faster there.

## Why a node lists a chunk and still answers 404 (2026-12-05)

A fill asked node 165.254.143.16:1984 for 4001 chunks and got none, though its footprint
record put it first. The node's `handle_get_chunk` (ar_http_iface_middleware.erl at
933a8a99) explains it:

- `GET /chunk/{offset}` reads the header `x-packing`, **defaulting to `unpacked`**.
- If the node stores the chunk in another packing (replica 2.9, for its own address), it
  answers **404** unless its operator turned on `features.pack_served_chunks`, which
  unpacks (and repacks) on request.
- `x-packing: any` makes it answer with the chunk as stored; the reply's `packing` field
  says which (`"replica_2_9_<address>"`, from `ar_serialize:encode_packing`).
- `/footprints` and `/data_sync_record` list data in **any** packing, so a node holding a
  partition in replica 2.9 lists chunks it will not serve unpacked.

So the node was not lying. Fills now ask nodes with `x-packing: any`, and
`ChunkPacker.unpacked` undoes a replica 2.9 packing with that address's entropies (XOR,
the same as packing) before packing the chunk for us. That costs entropies for the node's
address as well as ours: 32 per footprint per address, shared by its 1024 chunks. Other
packings (spora_2_6, spora_2_5) cannot be undone here, so those chunks are skipped.

## What the nodes said (mainnet capture, 2026-12-07)

The weekly capture (scripts/mainnet-capture.mjs, `node_holdings.json.gz`) asks up to 60 peers
for the footprint of each recall chunk in its blocks, and fetches one chunk with
`x-packing: any`. On Dec 7, 41 of 60 answered; each of the 21 chunks was held by 12 to 18
of them (about a third), so any recent chunk has many node sources. The chunk fetched came
in the node's own replica 2.9 packing, and unpacking it with that address's real RandomX
entropy gave exactly the bytes its block carries (test/node-packing.test.mjs).
