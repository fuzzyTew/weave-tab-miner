// test/cloud-log-sync.test.mjs — CloudLogSync keeps its copy in an async object store: a
// publish resolves only once the copy is stored, and a new sync over the same store (a
// member coming back) has the record before anyone is online.
import { CloudLog } from '../src/group/cloud-log.js';
import { CloudLogSync } from '../src/group/cloud-log-sync.js';
import { Secp256k1Key } from '../src/wallet/secp256k1-key.js';
import { TestCase } from './test-case.mjs';

/** An object store whose puts take a while to commit, as IndexedDB's do. */
class SlowObjectStore {
  values = new Map();

  async get(key) {
    return structuredClone(this.values.get(key));
  }

  async put(key, value) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.values.set(key, structuredClone(value));
    return true;
  }
}

/** A session with nobody else on it. */
class AloneSession {
  send() {
    return Promise.resolve();
  }

  onMessage() {}

  onLinksChanged() {}

  linkedMembers() {
    return [];
  }
}

class CloudLogSyncTest extends TestCase {
  async run() {
    const key = Secp256k1Key.generate();
    const objects = new SlowObjectStore();
    const sync = new CloudLogSync({ log: new CloudLog(), session: new AloneSession(), objects, storageKey: 'cloud.public' });
    await sync.start();
    await sync.publish(await CloudLog.sign(key, { seq: 1, kind: 'joined', data: { name: 'first' } }));
    this.report('a publish resolves once the copy is stored', objects.values.get('cloud.public')?.length === 1);
    await sync.publish(await CloudLog.sign(key, { seq: 2, kind: 'status', data: { chunksHeld: 4 } }));
    const returning = new CloudLogSync({ log: new CloudLog(), session: new AloneSession(), objects, storageKey: 'cloud.public' });
    await returning.start();
    this.report('a member coming back has the record with nobody online', returning.log.events.length === 2, `${returning.log.events.length} events`);
    const unsaved = new CloudLogSync({ log: new CloudLog(), session: new AloneSession(), storageKey: 'cloud.public' });
    await unsaved.start();
    await unsaved.publish(await CloudLog.sign(key, { seq: 1, kind: 'joined', data: {} }));
    this.report('without a store it works from memory', unsaved.log.events.length === 1);
    this.finish();
  }
}

await new CloudLogSyncTest().run();
