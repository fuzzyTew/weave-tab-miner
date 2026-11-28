// test/no-global-logic.test.mjs — no file runs logic at global scope (it gets in the way of
// stepping through with a debugger, and of importing a module without side effects): only
// imports, exports, class and function declarations, and at most one entry call (a class's
// main or run). Parsed with acorn. Run: node test/no-global-logic.test.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { TestCase } from './test-case.mjs';

class NoGlobalLogicTest extends TestCase {
  static REPOSITORY = new URL('..', import.meta.url).pathname;
  static ROOTS = ['src', 'apps', 'scripts', 'test'];
  /** Declarations that run nothing when the module loads. */
  static DECLARATIONS = ['ImportDeclaration', 'ClassDeclaration', 'FunctionDeclaration', 'ExportAllDeclaration'];

  static files(directory) {
    return readdirSync(directory).flatMap((name) => {
      const full = path.join(directory, name);
      if (statSync(full).isDirectory()) return NoGlobalLogicTest.files(full);
      return /\.(mjs|cjs|js)$/.test(name) ? [full] : [];
    });
  }

  /** The top-level statements of `file` that are logic, as "line: kind". */
  static globalLogic(file) {
    const program = acorn.parse(readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, locations: true });
    const logic = program.body.filter((node) => !NoGlobalLogicTest.DECLARATIONS.includes(node.type)
      && !(node.type === 'ExportNamedDeclaration' && (!node.declaration || node.declaration.type === 'ClassDeclaration' || node.declaration.type === 'FunctionDeclaration')));
    // One expression statement is the entry call.
    const rest = logic.length === 1 && logic[0].type === 'ExpressionStatement' ? [] : logic;
    return rest.map((node) => `${node.loc.start.line}: ${node.type}`);
  }

  run() {
    const offenders = [];
    for (const root of NoGlobalLogicTest.ROOTS) {
      for (const file of NoGlobalLogicTest.files(path.join(NoGlobalLogicTest.REPOSITORY, root))) {
        const relative = path.relative(NoGlobalLogicTest.REPOSITORY, file);
        const found = NoGlobalLogicTest.globalLogic(file);
        if (found.length) offenders.push(`${relative} (${found.join(', ')})`);
      }
    }
    this.report('no logic at global scope, beyond one entry call', offenders.length === 0, offenders.join('; '));
    this.finish();
  }
}

new NoGlobalLogicTest().run();
