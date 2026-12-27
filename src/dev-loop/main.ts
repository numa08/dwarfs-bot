// 開発ループ。実装担当の起動、検査、テストを、合格するか止める条件に当てはまるまで繰り返す。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { connectTestRcon, loadTestServer, root } from "../test-server/connection.ts";
import { runAgent } from "./agent.ts";
import { killChildrenOnExit } from "./process.ts";
import { git, watchScope } from "./scope.ts";
import { check, partTest, type Verification } from "./verify.ts";

const EXIT_CODES = {
  passed: 0,
  max_loops: 1,
  agent_timeout: 1,
  agent_tokens: 1,
  total_tokens: 1,
  out_of_scope: 1,
  agent_error: 2,
  test_error: 2,
  not_ready: 2,
};
type StopReason = keyof typeof EXIT_CODES;
type Outcome = { stopReason: StopReason; detail: string };

/** 上限の決まった値。引数では下げることだけができる。 */
const MAXIMUM = {
  "max-loops": 10,
  "agent-timeout-ms": 600_000,
  "max-agent-tokens": 200_000,
  "max-total-tokens": 1_000_000,
};
type Limits = typeof MAXIMUM;

type LoopRecord = {
  tokens: number;
  result: Verification["result"];
  reason: string | null;
  testRecord: string | null;
};
type DevLoopRecord = {
  part: string;
  startedAt: string;
  stopReason: StopReason | null;
  detail: string;
  totalTokens: number;
  loops: LoopRecord[];
};

type Run = {
  record: DevLoopRecord;
  dir: string;
  redact(text: string): string;
  save(): void;
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function createRun(): Run {
  let password = "";
  try {
    password = loadTestServer().rconPassword;
  } catch {
    // 接続先がないことは、始める前の確認で理由にする。
  }
  const redact = (text: string) => (password ? text.replaceAll(password, "********") : text);
  const record: DevLoopRecord = {
    part: "",
    startedAt: new Date().toISOString(),
    stopReason: null,
    detail: "実行中",
    totalTokens: 0,
    loops: [],
  };
  const name = `${record.startedAt.replaceAll(":", "-")}-${crypto.randomBytes(3).toString("hex")}`;
  const dir = path.join(root, "results/dev-loop", name);
  fs.mkdirSync(dir, { recursive: true });
  const save = () => {
    // 書いている途中で落ちても、前の記録が残るようにする。
    const file = path.join(dir, "record.json");
    fs.writeFileSync(`${file}.tmp`, `${redact(JSON.stringify(record, null, 2))}\n`);
    fs.renameSync(`${file}.tmp`, file);
  };
  save();
  return { record, dir, redact, save };
}

function parse(argv: string[], record: DevLoopRecord): { part: string; limits: Limits } {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "max-loops": { type: "string" },
      "agent-timeout-ms": { type: "string" },
      "max-agent-tokens": { type: "string" },
      "max-total-tokens": { type: "string" },
    },
  });
  const [part = "", ...others] = positionals;
  record.part = part;
  if (others.length > 0 || !/^[a-z0-9_]+$/.test(part)) {
    throw new Error("使い方: pnpm dev-loop <パーツの名前>（小文字の英数字と_だけ）");
  }
  const limit = (name: keyof Limits): number => {
    const text = values[name];
    if (text === undefined) return MAXIMUM[name];
    const value = Number(text);
    if (!/^\d+$/.test(text) || value < 1 || value > MAXIMUM[name]) {
      throw new Error(`--${name}は1以上${MAXIMUM[name]}以下の整数にする`);
    }
    return value;
  };
  const limits = {
    "max-loops": limit("max-loops"),
    "agent-timeout-ms": limit("agent-timeout-ms"),
    "max-agent-tokens": limit("max-agent-tokens"),
    "max-total-tokens": limit("max-total-tokens"),
  };
  return { part, limits };
}

