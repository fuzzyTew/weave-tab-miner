// apps/node/timestamped-console.mjs — a Node tool's console lines stamped with the time, and the
// latest kept, so a machine nobody watches can say when things happened and pass on its tail.

export class TimestampedConsole {
  /**
   * Replaces `console`'s log, warn and error so each line starts with the UTC time
   * (HH:MM:SS), and keeps the newest `keepLines` lines (recent(): what a launcher shows
   * of a machine's log). `now` is the clock. install() does it; restore() undoes it.
   */
  constructor({ target = console, keepLines = 40, now = () => new Date() } = {}) {
    Object.assign(this, { target, keepLines, now });
    this.lines = [];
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
        if (this.lines.length > this.keepLines) this.lines.splice(0, this.lines.length - this.keepLines);
        original.call(this.target, stamped);
      };
    }
    return this;
  }

  restore() {
    if (this.originals) Object.assign(this.target, this.originals);
  }

  /** The newest lines printed, oldest first. */
  recent() {
    return [...this.lines];
  }
}
