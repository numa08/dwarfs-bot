// 段階スクリプトの共通部分。
// 事前検査 → エージェントCLIでSkillを実行 → 事後検査 → JSONで報告、だけを行う。
// コミット、push、マージはしない。報告を受けてEMがコミットし、人間がPRを判断する。
//
// 使い方（段階ごとの入口から呼ばれる）:
//   node scripts/phase/write-spec.ts --tool say --proposal docs/proposals/say.md --agent claude --model <モデル>
//   node scripts/phase/implement.ts --tool say --agent agy --model <モデル>
//
// 終了コード: 0 合格 / 1 事後検査に不合格 / 2 エージェントの異常終了 / 3 事前検査・使い方の誤り
// ハーネスのテストでは、環境変数 PHASE_AGENT_COMMAND でエージェントの代わりに
// 決まった変更をするだけのコマンド（偽エージェント）を差し込める。

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { checkScope, type Phase, requiresChange } from "./scope.ts";

/** 検査の対象 */
export type Target = {
  tool: string;
  proposal?: string;
};

type Options = Target & {
  agent: string;
  model?: string;
  note?: string;
  timeoutMinutes: number;
};

type Check = { name: string; ok: boolean; detail: string };

export function isToolName(value: string): boolean {
  return /^[a-z0-9-]+$/.test(value);
}

function parseArgs(argv: string[]): Options | string {
  const options: Options = { tool: "", agent: "", timeoutMinutes: 30 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (value === undefined) return `${arg} の値がありません`;
    switch (arg) {
      case "--tool":
        options.tool = value;
        break;
      case "--agent":
        options.agent = value;
        break;
      case "--model":
        options.model = value;
        break;
      case "--proposal":
        options.proposal = value;
        break;
      case "--note":
        options.note = value;
        break;
      case "--timeout-minutes":
        options.timeoutMinutes = Number(value);
        if (!Number.isFinite(options.timeoutMinutes) || options.timeoutMinutes <= 0) {
          return "--timeout-minutes は正の数で指定してください";
        }
        break;
      default:
        return `知らない引数です: ${arg}`;
    }
    i++;
  }
  if (!options.tool) return "--tool が必要です";
  if (!isToolName(options.tool)) return "--tool は小文字の英数字とハイフンで指定してください";
  if (!options.agent && !process.env.PHASE_AGENT_COMMAND) return "--agent が必要です（claude または agy）";
  return options;
}

export function git(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.stderr}`);
  return result.stdout.trim();
}

function changedFiles(): string[] {
  // 先頭の空白が意味を持つ形式なので、git()のtrimを通さずに読む。
  const result = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git status が失敗しました: ${result.stderr}`);
  const out = result.stdout.replace(/\n$/, "");
  if (!out) return [];
  return out.split("\n").map((line) => {
    const path = line.slice(3);
    const arrow = path.indexOf(" -> ");
    return arrow >= 0 ? path.slice(arrow + 4) : path;
  });
}

function buildPrompt(phase: Phase, options: Options): string {
  const lines = [
    `あなたは開発チームのエンジニアです。次のSkillを実行してください。`,
    ``,
    `Skill: .agents/skills/${phase}/SKILL.md（まずこのファイルを読んで、手順どおりに進めてください）`,
    `対象ツール: ${options.tool}（packages/bot-tools/${options.tool}/）`,
    `必読: AGENTS.md と packages/bot-tools/AGENTS.md`,
  ];
  if (options.proposal) lines.push(`提案文書: ${options.proposal}`);
  if (options.note) lines.push(`追加の指示: ${options.note}`);
  lines.push(
    ``,
    `変更してよい場所はSkillに書かれた範囲だけです。実行後に機械的に検査され、範囲外の変更があると差し戻されます。`,
    `コミット、push、ブランチの切り替えはしないでください。終わったら、Skillの「報告」の形で日本語で短く報告してください。`,
  );
  return lines.join("\n");
}

// エージェントごとのコマンドの違いはここに閉じ込める。ツールを増やすときはここに足す。
function agentCommand(options: Options, prompt: string): { command: string; args: string[]; shell: boolean } {
  const override = process.env.PHASE_AGENT_COMMAND;
  if (override) return { command: override, args: [], shell: true };
  const model = options.model ? ["--model", options.model] : [];
  switch (options.agent) {
    case "claude":
      return { command: "claude", args: ["-p", prompt, ...model, "--dangerously-skip-permissions"], shell: false };
    case "agy":
      return {
        command: "agy",
        args: ["-p", prompt, ...model, "--dangerously-skip-permissions", "--sandbox"],
        shell: false,
      };
    default:
      throw new Error(`知らないエージェントです: ${options.agent}（claude または agy）`);
  }
}

