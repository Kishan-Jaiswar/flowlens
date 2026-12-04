/**
 * What a name in a server file stands for, across files.
 *
 * An Express app spreads one request over three files: `routes/users.js` names
 * `userController.createUser`, the controller calls `userService.createUser`, and
 * the service runs the query. Matching those by name guesses wrong as soon as two
 * files share one, so this follows the actual bindings: `import`, `require()`,
 * `module.exports`, `exports.x =`, barrels (`exports.userController =
 * require('./user.controller')`), re-exports and `obj.member`.
 *
 * shortcut: relative specifiers only (no tsconfig paths, no packages); upgrade to
 * `moduleResolver` if Express apps with path aliases turn up.
 */

import { dirname, join } from 'node:path';
import { Node, SyntaxKind, type ObjectLiteralExpression, type SourceFile } from 'ts-morph';

/** A node in some file, or a whole module when `node` is absent. */
export interface Resolved {
  file: SourceFile;
  node?: Node;
}

const MAX_HOPS = 12;

/** A relative import's file among the scanned ones: `'../entities/patient.entity'`. */
export function importedFile(from: SourceFile, specifier: string): SourceFile | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = join(dirname(from.getFilePath()), specifier);
  for (const candidate of [
    base,
    ...['.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '/index.ts', '/index.js'].map(
      (ext) => base + ext,
    ),
  ]) {
    const found = from.getProject().getSourceFile(candidate);
    if (found) return found;
  }
  return undefined;
}

/** Follow `expression`, written in `file`, to the value it names. */
export function resolveValue(file: SourceFile, expression: Node, hops = 0): Resolved | undefined {
  if (hops > MAX_HOPS) return undefined;
  if (Node.isParenthesizedExpression(expression) || Node.isAsExpression(expression)) {
    return resolveValue(file, expression.getExpression(), hops + 1);
  }
  if (isRequire(expression)) {
    const target = requiredFile(file, expression);
    return target ? { file: target } : undefined;
  }
  if (Node.isIdentifier(expression)) return resolveName(file, expression.getText(), hops + 1);
  if (Node.isPropertyAccessExpression(expression)) {
    const base = resolveValue(file, expression.getExpression(), hops + 1);
    if (!base) return undefined;
    const name = expression.getName();
    if (!base.node) return exportOf(base.file, name, hops + 1);
    if (Node.isObjectLiteralExpression(base.node)) {
      return memberOf(base.file, base.node, name, hops + 1);
    }
    return undefined;
  }
  return { file, node: expression };
}

function isRequire(node: Node): boolean {
  return Node.isCallExpression(node) && node.getExpression().getText() === 'require';
}

function requiredFile(file: SourceFile, call: Node): SourceFile | undefined {
  const argument = Node.isCallExpression(call) ? call.getArguments()[0] : undefined;
  return argument && Node.isStringLiteral(argument)
    ? importedFile(file, argument.getLiteralValue())
    : undefined;
}

