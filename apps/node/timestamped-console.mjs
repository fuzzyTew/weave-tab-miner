// apps/node/timestamped-console.mjs — a Node tool's console lines stamped with the time, and the
// latest kept, so a machine nobody watches can say when things happened and pass on its tail.

export class TimestampedConsole {
  /**
   * Replaces `console`'s log, warn and error so each line starts with the UTC time
   * (HH:MM:SS), and keeps the newest `keepLines` lines (recent(): what a launcher shows
   * of a machine's log) and the first `keepFirstLines` (first(): how it started, which a
   * busy log would otherwise push out before a launcher next looks), and all of it up to
   * `keepAllBytes` (all(): the whole log, for a machine to save before it is destroyed).
   * `now` is the clock. install() does it; restore() undoes it.
   */
  constructor({ target = console, keepLines = 40, keepFirstLines = 20, keepAllBytes = 32 * 2 ** 20, now = () => new Date() } = {}) {
    Object.assign(this, { target, keepLines, keepFirstLines, keepAllBytes, now });
    this.lines = [];
    this.firstLines = [];
    this.allLines = [];
    this.allBytes = 0;
    this.cutAt = null; // the time the whole log grew past keepAllBytes and stopped being kept
    this.originals = null;
  }

  stamp(text) {
    return `${this.now().toISOString().slice(11, 19)} ${text}`;
  }

  install() {
    this.originals = { log: this.target.log, warn: this.target.warn, error: this.target.error };
    for (const name of ['log', 'warn', 'error']) {
      const original = this.originals[name];
      this.target[name] = (...parts) => {
        const text = parts.map((part) => (typeof part === 'string' ? part : String(part?.stack ?? part))).join(' ').replace(/^\n+/, '');
        const stamped = text.split('\n').map((line) => this.stamp(line)).join('\n');
        this.lines.push(...stamped.split('\n'));
        if (this.allBytes + stamped.length < this.keepAllBytes) {
          this.allLines.push(stamped);
          this.allBytes += stamped.length + 1;
        } else this.cutAt ??= this.now().toISOString();
        if (this.firstLines.length < this.keepFirstLines) this.firstLines.push(...stamped.split('\n').slice(0, this.keepFirstLines - this.firstLines.length));
        if (this.lines.length > this.keepLines) this.lines.splice(0, this.lines.length - this.keepLines);
        original.call(this.target, stamped);
      };
    }
    return this;
  }

  restore() {
    if (this.originals) Object.assign(this.target, this.originals);
  }

  /** Everything printed, as text (said where it was cut, past keepAllBytes). */
  all() {
    return `${this.allLines.join('\n')}\n${this.cutAt ? `(the log was cut here at ${this.cutAt}: over ${this.keepAllBytes} bytes)\n` : ''}`;
  }

  /** The first lines printed. */
  first() {
    return [...this.firstLines];
  }

  /** The newest lines printed, oldest first. */
  recent() {
    return [...this.lines];
  }
}
