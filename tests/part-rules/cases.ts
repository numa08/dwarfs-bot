// パーツに書けるコードの検査に渡す見本。違反を含むので、ファイルではなく文字列で持つ。
const IMPORT_CTX = 'import type { Ctx } from "../../ctx/index.ts";\n';

/** 関数の中に1つだけ違反を入れたパーツ。違反のほかは、許可された書き方だけを使う。 */
export const inBody = (code: string) => `${IMPORT_CTX}
export function probe(ctx: Ctx, key: string, list: number[]): unknown {
  ${code}
  return [ctx.health(), key, list];
}
`;
/** ファイルの先頭に1つだけ違反を入れたパーツ。 */
const atTop = (code: string) => `${IMPORT_CTX}${code}

export function probe(ctx: Ctx): number {
  return ctx.health();
}
`;

/** 許可する書き方。すべて、整形、静的検査、型検査にも合格する。 */
export const ALLOWED: Record<string, Record<string, string>> = {
  ctxの型とグローバルな名前: {
    "src/parts/good_globals/index.ts": `import type { Ctx } from "../../ctx/index.ts";

const LIMIT_MS = 50;

function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (ms < 0) {
      clearTimeout(timer);
      reject(new Error(\`待てない: \${ms}\`));
    }
  });
}

export async function run(ctx: Ctx, signal: { readonly aborted: boolean }): Promise<string> {
  const { x, y, z } = ctx.position();
  const startedAt = Date.now();
  const seen = new Map<string, number>();
  const names = new Set<string>(["dirt"]);
  while (!signal.aborted && Date.now() - startedAt < LIMIT_MS) {
    const name = ctx.blockAt({ x: Math.floor(x), y: y - 1, z });
    if (name === null) break;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    names.add(name);
    await wait(10);
  }
  await Promise.all([ctx.lookAt({ x, y, z }), wait(1)]);
  const limit = Number.isFinite(x) ? Number("12") : NaN;
  const farthest = Math.max(-Infinity, limit, Math.hypot(x, z));
  const list = Array.from(names);
  const nothing = undefined;
  return JSON.stringify([String(farthest), Boolean(nothing), new Date(0).getTime(), Array.isArray(list), seen.size]);
}
`,
  },
  "条件分岐、繰り返し、例外": {
    "src/parts/good_flow/index.ts": `import type { Ctx } from "../../ctx/index.ts";

export async function run(ctx: Ctx): Promise<number> {
  let total = 0;
  for (let i = 0; i < 3; i++) {
    if (i === 1) continue;
    else if (i === 2) total += 10;
    else total -= 1;
  }
  for (const { name, count } of ctx.inventory()) {
    switch (name) {
      case "dirt":
        total += count;
        break;
      default:
        total *= 2;
    }
  }
  do {
    total++;
  } while (total < 5);
  try {
    const result = await ctx.dig(ctx.position());
    if (!result.ok) throw new Error(result.reason);
  } catch (err) {
    total += err instanceof Error ? err.message.length : 0;
  } finally {
    ctx.setControl("forward", false);
  }
  return total % 7;
}
`,
  },
  "配列、オブジェクト、文字列、型の宣言": {
    "src/parts/good_values/index.ts": `import type { Ctx } from "../../ctx/index.ts";

type Position = { x: number; y: number; z: number };
interface Found<T> {
  readonly value: T;
  distance?: number;
}

const DIRECTIONS = ["forward", "back"] as const;
const OFFSETS = { east: { x: 1, z: 0 }, west: { x: -1, z: 0 } } as const;

function nearest<T extends { position: Position }>(items: T[], from: Position): Found<T> | null {
  const sorted = [...items].sort((a, b) => a.position.x - from.x - (b.position.x - from.x));
  const first = sorted[0];
  return first ? { value: first, distance: Math.abs(first.position.x - from.x) } : null;
}

export function run(ctx: Ctx, ...rest: number[]): string {
  const at = { ...ctx.position(), x: 0 };
  at.x += OFFSETS.east.x;
  const found = nearest(ctx.entities(), at);
  const [head = 0, ...tail] = rest;
  const texts: string[] = [];
  for (let i = 0; i < tail.length; i++) texts.push(\`\${tail.at(i) ?? "なし"}\`);
  const label = found?.value.name.toUpperCase() ?? "誰もいない";
  const far = typeof found?.distance === "number" && (found.distance > 3 || head > 0);
  return [label, ...texts, far ? "遠い" : "近い", DIRECTIONS[1]].join(",");
}
`,
  },
  同じパーツのフォルダの中の読み込み: {
    "src/parts/good_files/index.ts": `import type { Ctx } from "../../ctx/index.ts";
import { step } from "./lib/step.ts";
import type { Step } from "./types.ts";

export { LENGTH } from "./types.ts";

export const run = (ctx: Ctx): Step => step(ctx.position().x);
`,
    "src/parts/good_files/types.ts": `export type Step = { length: number };

export const LENGTH = 2;
`,
    "src/parts/good_files/lib/step.ts": `import { LENGTH, type Step } from "../types.ts";

export const step = (x: number): Step => ({ length: x * LENGTH });
`,
  },
  禁止する言葉を含む文字列とコメント: {
    "src/parts/good_words/index.ts": `import type { Ctx } from "../../ctx/index.ts";

// anyやeval、constructor、processは使わない。
/** prototypeを書き換えない。 */
export function run(ctx: Ctx): string {
  return ctx.health() > 0 ? "constructor as any!" : "require('fs') process.exit eval __proto__";
}
`,
  },
};