/** A module-scope name: an import, a `require()` binding, or a local declaration. */
function resolveName(file: SourceFile, name: string, hops: number): Resolved | undefined {
  if (hops > MAX_HOPS) return undefined;
  for (const declaration of file.getImportDeclarations()) {
    const target = () => importedFile(file, declaration.getModuleSpecifierValue());
    if (declaration.getDefaultImport()?.getText() === name) {
      const found = target();
      return found ? exportOf(found, 'default', hops + 1) : undefined;
    }
    if (declaration.getNamespaceImport()?.getText() === name) {
      const found = target();
      return found ? { file: found } : undefined;
    }
    const named = declaration
      .getNamedImports()
      .find(
        (specifier) => (specifier.getAliasNode() ?? specifier.getNameNode()).getText() === name,
      );
    if (named) {
      const found = target();
      return found ? exportOf(found, named.getName(), hops + 1) : undefined;
    }
  }

  const fn = file.getFunction(name);
  if (fn) return { file, node: fn };
  // `getVariableDeclaration` also matches `const { name } = …`, handled below.
  const variable = file.getVariableDeclaration(name);
  if (variable && Node.isIdentifier(variable.getNameNode())) {
    const initializer = variable.getInitializer();
    return initializer ? resolveValue(file, initializer, hops + 1) : undefined;
  }

  // `const { getGoals } = require('../controllers/goalController')`
  for (const statement of file.getVariableStatements()) {
    for (const declaration of statement.getDeclarations()) {
      const pattern = declaration.getNameNode();
      if (!Node.isObjectBindingPattern(pattern)) continue;
      const element = pattern.getElements().find((item) => item.getName() === name);
      const initializer = declaration.getInitializer();
      if (!element || !initializer) continue;
      const source = resolveValue(file, initializer, hops + 1);
      if (!source) return undefined;
      const key = element.getPropertyNameNode()?.getText() ?? name;
      if (!source.node) return exportOf(source.file, key, hops + 1);
      return Node.isObjectLiteralExpression(source.node)
        ? memberOf(source.file, source.node, key, hops + 1)
        : undefined;
    }
  }
  return undefined;
}

/** What `file` exports as `name` (`'default'` for the default export). */
function exportOf(file: SourceFile, name: string, hops: number): Resolved | undefined {
  if (hops > MAX_HOPS) return undefined;

  // CommonJS: `module.exports = X`, `module.exports.name = X`, `exports.name = X`.
  for (const statement of file.getStatements()) {
    if (!Node.isExpressionStatement(statement)) continue;
    const expression = statement.getExpression();
    if (
      !Node.isBinaryExpression(expression) ||
      expression.getOperatorToken().getKind() !== SyntaxKind.EqualsToken
    ) {
      continue;
    }
    const left = expression.getLeft().getText().replace(/\s+/g, '');
    const right = expression.getRight();
    if (left === `module.exports.${name}` || left === `exports.${name}`) {
      return resolveValue(file, right, hops + 1);
    }
    if (left !== 'module.exports') continue;
    if (name === 'default') return resolveValue(file, right, hops + 1);
    const value = resolveValue(file, right, hops + 1);
    if (value && !value.node) return exportOf(value.file, name, hops + 1);
    if (value?.node && Node.isObjectLiteralExpression(value.node)) {
      const member = memberOf(value.file, value.node, name, hops + 1);
      if (member) return member;
    }
  }

  if (name === 'default') {
    const assignment = file.getExportAssignment((item) => !item.isExportEquals());
    if (assignment) return resolveValue(file, assignment.getExpression(), hops + 1);
    const fn = file.getFunctions().find((item) => item.isDefaultExport());
    // A CommonJS module imported as a default is the module object itself.
    return fn ? { file, node: fn } : { file };
  }

  const local = resolveName(file, name, hops + 1);
  if (local) return local;

  // `export { x } from './y'`, `export * from './y'`
  for (const declaration of file.getExportDeclarations()) {
    const specifier = declaration.getModuleSpecifierValue();
    const target = specifier ? importedFile(file, specifier) : undefined;
    if (!target) continue;
    const named = declaration.getNamedExports();
    if (named.length === 0) {
      const found = exportOf(target, name, hops + 1);
      if (found) return found;
      continue;
    }
    const match = named.find(
      (specifier) => (specifier.getAliasNode() ?? specifier.getNameNode()).getText() === name,
    );
    if (match) return exportOf(target, match.getName(), hops + 1);
  }
  return undefined;
}

function memberOf(
  file: SourceFile,
  object: ObjectLiteralExpression,
  name: string,
  hops: number,
): Resolved | undefined {
  const property = object.getProperty(name);
  if (!property) return undefined;
  if (Node.isShorthandPropertyAssignment(property)) return resolveName(file, name, hops + 1);
  if (Node.isPropertyAssignment(property)) {
    const initializer = property.getInitializer();
    return initializer ? resolveValue(file, initializer, hops + 1) : undefined;
  }
  if (Node.isMethodDeclaration(property)) return { file, node: property };
  return undefined;
}
