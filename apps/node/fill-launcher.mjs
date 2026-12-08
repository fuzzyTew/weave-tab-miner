// apps/node/fill-launcher.mjs — fills a bucket from many rented machines at once, from Vast.ai
// (rented here through its API) or Akash Network (a deployment file to deploy in Akash Console):
// every machine runs one script and claims its own slice of the partition through the bucket;
// the launcher watches their reports there and stops every machine when all are in, or when
// the time cap is reached. Each line it prints carries the time, how long the machines have
// run, and about what they have cost so far.
//
//   VAST_API_KEY=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… WEAVE_S3_ENDPOINT=https://s3.<region>.backblazeb2.com \
//   node apps/node/fill-launcher.mjs --store s3://bucket/weave --address <43 chars> [--partition N] \
//        [--machines 1] [--chunks 4000] [--max-dollars 2] [--max-hours 2] [--max-dollars-per-hour 0.3]
//        [--min-cores 8] [--min-mbps 500] [--ref <commit>] [--dry-run] [--hosts vast|akash] [--akash-max-uakt-per-block 1000] [--show-passphrase] [--fetch-concurrency auto|32] [--download-cap MB/s] [--make-launcher-account] [--clear-bucket] [--folder <name>]
//
// --folder puts the fill in another folder of the store's bucket (the Test fill workflow uses
// test-fills, so a lifecycle rule there can clear tests without touching the main store).
// --clear-bucket deletes every version of everything in the store's bucket (all of it, not just
// the store's prefix; with --folder, only that folder), after a yes or --yes, so B2's storage
// cap has room again.
// --make-launcher-account opens your account, then makes and publishes a launcher-only one (the
// bucket in use, its keys, the Vast.ai key; no member key or key shares) under a new random
// passphrase, shown once: as the secret WEAVE_LAUNCHER_PASSPHRASE it lets the Test fill workflow
// run fills, the launcher opening it from the environment with no one typing.
//
// It first asks for the page's account passphrase (Enter skips): the account gives the bucket and
// its keys, and what was typed before, and can keep what is typed now, sealed, for next time.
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
