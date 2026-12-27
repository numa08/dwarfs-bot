// パーツに書けるコードの検査。構文の木をたどり、ここで扱う種類の構文だけを通す。
import path from "node:path";
import { parseSync } from "oxc-parser";

type Node = { type: string; start: number; [key: string]: unknown };
/** 値の名前が、どこで宣言されているか。 */
type Scope = { names: Set<string>; parent: Scope | null };
/** 式の使われ方。組み込みの名前は、使われ方によって通すかが変わる。 */
type Use = "value" | "call" | "write" | "instanceof";

export type Problem = { line: number; message: string };

const CTX_FILE = "src/ctx/index.ts";

const set = (names: string) => new Set(names.split(" "));
/** 組み込みの名前ごとの、参照してよいプロパティ。呼び出すことだけを許可する。 */
const METHODS = new Map<string, Set<string>>([
  [
    "Math",
    set(
      "abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh exp expm1 floor fround hypot imul log " +
        "log10 log1p log2 max min pow random round sign sin sinh sqrt tan tanh trunc",
    ),
  ],
  ["Number", set("isFinite isInteger isNaN isSafeInteger parseFloat parseInt")],
  ["String", set("fromCharCode fromCodePoint raw")],
  ["Array", set("from isArray of")],
  ["JSON", set("parse stringify")],
  ["Promise", set("all allSettled any race reject resolve withResolvers")],
  ["Date", set("UTC now parse")],
  ["Map", set("groupBy")],
]);
/** 読み取りだけを許可する定数。 */
const CONSTANTS = new Map<string, Set<string>>([
  ["Math", set("E LN10 LN2 LOG10E LOG2E PI SQRT1_2 SQRT2")],
  ["Number", set("EPSILON MAX_SAFE_INTEGER MAX_VALUE MIN_SAFE_INTEGER MIN_VALUE NEGATIVE_INFINITY POSITIVE_INFINITY")],
]);
const CONSTRUCTORS = set("Number String Boolean Array Promise Error Map Set Date");
const FUNCTIONS = set("setTimeout clearTimeout");
const NAMESPACES = set("Math JSON");
const VALUES = set("undefined NaN Infinity");

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
const child = (node: Node, key: string): Node | null => {
  const value = node[key];
  return isNode(value) ? value : null;
};
const children = (node: Node, key: string): Node[] => {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
};

/** パターンが宣言する名前。 */
function boundNames(node: Node | null): string[] {
  if (!node) return [];
  if (node.type === "Identifier") return [String(node.name)];
  if (node.type === "AssignmentPattern") return boundNames(child(node, "left"));
  if (node.type === "RestElement") return boundNames(child(node, "argument"));
  if (node.type === "ArrayPattern") return children(node, "elements").flatMap(boundNames);
  if (node.type !== "ObjectPattern") return [];
  return children(node, "properties").flatMap((property) =>
    boundNames(child(property, property.type === "RestElement" ? "argument" : "value")),
  );
}

/** ブロックの中で宣言される値の名前。型の名前は、値としては使えないので含めない。 */
function declaredValues(statement: Node): string[] {
  switch (statement.type) {
    case "VariableDeclaration":
      return children(statement, "declarations").flatMap((declarator) => boundNames(child(declarator, "id")));
    case "FunctionDeclaration":
      return boundNames(child(statement, "id"));
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration": {
      const declaration = child(statement, "declaration");
      // export default の式は、宣言ではない。
      return declaration && declaration.type !== "Identifier" ? declaredValues(declaration) : [];
    }
    case "ImportDeclaration":
      if (statement.importKind === "type") return [];
      return children(statement, "specifiers")
        .filter((specifier) => specifier.importKind !== "type")
        .flatMap((specifier) => boundNames(child(specifier, "local")));
    default:
      return [];
  }
}

function declaredTypes(statement: Node): string[] {
  if (statement.type === "ImportDeclaration") {
    return children(statement, "specifiers").flatMap((specifier) => boundNames(child(specifier, "local")));
  }
  const node = statement.type === "ExportNamedDeclaration" ? child(statement, "declaration") : statement;
  const isType = node?.type === "TSTypeAliasDeclaration" || node?.type === "TSInterfaceDeclaration";
  return isType ? boundNames(child(node, "id")) : [];
}

const scopeOf = (parent: Scope | null, names: string[]): Scope => ({ names: new Set(names), parent });
const isLocal = (scope: Scope | null, name: string): boolean =>
  scope !== null && (scope.names.has(name) || isLocal(scope.parent, name));

