// scripts/vendor-trystero.mjs — bundles Trystero (pinned in package.json, checked against
// package-lock.json's integrity by npm) into one self-contained script for the page:
// vendor/trystero/trystero.iife.js, defining the global `Trystero` (see that folder's README).
// Run: node scripts/vendor-trystero.mjs [--check]   (--check: fail unless the copy matches a fresh bundle)
import { readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

class TrysteroVendoring {
  static OUTPUT = new URL('../vendor/trystero/trystero.iife.js', import.meta.url);
  static PACKAGE = new URL('../node_modules/trystero/package.json', import.meta.url);

  /** The bundle, made the same way each time (pinned esbuild, no timestamps), minified: the --check is what ties it to the source. */
  static async bundle() {
    const { version } = JSON.parse(readFileSync(TrysteroVendoring.PACKAGE, 'utf8'));
    const result = await build({
      entryPoints: ['trystero'], bundle: true, format: 'iife', globalName: 'Trystero',
      platform: 'browser', target: 'es2022', write: false, minify: true, legalComments: 'inline', logLevel: 'warning',
      banner: { js: `// Trystero ${version} (MIT, https://github.com/dmotz/trystero), bundled by scripts/vendor-trystero.mjs.` },
    });
    return result.outputFiles[0].text;
  }

  static async run(argv) {
    const fresh = await TrysteroVendoring.bundle();
    if (argv.includes('--check')) {
      const kept = readFileSync(TrysteroVendoring.OUTPUT, 'utf8');
      if (kept !== fresh) throw new Error('vendor/trystero/trystero.iife.js differs from a fresh bundle of the pinned package');
      console.log('vendor/trystero/trystero.iife.js matches a fresh bundle');
      return;
    }
    writeFileSync(TrysteroVendoring.OUTPUT, fresh);
    console.log(`wrote vendor/trystero/trystero.iife.js (${(fresh.length / 1024).toFixed(0)} KiB)`);
  }
}

await TrysteroVendoring.run(process.argv.slice(2));
