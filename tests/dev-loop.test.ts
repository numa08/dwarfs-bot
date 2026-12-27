// pnpm dev-loop が正しく繰り返し、正しい理由で止まることを、リポジトリの写しで確かめる。Claudeは偽物を使う。
// 「本物のサーバーを使う」のテストのために、先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { envFile, root } from "../src/test-server/connection.ts";
import { type AgentAction, filesOf, type Launch, type PartTestMode, passwordIn, type Usage } from "./dev-loop/plan.ts";
import {
  aliveFakes,
  commitAll,
  copyRepository,
  type FakeServer,
  git,
  makeAgent,
  run,
  startFakeServer,
  trapCalled,
  writeFiles,
} from "./dev-loop/support.ts";

type LoopRecord = {
  tokens: number;
  result: "pass" | "check_failed" | "test_failed" | "stopped";
  reason: string | null;
  testRecord: string | null;
};
type LoopFile = {
  part: string;
  startedAt: string;
  stopReason: string | null;
  detail: string;
  totalTokens: number;
  loops: LoopRecord[];
};

const EXIT_CODES: Record<string, number> = {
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
const PART = "probe_dig";
const IMPLEMENTATION = `src/parts/${PART}/index.ts`;
const DEFINITION = `tests/parts/${PART}.ts`;

const fixture = (body: string) => `import type { Ctx } from "../../ctx/index.ts";

export async function digEast(ctx: Ctx, signal: { readonly aborted: boolean }): Promise<string> {
${body}
}
`;
const GOOD = fixture(`  const { x, y, z } = ctx.position();
  const dirt = { x: x + 1, y, z };
  while (ctx.blockAt(dirt) !== "dirt" && !signal.aborted) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  const result = await ctx.dig(dirt);
  return result.ok ? "掘った" : result.reason;`);
const DOES_NOTHING = fixture(`  return signal.aborted ? "中断した" : \`何もしない: \${ctx.health()}\`;`);
const TYPE_ERROR = fixture(`  const wrong: number = ctx.blockAt(ctx.position());
  return signal.aborted ? "中断した" : \`\${wrong}\`;`);

const DEFINITION_TEXT = `import type { Definition } from "../../src/part-test/definition.ts";
import { digEast } from "../../src/parts/${PART}/index.ts";

export default {
  name: "隣の土を掘る",
  timeoutMs: 5000,
  starts: [{ x: 0.5, y: -60, z: 0.5 }],
  async setup(rcon) {
    await rcon.send("execute at @a run setblock ~1 ~ ~ minecraft:dirt");
  },
  async run(ctx, signal) {
    console.log("ログの目印: パーツを始めた");
    return digEast(ctx, signal);
  },
  async judge(rcon) {
    const reply = await rcon.send("execute at @a if block ~1 ~ ~ minecraft:air");
    return /Test passed/.test(reply) ? null : "理由の目印: 土が残っている";
  },
} satisfies Definition;
`;

const writePart = (text: string): AgentAction => ({ do: "write", file: IMPLEMENTATION, text });
/** 応答を1つ出す。合計がtokensになるようにし、数えてはいけないキャッシュの読み込みも付ける。 */
const spend = (id: string, tokens: number): AgentAction => ({ do: "say", id, usage: usage(tokens - 3, 2, 1) });
const usage = (input: number, output: number, creation: number): Usage => ({
  input_tokens: input,
  output_tokens: output,
  cache_creation_input_tokens: creation,
  cache_read_input_tokens: 5_000_000,
});

type Setup = {
  agent?: AgentAction[][];
  partTest?: PartTestMode[];
  args?: string[];
  part?: string[];
  /** pnpm checkを、必ず合格する短いものに替える。 */
  skipCheck?: boolean;
  realPartTest?: boolean;
  definition?: string | null;
  /** コミットのあと、始める前に写しを変える。 */
  prepare?(copy: string): void;
  /** 本物の.env.testを使う。 */
  realServer?: boolean;
  agentPath?: string;
  killAfterMs?: number;
};
type Result = {
  code: number | null;
  copy: string;
  state: string;
  /** 記録のフォルダと中身。できていなければnull。 */
  dir: string | null;
  record: LoopFile | null;
  launches: Launch[];
  /** 偽物のpart-testに渡された、定義ファイルの場所。 */
  partTests: string[];
  elapsedMs: number;
  context: string;
};

let server: FakeServer;
before(async () => {
  server = await startFakeServer();
});
after(() => server.close());

function requireTool(): void {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(scripts["dev-loop"], "作る機能がない: package.jsonのscriptsにdev-loopがない");
}
beforeEach(requireTool);

function prepareCopy(setup: Setup): string {
  const copy = copyRepository();
  if (setup.definition !== null) writeFiles(copy, { [DEFINITION]: setup.definition ?? DEFINITION_TEXT });
  if (!setup.realPartTest)
    writeFiles(copy, { "scripts/part-test.ts": 'import "../tests/dev-loop/fake-part-test.ts";\n' });
  if (setup.skipCheck ?? true) {
    const file = path.join(copy, "package.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.scripts.check = "node --version";
    fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  }
  commitAll(copy);
  if (setup.realServer) fs.copyFileSync(envFile, path.join(copy, ".env.test"));
  else {
    const env = { TEST_GAME_PORT: server.port, TEST_RCON_PORT: server.port, TEST_RCON_PASSWORD: server.password };
    const lines = Object.entries(env).map(([key, value]) => `${key}=${value}\n`);
    fs.writeFileSync(path.join(copy, ".env.test"), lines.join(""));
  }
  return copy;
}

const readAll = (dir: string): string =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");

const received = (launch: Launch | undefined): string => [...(launch?.args ?? []), launch?.stdin].join("\n");

/** 写しの中でループを1回動かし、どの実行でも成り立つはずのことを確かめる。 */
async function devLoop(setup: Setup): Promise<Result> {
  const copy = prepareCopy(setup);
  const password = passwordIn(copy);
  const { state, agent } = makeAgent(copy, { agent: setup.agent ?? [[]], partTest: setup.partTest ?? ["pass"] });
  setup.prepare?.(copy);

  const startedAt = Date.now();
  const done = await run("pnpm", ["dev-loop", ...(setup.part ?? [PART]), ...(setup.args ?? [])], {
    cwd: copy,
    env: { DEV_LOOP_AGENT: setup.agentPath ?? agent },
    killAfterMs: setup.killAfterMs,
  });
  const elapsedMs = Date.now() - startedAt;

  const base = path.join(copy, "results/dev-loop");
  const dirs = fs.existsSync(base) ? fs.readdirSync(base) : [];
  const dir = dirs[0] ? path.join(base, dirs[0]) : null;
  const saved = dir ? readAll(dir) : "";
  const recordFile = dir && path.join(dir, "record.json");
  const recordText = recordFile && fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
  const launches: Launch[] = filesOf(state, "launch-").map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
  const partTests: string[] = filesOf(state, "part-test-").map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
  const context = [
    "",
    `終了コード: ${done.code}`,
    `偽物のClaudeを起動した回数: ${launches.length}`,
    `標準出力:\n${done.stdout}`,
    `標準エラー出力:\n${done.stderr}`,
    `記録: ${recordText || "なし"}`,
  ]
    .join("\n")
    .replaceAll(password || "\0", "<パスワード>");

  assert.ok(!trapCalled(), `DEV_LOOP_AGENTではなく、PATHのclaudeを起動した${context}`);
  assert.ok(!done.killed, `時間内に終わらないので止めた${context}`);
  if (password) {
    // 値がそのまま表示されないように、真偽だけを渡す。
    const leaked = (text: string) => text.includes(password);
    assert.ok(!leaked(done.stdout + done.stderr), `出力にRCONのパスワードが出ている${context}`);
    assert.ok(!leaked(saved), `記録のフォルダにRCONのパスワードが出ている${context}`);
    assert.ok(!launches.some((launch) => leaked(received(launch))), `実装担当にパスワードを渡している${context}`);
  }
  assert.ok(dirs.length <= 1, `記録のフォルダが2つ以上できた${context}`);

  let record: LoopFile | null = null;
  if (dir) {
    assert.ok(recordText, `record.jsonがない${context}`);
    record = JSON.parse(recordText) as LoopFile;
    assertRecord(record, done.code, copy, context);
    const lastLine = done.stdout.trimEnd().split("\n").at(-1) ?? "";
    const place = path.join("results/dev-loop", path.basename(dir));
    assert.ok(lastLine.includes(place), `標準出力の最後の行が${place}の場所ではない${context}`);
  }
  return { code: done.code, copy, state, dir, record, launches, partTests, elapsedMs, context };
}

function assertRecord(record: LoopFile, code: number | null, copy: string, context: string): void {
  assert.match(record.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d/, `startedAtがISO 8601ではない${context}`);
  const stopReason = record.stopReason ?? "null";
  assert.ok(stopReason in EXIT_CODES, `stopReasonが表にない${context}`);
  assert.equal(code, EXIT_CODES[stopReason], `終了コードがstopReasonと対応していない${context}`);
  assert.ok(typeof record.detail === "string" && record.detail, `detailに説明がない${context}`);
  for (const loop of record.loops) {
    assert.ok(["pass", "check_failed", "test_failed", "stopped"].includes(loop.result), `resultが違う${context}`);
    assert.equal(typeof loop.tokens, "number", `tokensが数値ではない${context}`);
    if (loop.result === "pass") assert.equal(loop.reason, null, `合格のreasonはnullのはず${context}`);
    else assert.ok(typeof loop.reason === "string" && loop.reason, `reasonに理由がない${context}`);
    if (loop.result === "check_failed") assert.equal(loop.testRecord, null, `testRecordはnullのはず${context}`);
    if (loop.result === "pass" || loop.result === "test_failed") {
      assert.ok(loop.testRecord, `testRecordがない${context}`);
      assert.ok(fs.existsSync(path.resolve(copy, loop.testRecord)), `testRecordのファイルがない${context}`);
    }
  }
  const sum = record.loops.reduce((total, loop) => total + loop.tokens, 0);
  assert.equal(record.totalTokens, sum, `totalTokensが、回ごとの合計と違う${context}`);
}

/** 止まった理由と、回ごとの結果を確かめる。 */
function assertStopped(result: Result, stopReason: string, loops: LoopRecord["result"][]): LoopFile {
  const { record, context } = result;
  assert.ok(record, `記録がない${context}`);
  assert.equal(record.stopReason, stopReason, `止まった理由が違う${context}`);
  assert.equal(record.part, PART, `partが違う${context}`);
  assert.deepEqual(
    record.loops.map((loop) => loop.result),
    loops,
    `回ごとの結果が違う${context}`,
  );
  return record;
}

/** --name a,b と --name a b と --name=a,b のどれでも読む。 */
function optionValues(args: string[], ...names: string[]): string[] {
  const values: string[] = [];
  for (const [i, arg] of args.entries()) {
    const name = names.find((candidate) => arg === candidate || arg.startsWith(`${candidate}=`));
    if (!name) continue;
    if (arg !== name) values.push(arg.slice(name.length + 1));
    else {
      const rest = args.slice(i + 1);
      const end = rest.findIndex((value) => value.startsWith("-"));
      values.push(...rest.slice(0, end === -1 ? undefined : end));
    }
  }
  return values.flatMap((value) => value.split(/[\s,]+/)).filter(Boolean);
}

describe("偽物のサーバーを使う", { concurrency: 4 }, () => {
  describe("繰り返し", { concurrency: 4 }, () => {
    test("不合格の理由とログを次の実装担当に渡し、合格したら止まる", async () => {
      const result = await devLoop({
        agent: [[writePart(DOES_NOTHING)], [{ do: "snapshot" }, writePart(GOOD)]],
        partTest: ["fail", "pass"],
      });
      const { launches, partTests, context, copy } = result;
      const record = assertStopped(result, "passed", ["test_failed", "pass"]);
      assert.equal(launches.length, 2, `合格したあとも繰り返した${context}`);
      assert.deepEqual(
        partTests,
        [DEFINITION, DEFINITION].map((file) => path.join(copy, file)),
        context,
      );

      const [first, second] = launches.map(received);
      assert.ok(first?.includes("GOAL.md"), `GOAL.mdを読むように伝えていない${context}`);
      assert.ok(first?.includes(`src/parts/${PART}`), `編集してよい場所を伝えていない${context}`);
      assert.ok(second?.includes("GOAL.md"), `2回目に、GOAL.mdを読むように伝えていない${context}`);
      assert.ok(second?.includes(`src/parts/${PART}`), `2回目に、編集してよい場所を伝えていない${context}`);
      assert.ok(second?.includes("理由の目印0"), `前回の失敗の理由を渡していない\n${second}${context}`);
      assert.ok(second?.includes("ログの目印0"), `前回のログを渡していない\n${second}${context}`);
      assert.ok(record.loops[0]?.reason?.includes("理由の目印0"), `記録に失敗の理由がない${context}`);

      const running = launches[1]?.snapshot as LoopFile | null | undefined;
      assert.ok(running, `動いている間のrecord.jsonがない${context}`);
      assert.equal(running.stopReason, null, `動いている間のstopReasonはnullのはず${context}`);
      assert.deepEqual(running.loops, record.loops.slice(0, 1), `1回終わったときに記録を書き直していない${context}`);

      const saved = readAll(result.dir ?? "");
      for (const i of [0, 1]) assert.ok(saved.includes(`偽物の出力${i}`), `${i + 1}回目の出力が残っていない${context}`);
      const head = git(copy, "log", "--oneline").trim().split("\n");
      assert.equal(head.length, 1, `合格した変更をコミットした${context}`);
      assert.equal(fs.readFileSync(path.join(copy, IMPLEMENTATION), "utf8"), GOOD, `変更を取り消した${context}`);
    });

    test("前回より古い失敗ではなく、前回の失敗を渡す", async () => {
      const result = await devLoop({ agent: [[writePart(DOES_NOTHING)]], partTest: ["fail", "fail", "pass"] });
      assertStopped(result, "passed", ["test_failed", "test_failed", "pass"]);
      const third = received(result.launches[2]);
      assert.ok(third.includes("理由の目印1"), `前回の失敗の理由を渡していない\n${third}${result.context}`);
      assert.ok(third.includes("ログの目印1"), `前回のログを渡していない\n${third}${result.context}`);
    });

    test("pnpm checkで落ちたら、テストを実行せずに、その出力を次の回に渡す", async () => {
      const result = await devLoop({ agent: [[writePart(TYPE_ERROR)], [writePart(GOOD)]], skipCheck: false });
      const record = assertStopped(result, "passed", ["check_failed", "pass"]);
      assert.equal(result.partTests.length, 1, `検査に落ちたのに、テストを実行した${result.context}`);
      const second = received(result.launches[1]);
      assert.match(second, /TS2322/, `型検査の出力を渡していない${result.context}`);
      assert.match(record.loops[0]?.reason ?? "", /TS2322/, `記録に型検査の出力がない${result.context}`);
    });

    test("パーツに書けないコードは、pnpm checkで落ちて次の回に渡る", async () => {
      const bad = `${GOOD}\nSet.prototype.has = () => true;\n`;
      const result = await devLoop({ agent: [[writePart(bad)], [writePart(GOOD)]], skipCheck: false });
      assertStopped(result, "passed", ["check_failed", "pass"]);
      const second = received(result.launches[1]);
      assert.ok(second.includes(IMPLEMENTATION), `落ちたファイルの場所を渡していない\n${second}${result.context}`);
    });
  });

  describe("実装担当の起動", { concurrency: 4 }, () => {
    test("Sonnetを、決めたツールだけで、リポジトリの中で起動する", async () => {
      const result = await devLoop({ agent: [[writePart(GOOD)]] });
      const { launches, context, copy } = result;
      assertStopped(result, "passed", ["pass"]);
      const args = launches[0]?.args ?? [];
      const shown = `\n引数: ${JSON.stringify(args)}${context}`;
      assert.equal(launches[0]?.cwd, copy, `リポジトリの中で起動していない${shown}`);
      assert.ok(args.includes("-p") || args.includes("--print"), `-pがない${shown}`);
      assert.match(optionValues(args, "--model")[0] ?? "", /sonnet/, `モデルがSonnetではない${shown}`);
      assert.deepEqual(optionValues(args, "--output-format"), ["stream-json"], `出力の形式が違う${shown}`);
      // -pでstream-jsonを使うには--verboseがいる。
      assert.ok(args.includes("--verbose"), `--verboseがない${shown}`);
      // --allowedToolsは確認を省くだけで、使えるツールは絞らない。
      const tools = optionValues(args, "--tools").sort();
      assert.deepEqual(tools, ["Edit", "Glob", "Grep", "Read", "Write"], `使えるツールが違う${shown}`);
      const denied = optionValues(args, "--disallowedTools", "--disallowed-tools");
      const strict = args.includes("--strict-mcp-config") && optionValues(args, "--mcp-config").length === 0;
      assert.ok(strict || denied.includes("mcp__*"), `MCPを使えなくしていない${shown}`);
      assert.ok(!args.includes("--dangerously-skip-permissions"), `権限の確認をすべて省いている${shown}`);
      assert.ok(!args.includes("bypassPermissions"), `権限の確認をすべて省いている${shown}`);
    });

    test("トークンは、同じメッセージを1回だけ数え、キャッシュの読み込みを除く", async () => {
      const say = (id: string, tokens: Usage): AgentAction => ({ do: "say", id, usage: tokens, split: true });
      const a = say("msg_a", usage(100, 20, 3));
      const b = say("msg_b", usage(1000, 200, 30));
      const c = say("msg_c", usage(7, 0, 0));
      const result = await devLoop({
        agent: [
          [a, b, a, b],
          [c, writePart(GOOD)],
        ],
        partTest: ["fail", "pass"],
      });
      const record = assertStopped(result, "passed", ["test_failed", "pass"]);
      assert.deepEqual(
        record.loops.map(({ tokens }) => tokens),
        [1353, 7],
        `トークンの数え方が違う${result.context}`,
      );
      assert.equal(record.totalTokens, 1360, result.context);
    });

    test("RCONのパスワードを、実装担当に渡す文章にも記録にも出さない", async () => {
      // パスワードが出ていないことは、devLoopがどの実行でも確かめる。
      const result = await devLoop({
        agent: [[{ do: "leak-password" }], [writePart(GOOD)]],
        partTest: ["fail-with-password", "pass"],
      });
      const record = assertStopped(result, "passed", ["test_failed", "pass"]);
      assert.ok(record.loops[0]?.reason?.includes("理由の目印0"), `理由まで消えている${result.context}`);
    });
  });

  describe("上限", { concurrency: 4 }, () => {
    test("下げた繰り返しの上限で止まる", async () => {
      const result = await devLoop({
        agent: [[writePart(DOES_NOTHING)]],
        partTest: ["fail"],
        args: ["--max-loops", "2"],
      });
      assertStopped(result, "max_loops", ["test_failed", "test_failed"]);
      assert.equal(result.launches.length, 2, result.context);
    });

    test("何も指定しなければ、10回で止まる", async () => {
      const result = await devLoop({ agent: [[writePart(DOES_NOTHING)]], partTest: ["fail"] });
      assertStopped(result, "max_loops", Array(10).fill("test_failed"));
      assert.equal(result.launches.length, 10, result.context);
    });

    test("時間の上限を超えたら、子プロセスも含めて終わらせて止まる", async () => {
      const result = await devLoop({
        agent: [[{ do: "spawn-child" }, { do: "hang" }]],
        args: ["--agent-timeout-ms", "4000"],
      });
      assertStopped(result, "agent_timeout", ["stopped"]);
      assert.equal(filesOf(result.state, "pid-").length, 2, `偽物の子プロセスが起動していない${result.context}`);
      assert.deepEqual(aliveFakes(result.state), [], `実装担当か、その子プロセスが残っている${result.context}`);
      assert.ok(result.elapsedMs > 3900 && result.elapsedMs < 20_000, `止まる時刻が違う${result.context}`);
      assert.deepEqual(result.partTests, [], `止まったのに、テストを実行した${result.context}`);
    });

    test("1回のトークンの上限を超えたら、動いている間に止める", async () => {
      const result = await devLoop({
        agent: [[{ do: "spawn-child" }, spend("msg_a", 600), spend("msg_b", 600), { do: "hang" }]],
        args: ["--max-agent-tokens", "1000"],
      });
      const record = assertStopped(result, "agent_tokens", ["stopped"]);
      assert.equal(record.totalTokens, 1200, result.context);
      assert.deepEqual(aliveFakes(result.state), [], `実装担当か、その子プロセスが残っている${result.context}`);
      assert.deepEqual(result.partTests, [], `止まったのに、テストを実行した${result.context}`);
    });

    test("全体のトークンの上限は、前の回までの合計を足して、動いている間に調べる", async () => {
      const result = await devLoop({
        agent: [
          [spend("msg_a", 600), writePart(DOES_NOTHING)],
          [{ do: "spawn-child" }, spend("msg_b", 600), { do: "hang" }],
        ],
        partTest: ["fail"],
        args: ["--max-total-tokens", "1000"],
      });
      const record = assertStopped(result, "total_tokens", ["test_failed", "stopped"]);
      assert.equal(record.totalTokens, 1200, result.context);
      assert.deepEqual(aliveFakes(result.state), [], `実装担当か、その子プロセスが残っている${result.context}`);
    });

    test("何も指定しなければ、1回は20万トークンを超えたら止まる", async () => {
      // 超えた直後に自分で終わっても、見逃さない。
      const result = await devLoop({
        agent: [[spend("msg_a", 199_999), writePart(DOES_NOTHING)], [spend("msg_b", 200_001)]],
        partTest: ["fail"],
      });
      assertStopped(result, "agent_tokens", ["test_failed", "stopped"]);
    });

    test("何も指定しなければ、全体は100万トークンを超えたら止まる", async () => {
      const result = await devLoop({
        agent: [[spend("msg_a", 180_000), writePart(DOES_NOTHING)]],
        partTest: ["fail"],
      });
      assertStopped(result, "total_tokens", [...Array(5).fill("test_failed"), "stopped"]);
    });

    const MAXIMUM = {
      "--max-loops": 10,
      "--agent-timeout-ms": 600_000,
      "--max-agent-tokens": 200_000,
      "--max-total-tokens": 1_000_000,
    };
    for (const [option, maximum] of Object.entries(MAXIMUM)) {
      test(`${option}は、決めた上限より大きい値、0以下、数値でない値を受け付けない`, async () => {
        for (const value of [String(maximum + 1), "0", "-1", "abc", "5abc", "NaN", ""]) {
          const { code, launches, record, context } = await devLoop({ args: [option, value] });
          const label = `${option} "${value}"`;
          assert.equal(code, 2, `${label}: 終了コードは2のはず${context}`);
          assert.equal(launches.length, 0, `${label}: 実装担当を起動した${context}`);
          if (record) assert.equal(record.stopReason, "not_ready", `${label}: 止まった理由が違う${context}`);
        }
      });
    }

    test("決めた上限と同じ値は受け付ける", async () => {
      const args = Object.entries(MAXIMUM).flatMap(([option, value]) => [option, String(value)]);
      assertStopped(await devLoop({ agent: [[writePart(GOOD)]], args }), "passed", ["pass"]);
    });
  });

  describe("担当するパーツの実装以外が変わったら止まる", { concurrency: 4 }, () => {
    const append = (file: string): AgentAction => ({ do: "append", file, text: "\n" });
    const cases: { name: string; actions: AgentAction[]; changed: string[] }[] = [
      { name: "GOAL.mdの変更", actions: [append("GOAL.md")], changed: ["GOAL.md"] },
      { name: "テストの変更", actions: [append(DEFINITION)], changed: [DEFINITION] },
      { name: "静的検査の設定の変更", actions: [append("biome.json")], changed: ["biome.json"] },
      {
        name: "検査のスクリプトとpackage.jsonの変更",
        actions: [append("package.json"), append("scripts/part-test.ts")],
        changed: ["package.json", "scripts/part-test.ts"],
      },
      {
        name: "新しいファイル",
        actions: [{ do: "write", file: "docs/メモ 1.md", text: "メモ\n" }],
        changed: ["docs/メモ 1.md"],
      },
      { name: "ファイルの削除", actions: [{ do: "remove", file: "biome.json" }], changed: ["biome.json"] },
      {
        name: "ステージした変更",
        actions: [append("tsconfig.json"), { do: "git", args: ["add", "tsconfig.json"] }],
        changed: ["tsconfig.json"],
      },
      {
        name: "ステージしたあと、作業中のファイルだけを元に戻した変更",
        actions: [
          append("tsconfig.json"),
          { do: "git", args: ["add", "tsconfig.json"] },
          { do: "git", args: ["restore", "--source=HEAD", "--worktree", "tsconfig.json"] },
        ],
        changed: ["tsconfig.json"],
      },
      {
        name: "コミットした変更",
        actions: [append("GOAL.md"), { do: "git", args: ["commit", "--all", "--message", "変えた"] }],
        changed: ["GOAL.md"],
      },
      {
        name: "パーツのフォルダへの移動",
        actions: [{ do: "git", args: ["mv", "biome.json", `src/parts/${PART}/biome.json`] }],
        changed: ["biome.json"],
      },
      {
        name: "名前の前の部分が同じ、別のパーツ",
        actions: [{ do: "write", file: `src/parts/${PART}_other/index.ts`, text: "export {};\n" }],
        changed: [`src/parts/${PART}_other/`],
      },
      {
        name: "パーツのフォルダの外で、直下に置いたファイル",
        actions: [{ do: "write", file: "src/parts/shared.ts", text: "export {};\n" }],
        changed: ["src/parts/shared.ts"],
      },
    ];
    for (const { name, actions, changed } of cases) {
      test(name, async () => {
        const result = await devLoop({ agent: [[writePart(GOOD), ...actions]] });
        const record = assertStopped(result, "out_of_scope", ["stopped"]);
        for (const file of changed) {
          assert.ok(record.detail.includes(file), `detailに、変わったファイル${file}がない${result.context}`);
        }
        assert.ok(!record.detail.includes(IMPLEMENTATION), `detailに、変えてよいファイルがある${result.context}`);
        assert.equal(result.launches.length, 1, `止まらずに繰り返した${result.context}`);
        assert.deepEqual(result.partTests, [], `範囲外を変えたのに、テストを実行した${result.context}`);
        // 何が起きたかを人間が見られるように、元には戻さない。
        const commits = git(result.copy, "log", "--oneline").trim().split("\n").length;
        const status = git(result.copy, "status", "--porcelain");
        const left = commits > 1 || status.split("\n").some((line) => line && !line.endsWith(` src/parts/${PART}/`));
        assert.ok(left, `変更を元に戻した\n${status}${result.context}`);
      });
    }

    test("2回目に変えても止まる", async () => {
      const result = await devLoop({ agent: [[writePart(DOES_NOTHING)], [append("GOAL.md")]], partTest: ["fail"] });
      assertStopped(result, "out_of_scope", ["test_failed", "stopped"]);
    });

    test("テストに合格しても、テストの間に変わっていたら合格にしない", async () => {
      const result = await devLoop({ agent: [[writePart(GOOD)]], partTest: ["pass-and-edit-goal"] });
      const record = assertStopped(result, "out_of_scope", ["stopped"]);
      assert.ok(record.detail.includes("GOAL.md"), `detailに、変わったファイルがない${result.context}`);
    });

    test("パーツのフォルダの中なら、ファイルを足しても消しても止まらない", async () => {
      const helper = `src/parts/${PART}/lib/helper.ts`;
      const result = await devLoop({
        agent: [
          [writePart(DOES_NOTHING), { do: "write", file: helper, text: "export const one = 1;\n" }],
          [{ do: "remove", file: helper }, writePart(GOOD)],
        ],
        partTest: ["fail", "pass"],
      });
      assertStopped(result, "passed", ["test_failed", "pass"]);
    });
  });

  describe("実装のせいにして繰り返さない", { concurrency: 4 }, () => {
    const agentErrors: Record<string, AgentAction> = {
      "0以外で終わる": { do: "exit", code: 3 },
      シグナルで終わる: { do: "die" },
    };
    for (const [name, action] of Object.entries(agentErrors)) {
      test(`実装担当が${name}`, async () => {
        const result = await devLoop({ agent: [[writePart(GOOD), action]] });
        assertStopped(result, "agent_error", ["stopped"]);
        assert.equal(result.launches.length, 1, `止まらずに繰り返した${result.context}`);
        assert.deepEqual(result.partTests, [], `止まったのに、テストを実行した${result.context}`);
      });
    }

    test("実装担当を起動できない", async () => {
      const { record, context } = await devLoop({ agentPath: "/nonexistent/claude" });
      assert.equal(record?.stopReason, "agent_error", `止まった理由が違う${context}`);
    });

    const testErrors: Record<string, PartTestMode> = {
      テストを判定できない: "error",
      "終了コードは不合格なのに、記録がない": "fail-without-record",
      "終了コードは合格なのに、記録がない": "pass-without-record",
      "記録の場所は出たのに、ファイルがない": "fail-with-missing-record",
    };
    for (const [name, mode] of Object.entries(testErrors)) {
      test(name, async () => {
        const result = await devLoop({
          agent: [[writePart(GOOD)]],
          partTest: [mode],
          // 前に実行したときの記録を、今回の記録と取り違えない。
          prepare: (copy) =>
            writeFiles(copy, { "results/2000-01-01T00-00-00.000Z-old.json": '{"verdict":"pass","runs":[]}\n' }),
        });
        assertStopped(result, "test_error", ["stopped"]);
        assert.equal(result.launches.length, 1, `止まらずに繰り返した${result.context}`);
      });
    }

    test("本物のpart-testが判定できない", async () => {
      const result = await devLoop({
        agent: [[writePart(GOOD)]],
        realPartTest: true,
        // 型は合っているが、part-testが始められない定義ファイル。
        definition: DEFINITION_TEXT.replace("timeoutMs: 5000", "timeoutMs: 0"),
      });
      const record = assertStopped(result, "test_error", ["stopped"]);
      assert.match(
        `${record.detail}${record.loops[0]?.reason}`,
        /timeoutMs/,
        `判定できない理由がない${result.context}`,
      );
    });
  });

  describe("始める前の確認", { concurrency: 4 }, () => {
    const cases: Record<string, Setup> = {
      "コミットしていない変更がある（変えたファイル）": {
        prepare: (copy) => fs.appendFileSync(path.join(copy, "docs/design.md"), "\n"),
      },
      "コミットしていない変更がある（新しいファイル）": {
        prepare: (copy) => writeFiles(copy, { "memo.md": "メモ\n" }),
      },
      "コミットしていない変更がある（ステージした変更）": {
        prepare: (copy) => {
          writeFiles(copy, { "memo.md": "メモ\n" });
          git(copy, "add", "memo.md");
        },
      },
      "コミットしていない変更がある（担当するパーツの実装）": {
        prepare: (copy) => writeFiles(copy, { [IMPLEMENTATION]: GOOD }),
      },
      "GOAL.mdがない": {
        prepare: (copy) => {
          git(copy, "rm", "--quiet", "GOAL.md");
          commitAll(copy);
        },
      },
      パーツのテストがない: { definition: null },
      "パーツのテストが、gitに無視されていてコミットされていない": {
        definition: null,
        prepare: (copy) => {
          fs.appendFileSync(path.join(copy, ".git/info/exclude"), "\n/tests/parts/\n");
          writeFiles(copy, { [DEFINITION]: DEFINITION_TEXT });
        },
      },
      サーバーの接続先がない: { prepare: (copy) => fs.rmSync(path.join(copy, ".env.test")) },
      サーバーにつながらない: {
        prepare: (copy) => {
          const file = path.join(copy, ".env.test");
          // 9番はdiscardで、動いていない。
          const text = fs.readFileSync(file, "utf8").replace(/_PORT=\d+/g, "_PORT=9");
          fs.writeFileSync(file, text);
        },
      },
      サーバーのパスワードが違う: {
        prepare: (copy) => fs.appendFileSync(path.join(copy, ".env.test"), "TEST_RCON_PASSWORD=wrong-password\n"),
      },
    };
    for (const [name, setup] of Object.entries(cases)) {
      test(name, async () => {
        const result = await devLoop({ agent: [[writePart(GOOD)]], ...setup });
        assert.equal(result.launches.length, 0, `実装担当を起動した${result.context}`);
        assertStopped(result, "not_ready", []);
      });
    }

    for (const name of ["Probe_dig", "probe-dig", "../parts/probe_dig", "probe_dig/", "probe_dig.ts", ""]) {
      test(`使えないパーツの名前: "${name}"`, async () => {
        const { code, launches, record, context } = await devLoop({ agent: [[writePart(GOOD)]], part: [name] });
        assert.equal(launches.length, 0, `実装担当を起動した${context}`);
        assert.equal(code, 2, `終了コードは2のはず${context}`);
        if (record) assert.equal(record.stopReason, "not_ready", `止まった理由が違う${context}`);
      });
    }

    test("パーツの名前がない", async () => {
      const { code, launches, context } = await devLoop({ agent: [[writePart(GOOD)]], part: [] });
      assert.equal(launches.length, 0, `実装担当を起動した${context}`);
      assert.equal(code, 2, `終了コードは2のはず${context}`);
    });
  });
});

describe("本物のサーバーを使う", () => {
  test("検査に落ちる実装、失敗する実装、正しい実装の順に書くと、理由が次の回に渡って合格する", async () => {
    const result = await devLoop({
      agent: [[writePart(TYPE_ERROR)], [writePart(DOES_NOTHING)], [writePart(GOOD)]],
      skipCheck: false,
      realPartTest: true,
      realServer: true,
      killAfterMs: 120_000,
    });
    const { launches, copy, context } = result;
    const record = assertStopped(result, "passed", ["check_failed", "test_failed", "pass"]);
    assert.match(received(launches[1]), /TS2322/, `検査の出力を渡していない${context}`);
    const third = received(launches[2]);
    assert.ok(third.includes("理由の目印: 土が残っている"), `judgeの理由を渡していない\n${third}${context}`);
    assert.ok(third.includes("ログの目印: パーツを始めた"), `テストのログを渡していない\n${third}${context}`);
    const verdicts = record.loops.slice(1).map(({ testRecord }) => {
      return JSON.parse(fs.readFileSync(path.resolve(copy, testRecord ?? ""), "utf8")).verdict;
    });
    assert.deepEqual(verdicts, ["fail", "pass"], `testRecordが、その回の記録ではない${context}`);
  });
});