function runAgent(
  options: Options,
  prompt: string,
): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
  const { command, args, shell } = agentCommand(options, prompt);
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      shell,
      env: { ...process.env, PHASE_PROMPT: prompt, PHASE_TOOL: options.tool },
    });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMinutes * 60_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, output: `${output}\n起動に失敗しました: ${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, output, timedOut });
    });
  });
}

export function preconditions(phase: Phase, options: Target): Check[] {
  const checks: Check[] = [];
  const branch = git(["branch", "--show-current"]);
  checks.push({
    name: "mainブランチでない",
    ok: branch !== "main" && branch !== "",
    detail: `現在のブランチ: ${branch}`,
  });
  const dirty = changedFiles();
  checks.push({ name: "作業ツリーがきれい", ok: dirty.length === 0, detail: dirty.join(", ") || "変更なし" });
  const base = `packages/bot-tools/${options.tool}`;
  if (phase === "write-spec") {
    checks.push({
      name: "提案文書がある",
      ok: options.proposal !== undefined && existsSync(options.proposal),
      detail: options.proposal ?? "--proposal が指定されていません",
    });
  } else {
    checks.push({ name: "仕様がある", ok: existsSync(`${base}/GOAL.md`), detail: `${base}/GOAL.md` });
  }
  if (phase === "implement" || phase === "verify") {
    checks.push({ name: "テストがある", ok: existsSync(`${base}/tests`), detail: `${base}/tests` });
  }
  return checks;
}

export function postChecks(phase: Phase, options: Target, baseHead: string): { checks: Check[]; files: string[] } {
  const checks: Check[] = [];
  const head = git(["rev-parse", "HEAD"]);
  checks.push({ name: "HEADが動いていない", ok: head === baseHead, detail: `開始時 ${baseHead} / 終了時 ${head}` });
  const files = changedFiles();
  const scope = checkScope(files, phase, options.tool);
  checks.push({
    name: "変更が許可範囲だけ",
    ok: scope.ok,
    detail: scope.ok ? files.join(", ") || "変更なし" : `範囲外: ${scope.violations.join(", ")}`,
  });
  if (requiresChange(phase)) {
    checks.push({ name: "成果物の変更がある", ok: files.length > 0, detail: `${files.length}ファイル` });
  }
  if (phase === "write-tests" || phase === "implement") {
    const result = spawnSync("pnpm", ["check"], { encoding: "utf8" });
    checks.push({
      name: "pnpm check が合格",
      ok: result.status === 0,
      detail: result.status === 0 ? "合格" : (result.stdout + result.stderr).slice(-2000),
    });
  }
  return { checks, files };
}

export async function runPhase(phase: Phase, argv: string[]): Promise<number> {
  const startedAt = Date.now();
  const parsed = parseArgs(argv);
  if (typeof parsed === "string") {
    console.log(JSON.stringify({ phase, ok: false, error: parsed }, null, 2));
    return 3;
  }
  const options = parsed;
  const report: Record<string, unknown> = {
    phase,
    tool: options.tool,
    agent: process.env.PHASE_AGENT_COMMAND ? "(PHASE_AGENT_COMMAND)" : options.agent,
    model: options.model ?? null,
  };
  let pre: Check[];
  try {
    pre = preconditions(phase, options);
  } catch (error) {
    report.ok = false;
    report.error = error instanceof Error ? error.message : String(error);
    console.log(JSON.stringify(report, null, 2));
    return 3;
  }
  report.preconditions = pre;
  if (!pre.every((check) => check.ok)) {
    report.ok = false;
    report.durationMs = Date.now() - startedAt;
    console.log(JSON.stringify(report, null, 2));
    return 3;
  }
  const baseHead = git(["rev-parse", "HEAD"]);
  report.branch = git(["branch", "--show-current"]);
  report.baseHead = baseHead;
  const prompt = buildPrompt(phase, options);
  let agentResult: { exitCode: number | null; output: string; timedOut: boolean };
  try {
    agentResult = await runAgent(options, prompt);
  } catch (error) {
    report.ok = false;
    report.error = error instanceof Error ? error.message : String(error);
    report.durationMs = Date.now() - startedAt;
    console.log(JSON.stringify(report, null, 2));
    return 3;
  }
  report.agentExitCode = agentResult.exitCode;
  report.agentTimedOut = agentResult.timedOut;
  report.agentOutput = agentResult.output.slice(-8000);
  const post = postChecks(phase, options, baseHead);
  report.changedFiles = post.files;
  report.checks = post.checks;
  report.durationMs = Date.now() - startedAt;
  const checksOk = post.checks.every((check) => check.ok);
  report.ok = checksOk && agentResult.exitCode === 0 && !agentResult.timedOut;
  console.log(JSON.stringify(report, null, 2));
  if (agentResult.exitCode !== 0 || agentResult.timedOut) return 2;
  return checksOk ? 0 : 1;
}
