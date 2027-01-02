// 段階スクリプトの事前検査と事後検査だけを実行する。
// EMが、段階スクリプトを通さずにエージェントを起動するときに、その前後で使う。
//
// 使い方:
//   node scripts/phase/check.ts before --phase write-spec --tool say --proposal docs/proposals/say.md
//   node scripts/phase/check.ts after --phase write-spec --tool say --base-head <beforeが報告したbaseHead>
//
// 終了コード: 0 合格 / 1 事後検査に不合格 / 3 事前検査・使い方の誤り

import { parseArgs } from "node:util";
import { git, isToolName, postChecks, preconditions } from "./run.ts";
import { isPhase, PHASES } from "./scope.ts";

function check(argv: string[]): { status: number; report: Record<string, unknown> } {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      phase: { type: "string" },
      tool: { type: "string" },
      proposal: { type: "string" },
      "base-head": { type: "string" },
    },
  });
  const [when, ...rest] = positionals;
  const { phase, tool, proposal, "base-head": base } = values;
  if ((when !== "before" && when !== "after") || rest.length > 0) {
    throw new Error("最初の引数に before か after を1つだけ指定してください");
  }
  if (phase === undefined || !isPhase(phase)) {
    throw new Error(`--phase は ${PHASES.join("、")} のどれかを指定してください`);
  }
  if (tool === undefined || !isToolName(tool)) {
    throw new Error("--tool は小文字の英数字とハイフンで指定してください");
  }

  if (when === "before") {
    if (base !== undefined) throw new Error("--base-head は after だけで指定できます");
    const checks = preconditions(phase, { tool, proposal });
    const ok = checks.every(({ ok }) => ok);
    return { status: ok ? 0 : 3, report: { when, phase, tool, ok, baseHead: git(["rev-parse", "HEAD"]), checks } };
  }

  if (!base) throw new Error("after には --base-head が必要です（before が報告した baseHead）");
  const baseHead = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]);
  const { checks, files } = postChecks(phase, { tool }, baseHead);
  const ok = checks.every(({ ok }) => ok);
  return { status: ok ? 0 : 1, report: { when, phase, tool, ok, baseHead, changedFiles: files, checks } };
}

try {
  const { status, report } = check(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = status;
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2));
  process.exitCode = 3;
}
