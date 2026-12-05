// apps/node/command-line.mjs — the Node tools' one way of reading their command lines.

export class CommandLine {
  /**
   * `--name value` pairs, bare `--flag`s and plain words (positionals), read against
   * `defaults`: an option's default says its kind — false for a flag, an array for one that
   * may be given more than once, anything else (null, a string) for one taking a value.
   * Names are written with dashes and kept in camel case (`--run-buffer` is `runBuffer`).
   * An unknown option is an error, so a typo never passes silently.
   */
  static parse(argv, defaults) {
    const options = { ...defaults, positionals: [] };
    for (let index = 0; index < argv.length; index++) {
      if (!argv[index].startsWith('--')) {
        options.positionals.push(argv[index]);
        continue;
      }
      const name = argv[index].slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      if (!(name in defaults)) throw new Error(`unknown option ${argv[index]}`);
      if (typeof defaults[name] === 'boolean') {
        options[name] = true;
        continue;
      }
      if (index + 1 >= argv.length) throw new Error(`${argv[index]} needs a value`);
      const value = argv[++index];
      options[name] = Array.isArray(defaults[name]) ? [...options[name], value] : value;
    }
    return options;
  }
}
