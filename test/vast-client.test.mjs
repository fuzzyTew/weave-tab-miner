// test/vast-client.test.mjs — VastClient over a stand-in fetch: a network that cannot reach
// console.vast.ai uses cloud.vast.ai and keeps asking it first; renting moves to the other name
// only when nothing was sent, so a lost reply never rents twice. Run: node test/vast-client.test.mjs
import { VastClient } from '../apps/node/vast-client.mjs';
import { TestCase } from './test-case.mjs';

class VastClientTest extends TestCase {
  /** A fetch where each host fails as `failures` says ('unreached' or 'lost') or answers `{ instances }`. */
  static fetchFor(failures, asked) {
    return async (url, { method }) => {
      const host = new URL(url).host;
      asked.push(`${method} ${host}`);
      if (failures[host] === 'unreached') throw new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }) });
      if (failures[host] === 'lost') throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
      return new Response(JSON.stringify({ instances: { actual_status: 'running' }, success: true, new_contract: 7 }));
    };
  }

  async run() {
    const asked = [];
    const client = new VastClient({ apiKey: 'k', fetchImpl: VastClientTest.fetchFor({ 'console.vast.ai': 'unreached' }, asked) });
    const first = await client.instance(1);
    this.report('a read that cannot reach console.vast.ai is answered by cloud.vast.ai', first.actual_status === 'running' && asked.join() === 'GET console.vast.ai,GET cloud.vast.ai', asked.join());
    asked.length = 0;
    await client.instance(1);
    this.report('the name that answered is asked first afterwards', asked.join() === 'GET cloud.vast.ai', asked.join());

    const renting = [];
    const unreached = new VastClient({ apiKey: 'k', fetchImpl: VastClientTest.fetchFor({ 'console.vast.ai': 'unreached' }, renting) });
    const rented = await unreached.createInstance(5, { image: 'node', diskGb: 10, onstart: 'x' });
    this.report('renting moves on when the first name was never reached', rented === 7 && renting.length === 2, renting.join());

    const lostReply = [];
    const lost = new VastClient({ apiKey: 'k', fetchImpl: VastClientTest.fetchFor({ 'console.vast.ai': 'lost' }, lostReply) });
    const refused = await lost.createInstance(5, { image: 'node', diskGb: 10, onstart: 'x' }).then(() => 'rented', (error) => error.message);
    this.report('renting whose reply was lost is not sent again (it may have rented)', lostReply.length === 1 && /other side closed/.test(refused), refused);
    this.finish();
  }
}

await new VastClientTest().run();
