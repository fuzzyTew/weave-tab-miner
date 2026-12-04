// apps/node/fill-launcher.mjs — fills a bucket from many rented machines at once: plans a slice
// of the partition for each, rents them, watches their reports in the bucket, and destroys every
// one when it is done, stalls, or the time or money cap is reached.
//
//   VAST_API_KEY=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… WEAVE_S3_ENDPOINT=https://s3.<region>.backblazeb2.com \
//   node apps/node/fill-launcher.mjs --store s3://bucket/weave --address <43 chars> [--partition N] \
//        [--machines 1] [--chunks 4000] [--max-dollars 2] [--max-hours 2] [--max-dollars-per-hour 0.3]
//        [--min-cores 8] [--min-mbps 500] [--ref <commit>] [--dry-run]
//
// Without --partition it continues the partition this bucket's earlier fills used, else picks
// a random whole one. Anything else not given is asked for at the terminal, keys typed unseen. It then shows the plan,
// the offers it would rent and their worst-case cost, and rents only after a yes (--yes skips
// the question; --dry-run stops there). Once renting, a Ctrl-C destroys every machine.
// Each machine also ends itself: the fill runs under `timeout`, and when it ends the machine
// asks Vast.ai to destroy it with its own instance key, so a lost launcher leaves nothing
// billing for longer than --max-hours.
//
// The bucket key goes to each machine in its start script, which the machine's host can read:
// give it an application key limited to this one bucket.
import { FillLauncherCommand } from './fill-launch.mjs';

await FillLauncherCommand.main(process.argv.slice(2));
