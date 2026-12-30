/**
 * Checks how the pure functions, those in `*_logic.ts`, are written and
 * tested: each by tables of inputs and expected results, in the
 * `*_logic.test.ts` of the same name. End-to-end tests have `e2e` in their
 * name, and there are no others.
 */

import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import {
  type CallExpression,
  type Expression,
  isArrayLiteralExpression,
  isArrowFunction,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isDeleteExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isExpressionStatement,
  isFunctionDeclaration,
  isFunctionLikeDeclaration,
  isFunctionTypeNode,
  isIdentifier,
  isImportDeclaration,
  isInterfaceDeclaration,
  isMetaProperty,
  isNamedImports,
  isNewExpression,
  isNonNullExpression,
  isParenthesizedExpression,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteral,
  isThrowStatement,
  isTypeAliasDeclaration,
  isVariableStatement,
  type Node,
  NodeFlags,
  type SourceFile,
  SyntaxKind,
} from "typescript/ast";
import { API } from "typescript/async";

const ROOT = join(import.meta.dir, "..");

/** What a pure function may import from Node; of these, all but `resolve`. */
const PURE_NODE_MODULES = ["node:path", "node:url", "node:util"];

/** The names by which a program reaches outside without an import. */
const OUTSIDE = [
  ...["process", "console", "fetch", "globalThis", "performance", "crypto"],
  ...["Bun", "require", "setTimeout", "setInterval", "setImmediate"],
  ...["queueMicrotask", "XMLHttpRequest", "WebSocket", "navigator"],
];

/** The methods that change what they are called on. */
const CHANGING = [
  ...["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill"],
  ...["copyWithin", "set", "add", "delete", "clear", "append"],
];

/** The calls that a row may hold, besides those of a library it imports. */
const PLAIN_CALLS = ["Object.assign", "Object.create", "Symbol", "BigInt"];

type Say = (node: Node, text: string) => void;

function all(node: Node): readonly Node[] {
  const inside: Node[] = [];
  node.forEachChild((child) => {
    inside.push(child, ...all(child));
    return undefined;
  });
  return inside;
}

/** The name an expression such as `a.b[1].c` starts with. */
function rootOf(node: Node): string {
  let at = node;
  while (
    isPropertyAccessExpression(at) ||
    isElementAccessExpression(at) ||
    isNonNullExpression(at) ||
    isParenthesizedExpression(at)
  ) {
    at = at.expression;
  }
  return isIdentifier(at) ? at.text : "";
}

/** Whether a name stands for itself, and not for a property. */
function isFree(node: Node): boolean {
  const { parent } = node;
  return !(
    (isPropertyAccessExpression(parent) && parent.name === node) ||
    (isPropertyAssignment(parent) && parent.name === node)
  );
}

/** The functions at the top of a file, by name. */
function functionsOf(file: SourceFile): ReadonlyMap<string, Node> {
  const found = new Map<string, Node>();
  for (const statement of file.statements) {
    if (isFunctionDeclaration(statement) && statement.name) {
      found.set(statement.name.text, statement);
    }
    if (isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList
        .declarations) {
        if (initializer && isFunctionLikeDeclaration(initializer)) {
          found.set(name.getText(), initializer);
        }
      }
    }
  }
  return found;
}

function checkImports(file: SourceFile, say: Say): void {
  for (const statement of file.statements) {
    if (!isImportDeclaration(statement) && !isExportDeclaration(statement)) {
      continue;
    }
    const from = statement.moduleSpecifier;
    const text = statement.getText();
    if (!from || !isStringLiteral(from) || /^(im|ex)port type /.test(text)) {
      continue;
    }
    const isPure = from.text.startsWith(".")
      ? from.text.endsWith("_logic.ts")
      : from.text.startsWith("node:")
        ? PURE_NODE_MODULES.includes(from.text) && !/\bresolve\b/.test(text)
        : !/^bun(:|$)/.test(from.text);
    if (!isPure) {
      say(statement, `a pure function has no use for ${from.text}`);
    }
  }
}

function checkOutside(file: SourceFile, say: Say): void {
  for (const node of all(file)) {
    if (isIdentifier(node) && OUTSIDE.includes(node.text) && isFree(node)) {
      say(node, `a pure function cannot use ${node.text}`);
    }
    if (isMetaProperty(node)) {
      say(node, "a pure function cannot use import.meta");
    }
    if (
      ["Math.random", "Date.now"].includes(node.getText()) ||
      (isNewExpression(node) &&
        rootOf(node.expression) === "Date" &&
        !node.arguments?.length) ||
      (isCallExpression(node) && node.expression.getText() === "Date")
    ) {
      say(node, `a pure function cannot use ${node.getText()}`);
    }
  }
}

