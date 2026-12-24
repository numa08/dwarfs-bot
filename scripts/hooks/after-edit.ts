// Claude Codeがファイルを編集した直後に動くhook。編集したファイルを整形し、残った警告と型エラーをClaude Codeに返す。
// 終了コード2で終わると、標準エラー出力の内容がClaude Codeに渡る。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";

const root = fs.realpathSync(path.join(import.meta.dirname, "../.."));

function report(message: string): never {
  console.error(message);
  process.exit(2);
}

function run(name: string, args: string[]): string {
  const result = spawnSync(path.join(root, "node_modules/.bin", name), args, { cwd: root, encoding: "utf8" });
  if (result.error) report(`${name}を実行できなかった。pnpm installが済んでいるか確かめる: ${result.error.message}`);
  return result.status === 0 ? "" : `${result.stdout}${result.stderr}`;
}

let file: unknown;
try {
  file = JSON.parse(await text(process.stdin)).tool_input?.file_path;
} catch {
  // 下でまとめて報告する
}
if (typeof file !== "string") report("hookへの入力から、編集したファイルを読み取れなかった");

if (!fs.existsSync(file)) process.exit(0);
const relative = path.relative(root, fs.realpathSync(file));
const outside = relative.startsWith("..") || path.isAbsolute(relative);
if (outside || !/\.(ts|mts|cts|js|mjs|cjs|json|jsonc)$/.test(relative)) process.exit(0);

const problems = [
  run("biome", ["check", "--write", "--error-on-warnings", "--no-errors-on-unmatched", relative]),
  run("tsc", []),
].filter(Boolean);
if (problems.length > 0) report(`${relative}の編集後の検査で問題が見つかった。直すこと。\n${problems.join("\n")}`);
