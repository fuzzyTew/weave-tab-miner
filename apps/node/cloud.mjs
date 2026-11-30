// apps/node/cloud.mjs — runs a mining cloud's server (CloudServer, in cloud-server.mjs; see
// there for the options).
import { CloudServer } from './cloud-server.mjs';

await CloudServer.main(process.argv.slice(2));