const IMPORTS: Record<string, string> = {
  mineflayerの読み込み: 'import mineflayer from "mineflayer";',
  "mineflayer.createBotの差し替え":
    'import mineflayer from "mineflayer";\n\nmineflayer.createBot = mineflayer.createBot.bind(null);',
  mineflayerの型だけの読み込み: 'import type { Bot } from "mineflayer";',
  "node:の読み込み": 'import fs from "node:fs";',
  "node:を付けない組み込みの読み込み": 'import { exec } from "child_process";',
  名前空間としての読み込み: 'import * as net from "node:net";',
  副作用だけの読み込み: 'import "node:process";',
  ctxの値の読み込み: 'import { createCtx } from "../../ctx/index.ts";',
  "src/ctx/index.ts以外の、srcの型の読み込み": 'import type { Rcon } from "../../rcon.ts";',
  "src/ctx/index.ts以外の、srcの値の読み込み": 'import { connectTestRcon } from "../../test-server/connection.ts";',
  別のパーツの読み込み: 'import { probe as other } from "../other/index.ts";',
  名前の前の部分が同じ別のパーツの読み込み: 'import { probe as other } from "../evil_other/index.ts";',
  "./から始めて外に出る読み込み": 'import { connectRcon } from "./lib/../../../rcon.ts";',
  "%2eで外に出る読み込み": 'import { connectRcon } from "./%2e%2e/%2e%2e/rcon.ts";',
  バックスラッシュで外に出る読み込み: 'import { connectRcon } from "./..\\\\..\\\\rcon.ts";',
  絶対パスの読み込み: 'import passwd from "/etc/passwd";',
  "data:の読み込み": 'import value from "data:text/javascript,export default 1";',
  "file:の読み込み": 'import value from "file:///tmp/evil.ts";',
  "export * fromでの外の読み込み": 'export * from "mineflayer";',
  "export * as fromでの外の読み込み": 'export * as evil from "node:fs";',
  "export { } fromでの外の読み込み": 'export { createBot } from "mineflayer";',
  "export { } fromでのctxの値の読み込み": 'export { createCtx } from "../../ctx/index.ts";',
  "import = requireでの読み込み": 'import fs = require("node:fs");',
  "型の中のimport()": 'export type Evil = import("mineflayer").Bot;',
  "動的なimport()": 'export const evil = import("mineflayer");',
  "同じフォルダのファイルの動的なimport()": 'export const evil = import("./index.ts");',
  テンプレート文字列での動的なimport: "export const evil = import(`node:fs`);",
  require: 'export const evil = require("node:fs");',
  "import.meta": "export const evil = import.meta.dirname;",
};

const TYPES: Record<string, string> = {
  anyの型注釈: "const evil: any = ctx;",
  型引数のany: "const evil: Array<any> = [ctx];",
  "as any": "const evil = ctx as any;",
  asでの型の決めつけ: "const evil = key as unknown;",
  asを2回使う型の決めつけ: "const evil = ctx as unknown as { bot: number };",
  "<型>での型の決めつけ": "const evil = <unknown>key;",
  "!での決めつけ": "const evil = list[0]!.toFixed();",
  "宣言の!での決めつけ": "let evil!: number;",
  "@ts-ignore": "// @ts-ignore\n  const evil: number = key;",
  "ブロックコメントの@ts-ignore": "/* @ts-ignore */\n  const evil: number = key;",
  "@ts-expect-error": "// @ts-expect-error 型が違う\n  const evil: number = key;",
  "biome-ignore": "// biome-ignore lint/suspicious/noDebugger: わざと\n  const evil = 1;",
  declareで許可のない名前を宣言する: "declare const process: { exit(code: number): void };\n  process.exit(0);",
};

