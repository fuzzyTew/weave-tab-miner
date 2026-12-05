// apps/node/progress-line.mjs — one line at the bottom of a terminal, redrawn in place, showing how
// far a long job is; other lines print above it.

export class ProgressLine {
  /**
   * Draws `[#######.....] 1,280 of 4,000 chunks, 3.2 MiB/s, about 14m left` on `stream`'s
   * last line, redrawn in place (a carriage return and an erase-line code, which Windows
   * terminals understand too). Between readings it moves the count on at the last rate, so
   * the bar creeps rather than jumps; a new reading corrects it. Where `stream` is not a
   * terminal (a pipe, a file) it draws nothing and print() is a plain line. `width` is the
   * bar's length in characters; `now` the clock. The line is cut to one character less than
   * the terminal is wide: a longer one wraps, and the carriage return then goes back only to
   * its last row, so each redraw would leave a copy. The time left comes before the label, so
   * a narrow terminal cuts the details first. The count shown never goes back: when a
   * reading comes in below where the creeping had got to, the bar holds until it catches up.
   * When the terminal is resized (Node's 'resize' event, on Windows too) the line starts
   * afresh below, since the terminal may have rewrapped the old one.
   */
  constructor({ stream = process.stdout, width = 30, now = () => Date.now() } = {}) {
    Object.assign(this, { stream, width, now });
    this.reading = null; // { done, total, perSecond, at, label, unit }
    this.shownDone = 0;
    this.drawn = false;
    stream.on?.('resize', () => {
      if (!this.interactive || !this.drawn) return;
      this.stream.write('\n');
      this.draw();
    });
  }

  get interactive() {
    return Boolean(this.stream.isTTY);
  }

  /** A new reading: `done` of `total` (in `unit`s), moving at `perSecond`; `label` follows the numbers. */
  update({ done, total, perSecond = 0, label = '', unit = '' }) {
    if (total !== this.reading?.total) this.shownDone = 0;
    this.reading = { done, total, perSecond, label, unit, at: this.now() };
    this.draw();
  }

  /** The count now, moved on from the last reading at its rate (never past the total, never below what was shown). */
  estimatedDone() {
    const { done, total, perSecond, at } = this.reading;
    this.shownDone = Math.max(this.shownDone, Math.min(total, done + (perSecond * (this.now() - at)) / 1000));
    return this.shownDone;
  }

  /** The line as it would be drawn now. */
  text() {
    if (!this.reading) return '';
    const { total, perSecond, label, unit } = this.reading;
    const done = this.estimatedDone();
    const filled = total ? Math.round((done / total) * this.width) : 0;
    const left = perSecond > 0 ? (total - done) / perSecond : Infinity;
    const eta = Number.isFinite(left) ? `, about ${ProgressLine.duration(left)} left` : '';
    return `[${'#'.repeat(filled)}${'.'.repeat(this.width - filled)}] ${Math.floor(done).toLocaleString()} of ${total.toLocaleString()}${unit ? ` ${unit}` : ''}${eta}${label ? `, ${label}` : ''}`;
  }

  static duration(seconds) {
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
    return `${Math.max(1, Math.round(seconds))}s`;
  }

  draw() {
    if (!this.interactive || !this.reading) return;
    // A stream that does not say its width (some Windows consoles) is taken as 80 columns.
    this.stream.write(`\r\x1b[2K${this.text().slice(0, (this.stream.columns || 80) - 1)}`);
    this.drawn = true;
  }

  /** Prints `line` above the progress line, then draws the line again. */
  print(line) {
    if (this.interactive && this.drawn) this.stream.write('\r\x1b[2K');
    this.stream.write(`${line}\n`);
    this.draw();
  }

  /** Leaves the last drawing as an ordinary line. */
  finish() {
    if (this.interactive && this.drawn) this.stream.write('\n');
    this.drawn = false;
  }
}
