// scripts/check-arweave-citations.mjs — this code follows the Arweave node's, and cites the
// Erlang function each part follows (module:function, as ar_nonce_limiter:maybe_add_entropy).
// This checks every citation against a checkout of the node's source, so a protocol change
// upstream shows up as a citation that no longer resolves, with where the function went.
// Run: node scripts/check-arweave-citations.mjs <path to an arweave checkout>
// The weekly workflow (.github/workflows/arweave-citations.yml) runs it against the newest source.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

class ArweaveCitations {
  /**
   * A citation is `module:function` where the module starts ar_ or arweave_ (an optional
   * /arity is allowed). A cited module that no longer exists, or a function no longer
   * defined in it, is reported, with the modules that now define that function. Citations
   * ending in `_` (ar_block:compute_*) name a family, and are checked as a prefix.
   */
  static PATTERN = /\b((?:ar|arweave)_[a-z0-9_]+):([a-z0-9_]+)\*?(?:\/\d+)?/g;
  static SOURCES = ['src', 'apps', 'scripts'];

  constructor({ ownRoot, arweaveRoot }) {
    Object.assign(this, { ownRoot, arweaveRoot });
    this.definitions = this.readDefinitions();
  }

  static files(directory, extensions) {
    const found = [];
    for (const entry of readdirSync(directory)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) found.push(...ArweaveCitations.files(path, extensions));
      else if (extensions.some((extension) => entry.endsWith(extension))) found.push(path);
    }
    return found;
  }

  /** module name → the set of functions defined in it, from every .erl file of the checkout. */
  readDefinitions() {
    const definitions = new Map();
    for (const path of ArweaveCitations.files(this.arweaveRoot, ['.erl'])) {
      const module = path.split('/').pop().replace(/\.erl$/, '');
      const functions = new Set([...readFileSync(path, 'utf8').matchAll(/^([a-z][a-zA-Z0-9_]*)\(/gm)].map((match) => match[1]));
      definitions.set(module, functions);
    }
    return definitions;
  }

  /** Every citation in this repository's code: [{ file, line, module, name }]. */
  citations() {
    const found = [];
    for (const source of ArweaveCitations.SOURCES) {
      for (const path of ArweaveCitations.files(join(this.ownRoot, source), ['.js', '.mjs'])) {
        readFileSync(path, 'utf8').split('\n').forEach((text, index) => {
          for (const match of text.matchAll(ArweaveCitations.PATTERN)) found.push({ file: relative(this.ownRoot, path), line: index + 1, module: match[1], name: match[2] });
        });
      }
    }
    return found;
  }

  /** Whether `name` (or, ending in _, a function starting with it) is defined in `functions`. */
  static defines(functions, name) {
    return name.endsWith('_') ? [...functions].some((defined) => defined.startsWith(name)) : functions.has(name);
  }

  /** The citations that no longer resolve, each with the modules now defining its function. */
  broken() {
    return this.citations().filter(({ module, name }) => !(this.definitions.has(module) && ArweaveCitations.defines(this.definitions.get(module), name)))
      .map((citation) => ({ ...citation, nowIn: [...this.definitions].filter(([, functions]) => ArweaveCitations.defines(functions, citation.name)).map(([module]) => module) }));
  }

  static main([arweaveRoot]) {
    if (!arweaveRoot) {
      console.error('usage: node scripts/check-arweave-citations.mjs <path to an arweave checkout>');
      process.exitCode = 2;
      return;
    }
    const checker = new ArweaveCitations({ ownRoot: fileURLToPath(new URL('..', import.meta.url)), arweaveRoot });
    const all = checker.citations();
    const broken = checker.broken();
    for (const { file, line, module, name, nowIn } of broken) {
      console.log(`FAIL  ${file}:${line} cites ${module}:${name}, ${checker.definitions.has(module) ? 'which that module no longer defines' : 'a module that no longer exists'}${nowIn.length ? `; now in ${nowIn.join(', ')}` : ''}`);
    }
    console.log(`${broken.length ? 'FAIL' : 'PASS'}  ${all.length - broken.length} of ${all.length} citations of the Arweave node's source resolve`);
    process.exitCode = broken.length ? 1 : 0;
  }
}

ArweaveCitations.main(process.argv.slice(2));