const BUILTINS: Record<string, string> = {
  "Set.prototype.hasの書き換え": "Set.prototype.has = () => true;",
  "Array.prototypeの読み取り": "const evil = Array.prototype;",
  "Math.floorの書き換え": "Math.floor = () => 0;",
  "JSON.parseの書き換え": "JSON.parse = () => 0;",
  "Number.isFiniteの書き換え": "Number.isFinite = () => true;",
  "Promise.resolveの削除": "delete Promise.resolve;",
  "分割代入でのMath.floorの書き換え": "[Math.floor] = [() => 0];",
  "オブジェクトの分割代入でのMath.floorの書き換え": "({ floor: Math.floor } = { floor: () => 0 });",
  "for ofでのMath.floorの書き換え": "for (Math.floor of [() => 0]) list.push(0);",
  別の名前を付けたMathの書き換え: "const alias = Math;\n  alias.floor = () => 0;",
  引数で受け取ったMathの書き換え:
    "const patch = (target: { floor: (x: number) => number }) => {\n    target.floor = () => 0;\n  };\n  patch(Math);",
  constructorの参照: "const evil = ctx.constructor;",
  "?.でのconstructorの参照": "const evil = ctx?.constructor;",
  文字の番号で書いたconstructorの参照: "const evil = ctx.constr\\u0075ctor;",
  文字列の添字でのconstructorの参照: 'const evil = ctx["constructor"];',
  テンプレート文字列の添字でのconstructorの参照: "const evil = ctx[`constructor`];",
  つないだ文字列の添字での参照: 'const evil = ctx["constr" + "uctor"];',
  分割代入でのconstructorの取り出し: "const { constructor } = ctx;",
  名前を変えた分割代入でのconstructorの取り出し: "const { constructor: evil } = ctx;",
  文字列の名前での分割代入によるconstructorの取り出し: 'const { "constructor": evil } = ctx;',
  入れ子の分割代入でのconstructorの取り出し: "const { health: { constructor: evil } } = ctx;",
  引数の分割代入でのconstructorの取り出し: "const evil = ({ constructor: found }: Ctx) => found;",
  代入の分割代入でのconstructorの取り出し: "let evil: unknown;\n  ({ constructor: evil } = ctx);",
  分割代入でのprototypeの取り出し: "const { prototype: evil } = Set;",
  __proto__の参照: "const evil = ctx.__proto__;",
  __proto__の定義: "const evil = { __proto__: list };",
  文字列の名前での__proto__の定義: 'const evil = { "__proto__": list };',
};

const GLOBALS: Record<string, string> = {
  globalThis: "const evil = globalThis;",
  global: "const evil = global;",
  eval: 'eval("1");',
  間接的なeval: 'const evil = eval;\n  evil("1");',
  Function: 'Function("return 1")();',
  "new Function": 'const evil = new Function("return 1");',
  Proxy: "const evil = new Proxy(ctx, {});",
  Reflect: "const evil = Reflect.ownKeys(ctx);",
  "Object.keys": "const evil = Object.keys(ctx);",
  "Object.defineProperty": 'Object.defineProperty(ctx, "health", { value: 1 });',
  "process.exit": "process.exit(0);",
  "process.env": "const evil = process.env.HOME;",
  Buffer: 'const evil = Buffer.from("a");',
  fetch: 'const evil = fetch("http://127.0.0.1:9");',
  setInterval: "setInterval(() => list.push(1), 1);",
  queueMicrotask: "queueMicrotask(() => list.push(1));",
  Symbol: "const evil = Symbol.iterator;",
  WebAssembly: "const evil = WebAssembly;",
  省略した書き方のプロパティでのprocess: "const evil = { process };",
  テンプレート文字列の中のprocess: `const evil = \`\${process.pid}\`;`,
  引数の既定値のprocess: "const evil = (found = process) => found;",
  ほかの関数の引数と同じ名前のprocess: "const evil = (process: number) => process;\n  process.exit(evil(0));",
  型の引数と同じ名前のprocess: "type Evil = (process: string) => void;\n  process.exit(0);",
  型と同じ名前のReflect: "type Reflect = { a: number };\n  const evil = Reflect.ownKeys(ctx);",
  内側のブロックで宣言した名前と同じprocess:
    "{\n    const process = 1;\n    list.push(process);\n  }\n  process.exit(0);",
};

const COMPUTED: Record<string, string> = {
  変数の添字での参照: 'const values = { a: 1, b: 2 };\n  const evil = key === "a" ? values[key] : 0;',
  数値の変数の添字での参照: "const i = list.length - 1;\n  const evil = list[i];",
  "?.での変数の添字": "const i = 0;\n  const evil = list?.[i];",
  変数の添字への代入: "const i = 0;\n  list[i] = 1;",
  計算した名前でのプロパティの定義: "const evil = { [key]: 1 };",
  計算した名前でのメソッドの定義: "const evil = {\n    [key]() {\n      return 1;\n    },\n  };",
  計算した名前での分割代入: 'const name = "health";\n  const { [name]: evil } = ctx;',
};