/** fileは、リポジトリの直下からの「/」区切りの場所。 */
export function findProblems(file: string, source: string): Problem[] {
  const problems: Problem[] = [];
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length;
  const report = (node: { start: number }, message: string) => {
    problems.push({ line: lineAt(node.start), message });
  };
  const reject = (node: Node) => report(node, `許可していない構文: ${node.type}`);

  const parsed = parseSync(file, source, {
    lang: "ts",
    sourceType: "module",
    preserveParens: false,
    showSemanticErrors: true,
  });
  if (parsed.errors.length > 0) {
    return parsed.errors.map((error) => ({
      line: lineAt(error.labels[0]?.start ?? 0),
      message: `構文を読めない: ${error.message}`,
    }));
  }
  for (const comment of parsed.comments) {
    if (/@ts-|biome-ignore/.test(comment.value) || /^\/\s*<(reference|amd)/.test(comment.value)) {
      report(comment, "型検査や静的検査を変えるコメントは書けない");
    }
  }

  /** 型は実行されないので、anyと、ほかのモジュールの読み込みだけを落とす。 */
  function type(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) type(item);
      return;
    }
    if (!isNode(value)) return;
    if (value.type === "TSAnyKeyword") report(value, "anyは使えない");
    if (value.type === "TSImportType") report(value, "型の中のimport()は使えない");
    for (const [key, item] of Object.entries(value)) {
      if (key !== "parent") type(item);
    }
  }
  const types = (node: Node) => {
    for (const key of ["typeAnnotation", "typeParameters", "typeArguments", "returnType"]) type(node[key]);
  };

  function propertyName(node: Node, name: string): void {
    if (name === "prototype" || name === "constructor" || name.startsWith("__")) {
      report(node, `${name}という名前のプロパティは使えない`);
    }
  }

  /** オブジェクトと分割代入の、プロパティの名前。 */
  function key(property: Node): void {
    const node = child(property, "key");
    if (property.computed || !node) report(property, "計算で作った名前は使えない");
    else if (node.type === "Identifier") propertyName(node, String(node.name));
    else if (node.type === "Literal") propertyName(node, String(node.value));
    else reject(node);
  }

  function moduleSource(node: Node, typeOnly: boolean): void {
    const literal = child(node, "source");
    const specifier = String(literal?.value);
    const resolved = path.posix.join(path.posix.dirname(file), specifier);
    // 記号を使った書き方で外に出られないように、使える文字を絞る。
    const relative = /^\.\.?\/[A-Za-z0-9_./-]+$/.test(specifier) && !specifier.includes("//");
    if (relative && typeOnly && resolved === CTX_FILE) return;
    // src/parts/<パーツ>/ より深いファイルだけが、同じフォルダの中を読める。
    const [, , part, ...rest] = file.split("/");
    const inPart = rest.length > 0 && resolved.startsWith(`src/parts/${part}/`);
    if (relative && inPart && /\.[mc]?ts$/.test(specifier)) return;
    report(node, `読み込めない: ${specifier}`);
  }

  function attributes(node: Node): void {
    if (children(node, "attributes").length > 0 || node.phase) report(node, "読み込みに指定は付けられない");
  }

  function block(statements: Node[], parent: Scope): void {
    const scope = scopeOf(parent, statements.flatMap(declaredValues));
    for (const item of statements) statement(item, scope);
  }

  function declaration(node: Node, scope: Scope): void {
    if (node.declare || (node.kind !== "const" && node.kind !== "let")) {
      report(node, "変数の宣言はconstかletだけ");
    }
    for (const declarator of children(node, "declarations")) {
      if (declarator.definite) report(declarator, "!での決めつけは使えない");
      pattern(child(declarator, "id"), scope);
      expression(child(declarator, "init"), scope);
    }
  }

  function statement(node: Node | null, scope: Scope): void {
    if (!node) return;
    switch (node.type) {
      case "ExpressionStatement":
        expression(child(node, "expression"), scope);
        break;
      case "VariableDeclaration":
        declaration(node, scope);
        break;
      case "FunctionDeclaration":
        func(node, scope);
        break;
      case "BlockStatement":
        block(children(node, "body"), scope);
        break;
      case "ReturnStatement":
      case "ThrowStatement":
        expression(child(node, "argument"), scope);
        break;
      case "IfStatement":
        expression(child(node, "test"), scope);
        statement(child(node, "consequent"), scope);
        statement(child(node, "alternate"), scope);
        break;
      case "WhileStatement":
      case "DoWhileStatement":
        expression(child(node, "test"), scope);
        statement(child(node, "body"), scope);
        break;
      case "ForStatement": {
        const init = child(node, "init");
        const inner = scopeOf(scope, init ? declaredValues(init) : []);
        if (init?.type === "VariableDeclaration") declaration(init, inner);
        else expression(init, inner);
        expression(child(node, "test"), inner);
        expression(child(node, "update"), inner);
        statement(child(node, "body"), inner);
        break;
      }
      case "ForOfStatement":
      case "ForInStatement": {
        const left = child(node, "left");
        const inner = scopeOf(scope, left ? declaredValues(left) : []);
        if (left?.type === "VariableDeclaration") declaration(left, inner);
        else target(left, inner);
        expression(child(node, "right"), inner);
        statement(child(node, "body"), inner);
        break;
      }
      case "SwitchStatement": {
        expression(child(node, "discriminant"), scope);
        const cases = children(node, "cases");
        const statements = cases.flatMap((item) => children(item, "consequent"));
        const inner = scopeOf(scope, statements.flatMap(declaredValues));
        for (const item of cases) expression(child(item, "test"), inner);
        for (const item of statements) statement(item, inner);
        return;
      }
      case "TryStatement": {
        statement(child(node, "block"), scope);
        const handler = child(node, "handler");
        if (handler) {
          const param = child(handler, "param");
          const inner = scopeOf(scope, boundNames(param));
          pattern(param, inner);
          statement(child(handler, "body"), inner);
        }
        statement(child(node, "finalizer"), scope);
        break;
      }
      case "LabeledStatement":
        statement(child(node, "body"), scope);
        break;
      case "BreakStatement":
      case "ContinueStatement":
      case "EmptyStatement":
        return;
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
        if (node.declare) report(node, "declareは使えない");
        type(node.typeParameters);
        type(node.typeAnnotation);
        type(node.extends);
        type(node.body);
        return;
      default:
        reject(node);
    }
  }

  function func(node: Node, parent: Scope): void {
    if (node.declare || node.generator) report(node, "declareとジェネレーターは使えない");
    types(node);
    const params = children(node, "params");
    const own = node.type === "FunctionExpression" ? boundNames(child(node, "id")) : [];
    // 引数の既定値は、本体で宣言した名前を参照できない。
    const scope = scopeOf(parent, [...own, ...params.flatMap(boundNames)]);
    for (const param of params) pattern(param, scope);
    const body = child(node, "body");
    if (body?.type === "BlockStatement") block(children(body, "body"), scope);
    else expression(body, scope);
  }

  /** 宣言するパターン。名前は先に登録してあるので、ほかの部分を調べる。 */
  function pattern(node: Node | null, scope: Scope): void {
    if (!node) return;
    if (children(node, "decorators").length > 0) report(node, "デコレーターは使えない");
    type(node.typeAnnotation);
    switch (node.type) {
      case "Identifier":
        return;
      case "AssignmentPattern":
        pattern(child(node, "left"), scope);
        expression(child(node, "right"), scope);
        break;
      case "RestElement":
        pattern(child(node, "argument"), scope);
        break;
      case "ArrayPattern":
        for (const element of children(node, "elements")) pattern(element, scope);
        return;
      case "ObjectPattern":
        for (const property of children(node, "properties")) {
          if (property.type === "RestElement") pattern(property, scope);
          else {
            key(property);
            pattern(child(property, "value"), scope);
          }
        }
        return;
      default:
        reject(node);
    }
  }

  /** 代入先。 */
  function target(node: Node | null, scope: Scope): void {
    if (!node) return;
    switch (node.type) {
      case "Identifier":
      case "MemberExpression":
        expression(node, scope, "write");
        break;
      case "AssignmentPattern":
        target(child(node, "left"), scope);
        expression(child(node, "right"), scope);
        break;
      case "RestElement":
        target(child(node, "argument"), scope);
        break;
      case "ArrayPattern":
        for (const element of children(node, "elements")) target(element, scope);
        return;
      case "ObjectPattern":
        for (const property of children(node, "properties")) {
          if (property.type === "RestElement") target(property, scope);
          else {
            key(property);
            target(child(property, "value"), scope);
          }
        }
        return;
      default:
        reject(node);
    }
  }

  function identifier(node: Node, scope: Scope, use: Use): void {
    const name = String(node.name);
    if (isLocal(scope, name)) return;
    const allowed =
      (use === "value" && VALUES.has(name)) ||
      (use === "call" && (CONSTRUCTORS.has(name) || FUNCTIONS.has(name))) ||
      (use === "instanceof" && CONSTRUCTORS.has(name));
    if (allowed) return;
    const known = CONSTRUCTORS.has(name) || FUNCTIONS.has(name) || NAMESPACES.has(name) || VALUES.has(name);
    report(node, known ? `${name}は、この使い方ができない` : `${name}は使えない`);
  }

  function member(node: Node, scope: Scope, use: Use): void {
    const object = child(node, "object");
    const property = child(node, "property");
    if (!object || !property) {
      reject(node);
      return;
    }
    let name: string | null = null;
    if (node.computed) {
      if (property.type !== "Literal" || typeof property.value !== "number") {
        report(node, "添字には、数値を直接書く（変数のときは.at()を使う）");
        expression(property, scope);
      }
    } else if (property.type === "Identifier") {
      name = String(property.name);
      propertyName(property, name);
    } else reject(property);
    if (use === "write" && (name === "call" || name === "apply" || name === "bind")) {
      report(node, `${name}は書き換えられない`);
    }

    const owner = object.type === "Identifier" ? String(object.name) : "";
    const builtin = CONSTRUCTORS.has(owner) || NAMESPACES.has(owner) || FUNCTIONS.has(owner);
    if (!builtin || isLocal(scope, owner)) {
      expression(object, scope);
      return;
    }
    const allowed =
      name !== null &&
      ((use === "call" && METHODS.get(owner)?.has(name)) || (use === "value" && CONSTANTS.get(owner)?.has(name)));
    if (!allowed) report(node, `${owner}の、この使い方はできない`);
  }

  function expression(node: Node | null, scope: Scope, use: Use = "value"): void {
    if (!node) return;
    const visit = (name: string, as: Use = "value") => expression(child(node, name), scope, as);
    const visitAll = (name: string) => {
      for (const item of children(node, name)) expression(item, scope);
    };
    switch (node.type) {
      case "Identifier":
        identifier(node, scope, use);
        break;
      case "Literal":
        if (node.regex) report(node, "正規表現は使えない");
        return;
      case "TemplateLiteral":
        visitAll("expressions");
        break;
      case "TaggedTemplateExpression":
        types(node);
        visit("tag", "call");
        visit("quasi");
        break;
      case "ArrayExpression":
        visitAll("elements");
        break;
      case "ObjectExpression":
        for (const property of children(node, "properties")) {
          if (property.type === "SpreadElement") expression(property, scope);
          else {
            if (property.kind !== "init") report(property, "getとsetは使えない");
            key(property);
            expression(child(property, "value"), scope);
          }
        }
        return;
      case "SpreadElement":
      case "AwaitExpression":
        visit("argument");
        break;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        func(node, scope);
        break;
      case "CallExpression":
      case "NewExpression":
        types(node);
        visit("callee", "call");
        visitAll("arguments");
        break;
      case "MemberExpression":
        member(node, scope, use);
        break;
      case "ChainExpression":
        visit("expression", use);
        break;
      case "UnaryExpression":
        visit("argument", node.operator === "delete" ? "write" : "value");
        break;
      case "UpdateExpression":
        target(child(node, "argument"), scope);
        break;
      case "BinaryExpression":
        visit("left");
        visit("right", node.operator === "instanceof" ? "instanceof" : "value");
        break;
      case "LogicalExpression":
        visit("left");
        visit("right");
        break;
      case "ConditionalExpression":
        visit("test");
        visit("consequent");
        visit("alternate");
        break;
      case "AssignmentExpression":
        target(child(node, "left"), scope);
        visit("right");
        break;
      case "SequenceExpression":
        visitAll("expressions");
        break;
      case "TSSatisfiesExpression":
        type(node.typeAnnotation);
        visit("expression", use);
        break;
      case "TSAsExpression": {
        const annotation = child(node, "typeAnnotation");
        const name = annotation?.type === "TSTypeReference" ? child(annotation, "typeName")?.name : null;
        if (name !== "const") report(node, "asでの型の決めつけは使えない（as constは使える）");
        visit("expression", use);
        break;
      }
      case "TSNonNullExpression":
        report(node, "!での決めつけは使えない");
        break;
      case "TSTypeAssertion":
        report(node, "<型>での型の決めつけは使えない");
        break;
      default:
        reject(node);
    }
  }

  const program: unknown = parsed.program;
  if (!isNode(program)) return [{ line: 1, message: "構文を読めない" }];
  if (program.hashbang) report(program, "#!は書けない");
  const body = children(program, "body");
  const module = scopeOf(null, body.flatMap(declaredValues));
  const typeNames = new Set(body.flatMap(declaredTypes));

  for (const node of body) {
    switch (node.type) {
      case "ImportDeclaration":
        attributes(node);
        moduleSource(node, node.importKind === "type");
        break;
      case "ExportAllDeclaration":
        attributes(node);
        moduleSource(node, false);
        break;
      case "ExportNamedDeclaration": {
        attributes(node);
        if (child(node, "source")) {
          moduleSource(node, false);
          break;
        }
        statement(child(node, "declaration"), module);
        // 組み込みの名前を書き出すと、別のファイルで別の名前を付けて使える。
        for (const specifier of children(node, "specifiers")) {
          const name = String(child(specifier, "local")?.name);
          if (!module.names.has(name) && !typeNames.has(name)) report(specifier, `${name}は書き出せない`);
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const declaration = child(node, "declaration");
        if (declaration?.type === "FunctionDeclaration" || declaration?.type === "TSInterfaceDeclaration") {
          statement(declaration, module);
        } else expression(declaration, module);
        break;
      }
      default:
        statement(node, module);
    }
  }
  return problems;
}
