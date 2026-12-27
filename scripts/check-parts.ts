// src/parts/ のパーツが、許可した書き方だけを使っているかを調べる。pnpm checkから実行する。
// コミット時の検査はgitのない写しで動くので、gitは使わず、ファイルをすべてたどる。
import fs from "node:fs";
import path from "node:path";
import { findProblems } from "../src/dev-loop/part-rules.ts";

const root = path.join(import.meta.dirname, "..");
const problems: string[] = [];

/** fileは、リポジトリの直下からの「/」区切りの場所。 */
function visit(file: string): void {
  const full = path.join(root, file);
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) {
    problems.push(`${file}: シンボリックリンクは置けない`);
  } else if (stat.isDirectory()) {
    for (const name of fs.readdirSync(full)) visit(`${file}/${name}`);
  } else if (/\.[mc]?ts$/.test(file)) {
    for (const { line, message } of findProblems(file, fs.readFileSync(full, "utf8"))) {
      problems.push(`${file}:${line}: ${message}`);
    }
  } else if (!/(\.md|\/\.DS_Store)$/.test(file)) {
    problems.push(`${file}: パーツに置けるのはTypeScriptだけ`);
  }
}

if (fs.existsSync(path.join(root, "src/parts"))) visit("src/parts");

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
