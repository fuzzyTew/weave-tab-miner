// test/system-certificates.test.mjs — SystemCertificates restarts a tool under --use-system-ca only
// when Node supports it and it is missing, never twice, and passes arguments and exit status
// through. Run: node test/system-certificates.test.mjs
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemCertificates } from '../apps/node/system-certificates.mjs';
import { TestCase } from './test-case.mjs';

class SystemCertificatesTest extends TestCase {
  async run() {
    this.report('restarts when supported and missing', SystemCertificates.needsRestart({ execArgv: [], env: {}, supported: true }));
    this.report('not when already given, already restarted, or unsupported',
      !SystemCertificates.needsRestart({ execArgv: ['--use-system-ca'], env: {}, supported: true })
      && !SystemCertificates.needsRestart({ execArgv: [], env: { [SystemCertificates.ALREADY]: '1' }, supported: true })
      && !SystemCertificates.needsRestart({ execArgv: [], env: {}, supported: false }));

    if (process.allowedNodeEnvironmentFlags.has(SystemCertificates.FLAG)) {
      const script = join(mkdtempSync(join(tmpdir(), 'system-ca-')), 'tool.mjs');
      writeFileSync(script, `import { SystemCertificates } from ${JSON.stringify(new URL('../apps/node/system-certificates.mjs', import.meta.url).href)};
if (!SystemCertificates.restartIfNeeded()) { console.log(process.execArgv.join(' ') + '|' + process.argv.slice(2).join(' ')); process.exitCode = 7; }\n`);
      const run = spawnSync(process.execPath, [script, 'one', 'two'], { encoding: 'utf8', env: { ...process.env, [SystemCertificates.ALREADY]: '' } });
      this.report('the restarted tool has the flag and the arguments, and its exit status comes back', run.stdout.trim() === '--use-system-ca|one two' && run.status === 7, `${run.stdout.trim()} exit ${run.status}`);
    }
    this.finish();
  }
}

await new SystemCertificatesTest().run();
