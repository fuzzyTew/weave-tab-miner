// test/progress-line.test.mjs — ProgressLine draws a bar in place on a terminal, creeps on at the
// last rate between readings, prints other lines above it, and draws nothing elsewhere.
// Run: node test/progress-line.test.mjs
import { ProgressLine } from '../apps/node/progress-line.mjs';
import { TestCase } from './test-case.mjs';

class ProgressLineTest extends TestCase {
  static stream(isTTY) {
    const written = [];
    return { isTTY, written, write: (text) => written.push(text) };
  }

  async run() {
    let clock = 0;
    const terminal = ProgressLineTest.stream(true);
    const meter = new ProgressLine({ stream: terminal, width: 10, now: () => clock });
    meter.update({ done: 1000, total: 4000, perSecond: 10, unit: 'chunks', label: '2.5 MiB/s' });
    this.report('a reading draws the bar in place', terminal.written.at(-1) === '\r\x1b[2K[###.......] 1,000 of 4,000 chunks, 2.5 MiB/s, about 5m left', JSON.stringify(terminal.written.at(-1)));
    clock += 100_000;
    meter.draw();
    this.report('between readings it creeps on at the last rate', /\[#####\.\.\.\.\.\] 2,000 of 4,000/.test(terminal.written.at(-1)), terminal.written.at(-1));
    meter.print('12:40:00 instance running');
    this.report('a line prints above it, and the bar is drawn again', terminal.written.slice(-3).join('') === `\r\x1b[2K12:40:00 instance running\n${terminal.written.at(-1)}` && terminal.written.at(-1).includes('2,000 of 4,000'));
    clock += 10_000_000;
    meter.draw();
    this.report('it never creeps past the total', /4,000 of 4,000/.test(terminal.written.at(-1)));

    const pipe = ProgressLineTest.stream(false);
    const quiet = new ProgressLine({ stream: pipe, now: () => clock });
    quiet.update({ done: 1, total: 2 });
    quiet.print('a line');
    this.report('where output is not a terminal, only the lines', pipe.written.join('') === 'a line\n');
    this.finish();
  }
}

await new ProgressLineTest().run();
