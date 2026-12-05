// test/command-line.test.mjs — CommandLine reads values, flags, repeated options and positionals
// against defaults, and refuses unknown options and a missing value. Run: node test/command-line.test.mjs
import { CommandLine } from '../apps/node/command-line.mjs';
import { TestCase } from './test-case.mjs';

class CommandLineTest extends TestCase {
  static refusal(argv) {
    try {
      CommandLine.parse(argv, { runBuffer: '0' });
      return null;
    } catch (error) {
      return error.message;
    }
  }

  async run() {
    const defaults = { runBuffer: '0', fillOnly: false, store: [], address: null };
    const options = CommandLine.parse(['s3://bucket/prefix', '--run-buffer', '2', '--fill-only', '--store', 'a', '--store', 'b'], defaults);
    this.report('values, flags, repeated options and positionals are read', options.runBuffer === '2' && options.fillOnly && options.store.join() === 'a,b' && options.positionals.join() === 's3://bucket/prefix' && options.address === null);
    this.report('defaults are not changed', defaults.store.length === 0 && defaults.fillOnly === false);
    this.report('an unknown option is refused', /unknown option --run-bufer/.test(CommandLineTest.refusal(['--run-bufer', '2']) ?? ''));
    this.report('an option missing its value is refused', /needs a value/.test(CommandLineTest.refusal(['--run-buffer']) ?? ''));
    this.finish();
  }
}

await new CommandLineTest().run();
