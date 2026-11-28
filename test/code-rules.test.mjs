// test/code-rules.test.mjs — rules every file keeps, checked by parsing with acorn:
// no logic at global scope (it gets in the way of stepping through with a debugger, and of
// importing a module without side effects), every class describes itself in a doc comment
// inside it, and no import goes unused. Run: node test/code-rules.test.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { TestCase } from './test-case.mjs';

class CodeRulesTest extends TestCase {
  static REPOSITORY = new URL('..', import.meta.url).pathname;
  static ROOTS = ['src', 'apps', 'scripts', 'test'];
  /** Where classes must carry their own doc comment: the library and the apps. */
  static DOCUMENTED_ROOTS = ['src', 'apps'];
  /** Declarations that run nothing when the module loads. */
  static DECLARATIONS = ['ImportDeclaration', 'ClassDeclaration', 'FunctionDeclaration', 'ExportAllDeclaration'];

  static files(directory) {
    return readdirSync(directory).flatMap((name) => {
      const full = path.join(directory, name);
      if (statSync(full).isDirectory()) return CodeRulesTest.files(full);
      return /\.(mjs|cjs|js)$/.test(name) ? [full] : [];
    });
  }

  /** The parsed file: { program, comments }. */
  static parse(file) {
    const comments = [];
    const program = acorn.parse(readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, locations: true, onComment: comments });
    return { program, comments };
  }

  /** Every node below `node`, with its parent, depth first. */
  static *walk(node, parent = null) {
    if (!node || typeof node.type !== 'string') return;
    yield [node, parent];
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) yield* CodeRulesTest.walk(child, node);
      else if (value && typeof value.type === 'string') yield* CodeRulesTest.walk(value, node);
    }
  }

  /** Top-level statements that are logic, beyond one entry call: ["line: kind"]. */
  static globalLogic({ program }) {
    const logic = program.body.filter((node) => !CodeRulesTest.DECLARATIONS.includes(node.type)
      && !(node.type === 'ExportNamedDeclaration' && (!node.declaration || ['ClassDeclaration', 'FunctionDeclaration'].includes(node.declaration.type))));
    const rest = logic.length === 1 && logic[0].type === 'ExpressionStatement' ? [] : logic;
    return rest.map((node) => `${node.loc.start.line}: ${node.type}`);
  }

  /** Classes with no doc comment (/** … *\/) before their second member: ["line Name"]. */
  static undocumentedClasses({ program, comments }) {
    const missing = [];
    for (const [node] of CodeRulesTest.walk(program)) {
      if (node.type !== 'ClassDeclaration' && node.type !== 'ClassExpression') continue;
      const before = node.body.body[1]?.start ?? node.body.end;
      const documented = comments.some((comment) => comment.type === 'Block' && comment.value.startsWith('*') && comment.start > node.body.start && comment.start < before);
      if (!documented) missing.push(`${node.loc.start.line} ${node.id?.name ?? '(anonymous)'}`);
    }
    return missing;
  }

  /** Imported names never used. */
  static unusedImports({ program }) {
    const imported = program.body.filter((node) => node.type === 'ImportDeclaration').flatMap((node) => node.specifiers.map((specifier) => specifier.local.name));
    const used = new Set();
    for (const [node, parent] of CodeRulesTest.walk(program)) {
      if (node.type !== 'Identifier' || parent?.type === 'ImportSpecifier' || parent?.type === 'ImportDefaultSpecifier' || parent?.type === 'ImportNamespaceSpecifier') continue;
      const isPropertyName = (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed)
        || ((parent?.type === 'Property' || parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition') && parent.key === node && !parent.computed && !parent.shorthand);
      if (!isPropertyName) used.add(node.name);
    }
    return imported.filter((name) => !used.has(name));
  }

  run() {
    const found = { globalLogic: [], undocumented: [], unusedImports: [] };
    for (const root of CodeRulesTest.ROOTS) {
      for (const file of CodeRulesTest.files(path.join(CodeRulesTest.REPOSITORY, root))) {
        const relative = path.relative(CodeRulesTest.REPOSITORY, file);
        const parsed = CodeRulesTest.parse(file);
        const logic = CodeRulesTest.globalLogic(parsed);
        if (logic.length) found.globalLogic.push(`${relative} (${logic.join(', ')})`);
        if (CodeRulesTest.DOCUMENTED_ROOTS.includes(root)) {
          const undocumented = CodeRulesTest.undocumentedClasses(parsed);
          if (undocumented.length) found.undocumented.push(`${relative} (${undocumented.join(', ')})`);
        }
        const unused = file.endsWith('.cjs') ? [] : CodeRulesTest.unusedImports(parsed);
        if (unused.length) found.unusedImports.push(`${relative} (${unused.join(', ')})`);
      }
    }
    this.report('no logic at global scope, beyond one entry call', !found.globalLogic.length, found.globalLogic.join('; '));
    this.report('every class in the library and apps describes itself in a doc comment inside it', !found.undocumented.length, found.undocumented.join('; '));
    this.report('no unused imports', !found.unusedImports.length, found.unusedImports.join('; '));
    this.finish();
  }
}

new CodeRulesTest().run();
