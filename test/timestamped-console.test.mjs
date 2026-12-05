// test/timestamped-console.test.mjs — TimestampedConsole stamps each line with the UTC time, keeps
// the newest lines, and restores the console. Run: node test/timestamped-console.test.mjs
import { TimestampedConsole } from '../apps/node/timestamped-console.mjs';
import { TestCase } from './test-case.mjs';

class TimestampedConsoleTest extends TestCase {
  async run() {
    const printed = [];
    const target = { log: (line) => printed.push(line), warn: (line) => printed.push(line), error: (line) => printed.push(line) };
    const stamped = new TimestampedConsole({ target, keepLines: 3, now: () => new Date('2026-12-05T17:31:48Z') }).install();
    target.log('claimed slice 0 of 1');
    target.error('chunk failed:\nGET a: 404');
    target.warn('third');
    this.report('each line, a message\'s too, starts with the UTC time', printed[0] === '17:31:48 claimed slice 0 of 1' && printed[1] === '17:31:48 chunk failed:\n17:31:48 GET a: 404');
    this.report('the newest lines are kept', stamped.recent().join('|') === '17:31:48 chunk failed:|17:31:48 GET a: 404|17:31:48 third');
    stamped.restore();
    target.log('plain');
    this.report('restore() puts the console back', printed.at(-1) === 'plain');
    this.finish();
  }
}

await new TimestampedConsoleTest().run();
