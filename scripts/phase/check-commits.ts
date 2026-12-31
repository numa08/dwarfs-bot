// CIで、PR内のコミット単位の変更範囲を検査する。
// Phaseトレーラーのあるコミットだけを対象にし、段階スクリプトと同じ範囲定義で判定する。
// 使い方: node scripts/phase/check-commits.ts <baseのコミットハッシュ>

import { spawnSync } from "node:child_process";
import { checkScope, isPhase } from "./scope.ts";

function git(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.stderr}`);
  return result.stdout;
}

export function parseTrailers(message: string): Map<string, string> {
  const trailers = new Map<string, string>();
  for (const line of message.split("\n")) {
    const match = line.match(/^([A-Za-z-]+):\s*(.+)$/);
    if (match) trailers.set(match[1].toLowerCase(), match[2].trim());
  }
  return trailers;
}

function main(): number {
  const base = process.argv[2];
  if (!base) {
    console.error("使い方: node scripts/phase/check-commits.ts <baseのコミットハッシュ>");
    return 3;
  }
  const log = git(["log", "--format=%H%x00%B%x1e", `${base}..HEAD`]);
  let failed = false;
  for (const entry of log.split("\x1e")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [hash, message] = trimmed.split("\x00");
    const trailers = parseTrailers(message ?? "");
    const phase = trailers.get("phase");
    if (!phase) continue;
    if (!isPhase(phase)) {
      console.error(`${hash}: 知らないPhaseです: ${phase}`);
      failed = true;
      continue;
    }
    const tool = trailers.get("tool");
    if (!tool) {
      console.error(`${hash}: Phase: ${phase} にはToolトレーラーが必要です`);
      failed = true;
      continue;
    }
    const files = git(["diff-tree", "--no-commit-id", "--name-only", "-r", hash])
      .split("\n")
      .filter((line) => line.length > 0);
    const result = checkScope(files, phase, tool);
    if (!result.ok) {
      console.error(`${hash}: Phase: ${phase} の範囲外の変更: ${result.violations.join(", ")}`);
      failed = true;
    } else {
      console.log(`${hash}: Phase: ${phase}（${tool}）範囲内`);
    }
  }
  return failed ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main();
}