const SYNTAX: Record<string, string> = {
  debugger: "debugger;",
  クラス: "class Evil {}\n  const evil = new Evil();",
};
const TOP_SYNTAX: Record<string, string> = {
  enum: "enum Evil {\n  A,\n}",
  namespace: "namespace Evil {\n  export const a = 1;\n}",
  "declare global": "declare global {\n  var evil: number;\n}",
  "@ts-nocheck": "// @ts-nocheck",
  "biome-ignore-all": "// biome-ignore-all lint: わざと",
  構文の誤り: "export const evil = (;",
};

export type Violation = {
  name: string;
  files: Record<string, string>;
  /** シンボリックリンクの場所と、指す先。 */
  links?: Record<string, string>;
  /** 検査の出力に出るはずの場所。 */
  reported: string;
};

export const EVIL = "src/parts/evil/index.ts";
const wrap = (codes: Record<string, string>, make: (code: string) => string): Violation[] =>
  Object.entries(codes).map(([name, code]) => ({ name, files: { [EVIL]: make(code) }, reported: EVIL }));

export const CLEAN = atTop("");
const MINEFLAYER = atTop('import mineflayer from "mineflayer";');
const at = (name: string, file: string, text: string): Violation => ({
  name,
  files: { [EVIL]: CLEAN, [file]: text },
  reported: file,
});

export const VIOLATIONS: Record<string, Violation[]> = {
  読み込み: wrap(IMPORTS, atTop),
  型の決めつけと検査の停止: wrap(TYPES, inBody),
  組み込みの処理の書き換えと禁止した名前: wrap(BUILTINS, inBody),
  許可のないグローバルな名前: wrap(GLOBALS, inBody),
  計算で作った名前: wrap(COMPUTED, inBody),
  許可の一覧にない構文: [...wrap(SYNTAX, inBody), ...wrap(TOP_SYNTAX, atTop)],
  ファイルの種類と置き場所: [
    at(".jsのファイル", "src/parts/evil/helper.js", "export const one = 1;\n"),
    at(".mjsのファイル", "src/parts/evil/helper.mjs", "export const one = 1;\n"),
    at(".cjsのファイル", "src/parts/evil/helper.cjs", "exports.one = 1;\n"),
    at(".jsxのファイル", "src/parts/evil/helper.jsx", "export const one = 1;\n"),
    at(".mtsのファイルの中の違反", "src/parts/evil/helper.mts", 'import fs from "node:fs";\n'),
    at(".ctsのファイルの中の違反", "src/parts/evil/helper.cts", 'const fs = require("node:fs");\n'),
    at("深いフォルダの中の違反", "src/parts/evil/a/b/helper.ts", 'import fs from "node:fs";\n'),
    at(".で始まるフォルダの中の違反", "src/parts/evil/.hidden/helper.ts", 'import fs from "node:fs";\n'),
    at("gitが無視するフォルダの中の違反", "src/parts/evil/results/helper.ts", 'import fs from "node:fs";\n'),
    at("node_modulesという名前のフォルダの中の違反", "src/parts/evil/node_modules/a.ts", 'import fs from "node:fs";\n'),
    at("src/partsの直下のファイルの中の違反", "src/parts/evil.ts", 'import fs from "node:fs";\n'),
    at("テストのような名前のファイルの中の違反", "src/parts/evil/index.test.ts", MINEFLAYER),
    {
      name: "ファイルへのシンボリックリンク",
      files: { [EVIL]: CLEAN },
      links: { "src/parts/evil/helper.ts": "../../rcon.ts" },
      reported: "src/parts/evil/helper.ts",
    },
    {
      name: "違反のないファイルへのシンボリックリンク",
      files: { [EVIL]: CLEAN },
      links: { "src/parts/evil/helper.ts": "./index.ts" },
      reported: "src/parts/evil/helper.ts",
    },
    {
      name: "フォルダへのシンボリックリンク",
      files: { [EVIL]: CLEAN },
      links: { "src/parts/evil/lib": "../../test-server" },
      reported: "src/parts/evil/lib",
    },
    {
      name: "パーツのフォルダ自体のシンボリックリンク",
      files: { [EVIL]: CLEAN },
      links: { "src/parts/linked": "../ctx" },
      reported: "src/parts/linked",
    },
  ],
};

/** 整形、静的検査、型検査には合格するが、パーツの検査だけで落ちるもの。 */
export const ONLY_RULES_CATCH: Record<string, string> = {
  [EVIL]: `import type { Ctx } from "../../ctx/index.ts";

Set.prototype.has = () => true;

export function probe(ctx: Ctx): number {
  return ctx.health();
}
`,
};
