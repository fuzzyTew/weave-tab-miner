// test/progress-line.test.mjs — ProgressLine draws a bar in place on a terminal, creeps on at the
// last rate between readings, stays narrower than the terminal, prints other lines above it, and draws nothing elsewhere.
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
    this.report('a reading draws the bar in place', terminal.written.at(-1) === '\r\x1b[2K[###.......] 1,000 of 4,000 chunks, about 5m left, 2.5 MiB/s', JSON.stringify(terminal.written.at(-1)));
    clock += 100_000;
    meter.draw();
    this.report('between readings it creeps on at the last rate', /\[#####\.\.\.\.\.\] 2,000 of 4,000/.test(terminal.written.at(-1)), terminal.written.at(-1));
    meter.print('12:40:00 instance running');
    this.report('a line prints above it, and the bar is drawn again', terminal.written.slice(-3).join('') === `\r\x1b[2K12:40:00 instance running\n${terminal.written.at(-1)}` && terminal.written.at(-1).includes('2,000 of 4,000'));
    clock += 10_000_000;
    meter.draw();
    this.report('it never creeps past the total', /4,000 of 4,000/.test(terminal.written.at(-1)));

    meter.update({ done: 3000, total: 4000, perSecond: 10, unit: 'chunks' });
    this.report('a reading below where it had crept to does not move it back', /4,000 of 4,000/.test(terminal.written.at(-1)), terminal.written.at(-1));
    const listeners = {};
    const resizable = { ...ProgressLineTest.stream(true), on: (event, handler) => { listeners[event] = handler; } };
    resizable.write = (text) => resizable.written.push(text);
    new ProgressLine({ stream: resizable, now: () => clock }).update({ done: 1, total: 2 });
    listeners.resize();
    this.report('on a resize the line starts afresh below', resizable.written.at(-2) === '\n' && resizable.written.at(-1).includes('1 of 2'));

    const narrow = { ...ProgressLineTest.stream(true), columns: 40 };
    narrow.write = (text) => narrow.written.push(text);
    new ProgressLine({ stream: narrow, width: 10, now: () => clock }).update({ done: 1, total: 4000, perSecond: 1, unit: 'chunks', label: 'a long label that would wrap' });
    const drawnText = narrow.written.at(-1).replace('\r\x1b[2K', '');
    this.report('the line is cut short of the terminal\'s width, so it never wraps', drawnText.length === 39, JSON.stringify(drawnText));

    const pipe = ProgressLineTest.stream(false);
    const quiet = new ProgressLine({ stream: pipe, now: () => clock });
    quiet.update({ done: 1, total: 2 });
    quiet.print('a line');
    this.report('where output is not a terminal, only the lines', pipe.written.join('') === 'a line\n');
    this.finish();
  }
}

await new ProgressLineTest().run();
