// apps/node/bucket-compact.mjs — turns single chunks in a bucket into runs of consecutive chunks
// (S3ChunkStore.compact), so mining reads a recall range in one request instead of one per chunk.
//
//   node apps/node/bucket-compact.mjs "s3://bucket/prefix[?endpoint=…&region=…&writer=…]" [address…]
//
// Without addresses, every address in the bucket. The key comes from the environment, as the
// Node miner's (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, WEAVE_S3_ENDPOINT, WEAVE_S3_REGION).
import { NodeStoragePlaces } from './storage-places.mjs';

class BucketCompact {
  /** The command: compacts the addresses named (or all) in the bucket a --store value names, saying how many runs each got. */
  static async main(argv) {
    try {
      if (!argv[0]?.startsWith('s3://')) throw new Error('usage: bucket-compact.mjs "s3://bucket/prefix" [address…]');
      const place = NodeStoragePlaces.placeFor(argv[0], { log: (message) => console.error(`warn: ${message}`) });
      const addresses = argv.length > 1 ? argv.slice(1) : (await place.store.addresses()).map(({ address }) => address);
      for (const address of addresses) {
        const runs = await place.store.compact(address, { onProgress: (done, total) => process.stdout.write(`\r${address.slice(0, 8)}…: ${done} of ${total} runs`) });
        console.log(`\r${address}: ${runs} run(s) written`);
      }
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

await BucketCompact.main(process.argv.slice(2));