function checkTopLevel(file: SourceFile, say: Say): void {
  for (const statement of file.statements) {
    const isConstant =
      isVariableStatement(statement) &&
      (statement.declarationList.flags & NodeFlags.Const) !== 0;
    if (
      !isConstant &&
      !isImportDeclaration(statement) &&
      !isExportDeclaration(statement) &&
      !isFunctionDeclaration(statement) &&
      !isInterfaceDeclaration(statement) &&
      !isTypeAliasDeclaration(statement)
    ) {
      say(statement, "beside functions there are only constants and types");
    }
  }
}

/** What a part of a program changes, by the name of what it is a part of. */
function changedBy(node: Node): string {
  if (
    isBinaryExpression(node) &&
    node.operatorToken.kind >= SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= SyntaxKind.LastAssignment &&
    !isIdentifier(node.left)
  ) {
    return rootOf(node.left);
  }
  if (
    (isPostfixUnaryExpression(node) || isPrefixUnaryExpression(node)) &&
    [SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken].includes(
      node.operator,
    ) &&
    !isIdentifier(node.operand)
  ) {
    return rootOf(node.operand);
  }
  if (isDeleteExpression(node)) {
    return rootOf(node.expression);
  }
  if (isCallExpression(node)) {
    const called = node.expression;
    if (called.getText() === "Object.assign" && node.arguments[0]) {
      return rootOf(node.arguments[0]);
    }
    if (
      isPropertyAccessExpression(called) &&
      CHANGING.includes(called.name.text)
    ) {
      return rootOf(called.expression);
    }
  }
  return "";
}

/** Finds what a function in *_logic.ts does besides giving a value. */
function checkPure(
  name: string,
  fn: Node,
  constants: readonly string[],
  say: Say,
): void {
  for (const node of [fn, ...all(fn)]) {
    if (isThrowStatement(node)) {
      say(node, `${name} throws`);
    }
    if (
      node.kind === SyntaxKind.AwaitExpression ||
      node.kind === SyntaxKind.YieldExpression ||
      node.kind === SyntaxKind.AsyncKeyword
    ) {
      say(node, `${name} does more than give a value`);
    }
    if (constants.includes(changedBy(node))) {
      say(node, `${name} changes a constant of the file`);
    }
    if (isFunctionLikeDeclaration(node) && node.body) {
      const given = node.parameters.flatMap((parameter) =>
        [parameter.name, ...all(parameter.name)]
          .filter(isIdentifier)
          .map(({ text }) => text),
      );
      for (const inside of all(node.body)) {
        if (given.includes(changedBy(inside))) {
          say(inside, `${name} changes what it is given`);
        }
      }
    }
  }
  if (isFunctionLikeDeclaration(fn)) {
    for (const parameter of fn.parameters) {
      if (all(parameter).some(isFunctionTypeNode)) {
        say(parameter, `${name} takes a function`);
      }
    }
  }
}

/** The names that a test file imports from a library. */
function libraryNames(file: SourceFile): readonly string[] {
  return file.statements.filter(isImportDeclaration).flatMap((statement) => {
    const from = statement.moduleSpecifier;
    const bindings = statement.importClause?.namedBindings;
    return isStringLiteral(from) &&
      !/^(\.|bun:)/.test(from.text) &&
      bindings &&
      isNamedImports(bindings)
      ? bindings.elements.map(({ name }) => name.text)
      : [];
  });
}

/** Finds what is not written out in a row or a constant. */
function checkValues(
  values: Node,
  libraries: readonly string[],
  say: Say,
): void {
  for (const node of [values, ...all(values)]) {
    if (isFunctionLikeDeclaration(node)) {
      say(node, "a row holds values, no functions");
    }
    if (isCallExpression(node)) {
      const called = node.expression;
      const isRepeat =
        isPropertyAccessExpression(called) && called.name.text === "repeat";
      const text = called.getText();
      if (!isRepeat && ![...PLAIN_CALLS, ...libraries].includes(text)) {
        say(node, `a row is written out, not computed with ${text}`);
      }
    }
    if (isIdentifier(node) && node.text === "expect") {
      say(node, "a row holds the whole expected value");
    }
  }
}

/** The parts of `test.each<...>([...])(title, (...) => {...})`. */
function tableOf(node: Expression): {
  readonly rows: Expression;
  readonly title: Expression;
  readonly body: Expression;
} | null {
  if (!isCallExpression(node) || !isCallExpression(node.expression)) {
    return null;
  }
  const [rows, ...moreRows] = node.expression.arguments;
  const [title, body, ...more] = node.arguments;
  return node.expression.expression.getText() === "test.each" &&
    node.expression.typeArguments?.length === 1 &&
    rows &&
    title &&
    body &&
    moreRows.length + more.length === 0
    ? { rows, title, body }
    : null;
}