/** 始める前の確認。当てはまらなければ例外にする。 */
async function ensureReady(part: string): Promise<void> {
  const status = git(root, "status", "--porcelain", "--untracked-files=all");
  if (status) throw new Error(`コミットしていない変更がある\n${status}`);
  for (const file of ["GOAL.md", `tests/parts/${part}.ts`]) {
    try {
      git(root, "cat-file", "-e", `HEAD:${file}`);
    } catch {
      throw new Error(`${file}がコミットされていない`);
    }
  }
  const rcon = await connectTestRcon();
  rcon.close();
}

function promptFor(part: string, last: Verification | null): string {
  const lines = [
    `あなたはMinecraftのボットのパーツ「${part}」の実装担当です。GOAL.mdを読み、実装を直してください。`,
    `- 編集してよいのは src/parts/${part}/ の中だけです。ほかのファイルを変えると、不合格で止まります。`,
    `- テストの定義は tests/parts/${part}.ts です。読むだけにしてください。`,
    "- パーツに書けるコードは、scripts/check-parts.ts の検査で通るものだけです。",
    "- シェルは使えません。検査とテストは、あなたが終わったあとに実行します。",
  ];
  if (last) lines.push("", "## 前回の失敗の理由", last.reason ?? "", "", "## 前回のログ", last.log);
  return lines.join("\n");
}

const outOfScope = (files: string[]) => `担当するパーツの実装以外が変わった:\n${files.join("\n")}`;

async function loop(run: Run, part: string, limits: Limits): Promise<Outcome> {
  const { record, dir, redact, save } = run;
  const changes = watchScope(root, part);
  let last: Verification | null = null;

  for (let i = 0; i < limits["max-loops"]; i++) {
    console.log(`${i + 1}回目: 実装担当を起動する`);
    let tokens = 0;
    const add = (result: Verification) => {
      const { reason, testRecord } = result;
      record.loops.push({ tokens, result: result.result, reason, testRecord });
      record.totalTokens += tokens;
      save();
      console.log(`${i + 1}回目: ${result.result}`);
    };
    const stop = (stopReason: StopReason, detail: string, testRecord: string | null = null): Outcome => {
      add({ result: "stopped", reason: detail, log: "", testRecord });
      return { stopReason, detail };
    };

    let step: StopReason = "agent_error";
    try {
      const agent = await runAgent({
        root,
        prompt: promptFor(part, last),
        log: path.join(dir, `agent-${i + 1}`),
        timeoutMs: limits["agent-timeout-ms"],
        maxTokens: limits["max-agent-tokens"],
        maxTotalTokens: limits["max-total-tokens"],
        usedTokens: record.totalTokens,
        redact,
      });
      tokens = agent.tokens;
      step = "test_error";
      const changed = changes();
      if (agent.stop) {
        const { reason, detail } = agent.stop;
        return stop(reason, changed.length > 0 ? `${detail}\n${outOfScope(changed)}` : detail);
      }
      if (changed.length > 0) return stop("out_of_scope", outOfScope(changed));

      let result = await check(root, redact);
      if (!result) {
        result = await partTest(root, part, redact);
        // テストはパーツを動かすので、そのあとにも調べる。
        const after = changes();
        if (after.length > 0) return stop("out_of_scope", outOfScope(after), result.testRecord);
      }
      if (result.result === "stopped") return stop("test_error", result.reason ?? "", result.testRecord);
      add(result);
      if (result.result === "pass") return { stopReason: "passed", detail: "合格した" };
      last = result;
    } catch (err) {
      return stop(step, redact(message(err)));
    }
  }
  const detail = `繰り返しの上限(${limits["max-loops"]}回)に達した。最後の理由: ${last?.reason ?? ""}`;
  return { stopReason: "max_loops", detail };
}

export async function main(argv: string[]): Promise<void> {
  killChildrenOnExit();
  const run = createRun();
  let outcome: Outcome;
  try {
    const { part, limits } = parse(argv, run.record);
    await ensureReady(part);
    outcome = await loop(run, part, limits);
  } catch (err) {
    outcome = { stopReason: "not_ready", detail: message(err) };
  }
  Object.assign(run.record, outcome);
  run.save();
  console.log(run.redact(`${outcome.stopReason}: ${outcome.detail}`));
  console.log(`記録: ${path.relative(root, path.join(run.dir, "record.json"))}`);
  process.exitCode = EXIT_CODES[outcome.stopReason];
}
