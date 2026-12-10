// apps/node/bucket-bench.mjs — the command that measures a bucket as mining and filling use it
// (BucketBench, in bucket-bench-parts.mjs, says how):
//
//   node apps/node/bucket-bench.mjs s3://bucket/prefix [--objects 256] [--writes 32,128] [--concurrency 8,32,128|none] [--run 64]
import { BucketBench } from './bucket-bench-parts.mjs';

await BucketBench.main(process.argv.slice(2));