/** The call in `(a, b, want) => { expect(f(a, b)).toStrictEqual(want); }`. */
function testedCall(body: Expression): CallExpression | null {
  if (!isArrowFunction(body) || !isBlock(body.body)) {
    return null;
  }
  const given = body.parameters.map(({ name }) => name.getText());
  const [statement, ...more] = body.body.statements;
  const check =
    statement && isExpressionStatement(statement) && more.length === 0
      ? statement.expression
      : null;
  if (
    !check ||
    !isCallExpression(check) ||
    !isPropertyAccessExpression(check.expression) ||
    check.expression.name.text !== "toStrictEqual" ||
    check.arguments.map((a) => a.getText()).join() !== given.at(-1)
  ) {
    return null;
  }
  const expected = check.expression.expression;
  const [call] = isCallExpression(expected) ? expected.arguments : [];
  return isCallExpression(expected) &&
    expected.expression.getText() === "expect" &&
    call &&
    isCallExpression(call) &&
    call.arguments.map((a) => a.getText()).join() === given.slice(0, -1).join()
    ? call
    : null;
}

/** Returns the pure functions that the tables of a test file are of. */
function checkTables(
  file: SourceFile,
  pure: ReadonlyMap<string, Node>,
  say: Say,
): ReadonlySet<string> {
  const tested = new Set<string>();
  const libraries = libraryNames(file);
  for (const statement of file.statements) {
    if (
      isImportDeclaration(statement) ||
      isTypeAliasDeclaration(statement) ||
      isInterfaceDeclaration(statement)
    ) {
      continue;
    }
    if (isVariableStatement(statement)) {
      checkValues(statement, libraries, say);
      continue;
    }
    const table = isExpressionStatement(statement)
      ? tableOf(statement.expression)
      : null;
    if (table === null) {
      say(statement, "is no table: write test.each<[...]>([...])(...)");
      continue;
    }
    const { rows, title, body } = table;
    if (!isArrayLiteralExpression(rows) || rows.elements.length === 0) {
      say(rows, "the rows are not written in the table");
    } else {
      for (const row of rows.elements) {
        if (!isArrayLiteralExpression(row)) {
          say(row, "is no row: write [input, ..., want]");
        }
      }
    }
    checkValues(rows, libraries, say);
    const call = testedCall(body);
    const name = call?.expression.getText() ?? "";
    if (!pure.has(name)) {
      say(
        body,
        "is another test than expect(f(...)).toStrictEqual(want), of a function in the *_logic.ts of the same name, with the values of the row",
      );
      continue;
    }
    if (!isStringLiteral(title) || !title.text.startsWith(`${name}(`)) {
      say(title, `the title does not start with ${name}(`);
    }
    tested.add(name);
  }
  return tested;
}

test("the pure functions are tested by tables", async () => {
  const glob = new Bun.Glob("{src,tests}/**/*.ts");
  const paths = (await Array.fromAsync(glob.scan({ cwd: ROOT }))).sort();
  const logic = paths.filter((path) => path.endsWith("_logic.ts"));
  const tests = paths.filter((path) => path.endsWith(".test.ts"));
  expect(logic).not.toBeEmpty();

  const findings: string[] = [];
  const api = new API();
  const read = async (path: string) => {
    const text = await Bun.file(join(ROOT, path)).text();
    const { sourceFile } = await api.createSourceFile(join(ROOT, path), text);
    const say: Say = (node, finding) => {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(),
      );
      findings.push(`${path}:${line + 1}: ${finding}`);
    };
    return { file: sourceFile, say };
  };
  try {
    for (const path of tests) {
      const isLogic = logic.some(
        (l) => basename(l, ".ts") === basename(path, ".test.ts"),
      );
      if (
        !isLogic &&
        !basename(path).includes("e2e") &&
        join(ROOT, path) !== import.meta.path
      ) {
        findings.push(`${path}: is no test of a *_logic.ts and no e2e test`);
      }
    }
    for (const path of logic) {
      const { file, say } = await read(path);
      const pure = functionsOf(file);
      checkImports(file, say);
      checkOutside(file, say);
      checkTopLevel(file, say);
      const constants = file.statements
        .filter(isVariableStatement)
        .flatMap(({ declarationList }) => [...declarationList.declarations])
        .map(({ name }) => name.getText());
      const tested = new Set<string>();
      for (const testPath of tests) {
        if (basename(path, ".ts") === basename(testPath, ".test.ts")) {
          const { file: testFile, say: sayOfTest } = await read(testPath);
          for (const name of checkTables(testFile, pure, sayOfTest)) {
            tested.add(name);
          }
        }
      }
      for (const [name, fn] of pure) {
        checkPure(name, fn, constants, say);
        if (!tested.has(name)) {
          say(fn, `${name} has no table`);
        }
      }
    }
  } finally {
    await api.close();
  }
  expect(findings).toStrictEqual([]);
}, 60_000);
