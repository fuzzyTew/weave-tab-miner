// scripts/dev-data.mjs — fetches the data the tests use when it is present, into this folder:
// the daily mainnet capture (mainnet-fixtures branch: a block's whole state, the next blocks with
// their transactions and proof chunks, pending transactions, VDF retargets) and the localnet
// capture (localnet-fixtures branch: blocks a real node made). Each branch is downloaded from
// GitHub as one .tar.gz and its files written out; nothing else is needed (no git).
// Run: node scripts/dev-data.mjs [repository, default fuzzyTew/weave-tab-miner]
import { gunzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

class DevData {
  static BRANCHES = ['mainnet-fixtures', 'localnet-fixtures'];

  constructor({ repository = 'fuzzyTew/weave-tab-miner', into = process.cwd() } = {}) {
    Object.assign(this, { repository, into });
  }

  /**
   * The files of a .tar archive (ustar: 512-byte headers, name at 0, size in octal at 124,
   * type at 156, prefix at 345), regular files only; the top folder GitHub adds is dropped.
   */
  static *tarFiles(tar) {
    const text = (start, length) => new TextDecoder().decode(tar.subarray(start, start + length)).replace(/\0.*$/s, '');
    for (let offset = 0; offset + 512 <= tar.length;) {
      const name = text(offset, 100);
      if (!name) break;
      const size = parseInt(text(offset + 124, 12).trim() || '0', 8);
      const type = text(offset + 156, 1);
      const path = [text(offset + 345, 155), name].filter(Boolean).join('/');
      if (type === '0' || type === '') yield { path: path.split('/').slice(1).join('/'), bytes: tar.subarray(offset + 512, offset + 512 + size) };
      offset += 512 + Math.ceil(size / 512) * 512;
    }
  }

  async fetchBranch(branch) {
    const url = `https://github.com/${this.repository}/archive/refs/heads/${branch}.tar.gz`;
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${response.statusText}`);
    const written = [];
    for (const { path, bytes } of DevData.tarFiles(gunzipSync(new Uint8Array(await response.arrayBuffer())))) {
      if (!path) continue;
      const target = join(this.into, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      written.push(`${path} (${(bytes.length / 2 ** 20).toFixed(1)} MiB)`);
    }
    return written;
  }

  async run() {
    for (const branch of DevData.BRANCHES) {
      try {
        const written = await this.fetchBranch(branch);
        console.log(`${branch}: ${written.length} files\n  ${written.join('\n  ')}`);
      } catch (error) {
        console.error(`${branch}: not fetched: ${error.message}${error.cause ? ` (${error.cause.code ?? error.cause.message})` : ''}`);
        process.exitCode = 1;
      }
    }
  }
}

await new DevData({ repository: process.argv[2] }).run();
