// apps/node/terminal-prompt.mjs — asking the person at the terminal for what a command lacks,
// with secrets typed unseen, so keys never sit in a command line or a shell's history file.
import { createInterface } from 'node:readline';

export class TerminalPrompt {
  /** Questions on `input` and `output` (the terminal by default). */
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    Object.assign(this, { input, output });
  }

  /** Whether a person can answer: the input is a terminal, not a pipe or a file. */
  get interactive() {
    return Boolean(this.input.isTTY);
  }

  /**
   * Resolves the answer to `question`, `fallback` when it is left empty. `secret` hides what
   * is typed (nothing is echoed; the line ends when Enter is pressed).
   */
  ask(question, { fallback = '', secret = false } = {}) {
    const lines = createInterface({ input: this.input, output: this.output, terminal: this.interactive });
    const shown = fallback && !secret ? `${question} [${fallback}]: ` : `${question}: `;
    if (secret) {
      // readline echoes typed characters through _writeToOutput; writing only the question hides them.
      lines._writeToOutput = (text) => {
        if (text.startsWith(shown)) this.output.write(shown);
      };
    }
    return new Promise((resolve) => {
      lines.question(shown, (answer) => {
        lines.close();
        if (secret) this.output.write('\n');
        resolve(answer.trim() || fallback);
      });
    });
  }

  /** Resolves whether the person answered yes to `question`. */
  async confirm(question) {
    return /^y(es)?$/i.test(await this.ask(`${question} (y/N)`));
  }
}
