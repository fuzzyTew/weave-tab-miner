// apps/node/system-certificates.mjs — trusting the certificates the computer trusts, so a Node tool
// works on a network that inspects secure connections with its own certificate (a library's).
import { spawnSync } from 'node:child_process';

export class SystemCertificates {
  /**
   * Node trusts only its own list of certificate authorities, unless started with
   * --use-system-ca (Node 22.15 and later; 23.8 and later): then it also trusts the
   * system's. A network that inspects secure connections signs them with a certificate the
   * system trusts and Node does not, and every https request fails with
   * DEPTH_ZERO_SELF_SIGNED_CERT or SELF_SIGNED_CERT_IN_CHAIN, as public computers showed.
   *
   * restartIfNeeded() runs this same script again under --use-system-ca, with the same
   * arguments and terminal, when this Node supports it and was not given it; resolves true
   * when it did (the caller then stops: the restarted copy did the work, and its exit status
   * becomes this process's), false when nothing was needed or possible.
   */
  static FLAG = '--use-system-ca';
  static ALREADY = 'WEAVE_SYSTEM_CA_RESTARTED';

  static needsRestart({ execArgv = process.execArgv, env = process.env, supported = process.allowedNodeEnvironmentFlags.has(SystemCertificates.FLAG) } = {}) {
    return supported && !execArgv.includes(SystemCertificates.FLAG) && !env[SystemCertificates.ALREADY];
  }

  static restartIfNeeded() {
    if (!SystemCertificates.needsRestart()) return false;
    // Ctrl-C reaches both processes: this one waits, so the restarted one can clean up (a launcher destroys its machines).
    process.on('SIGINT', () => {});
    const child = spawnSync(process.execPath, [SystemCertificates.FLAG, ...process.execArgv, ...process.argv.slice(1)], {
      stdio: 'inherit', env: { ...process.env, [SystemCertificates.ALREADY]: '1' },
    });
    if (child.error) throw new Error(`could not restart with ${SystemCertificates.FLAG}: ${child.error.message}`);
    process.exitCode = child.status ?? 1;
    return true;
  }
}
