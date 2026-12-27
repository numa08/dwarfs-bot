// 担当するパーツの実装以外が、始めたときから変わっていないかを調べる。
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const git = (root: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: "pipe" });

const names = (output: string) => output.split("\0").filter(Boolean);

function fingerprint(file: string): string {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
  if (!stat.isFile()) return "other";
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * gitで管理していないファイル。無視する設定を書き足して隠せないように、無視するファイルも含める。
 * 依存と、ループやテストが記録を書くresults/は除く。
 */
function untracked(root: string): Map<string, string> {
  const files = names(git(root, "ls-files", "-z", "--others", "--exclude=/node_modules", "--exclude=/results/"));
  return new Map(files.map((file) => [file, fingerprint(path.join(root, file))]));
}

/** 今の状態を覚え、そこから変わった、担当するパーツの外のファイルを返す関数を作る。 */
export function watchScope(root: string, part: string): () => string[] {
  const base = git(root, "rev-parse", "HEAD").trim();
  const before = untracked(root);
  return () => {
    const diff = (...args: string[]) => names(git(root, "diff", "--name-only", "--no-renames", "-z", ...args, "--"));
    const after = untracked(root);
    const changed = new Set([
      // コミット、ステージ、作業中のファイル。
      ...diff(base, "HEAD"),
      ...diff("--cached", base),
      ...diff(base),
      ...[...before.keys(), ...after.keys()].filter((file) => before.get(file) !== after.get(file)),
    ]);
    return [...changed].filter((file) => !file.startsWith(`src/parts/${part}/`)).sort();
  };
}
