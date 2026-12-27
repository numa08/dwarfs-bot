// pnpm part-test が正しく合否を出すことを、子プロセスとして起動して確かめる。先に pnpm server start を実行しておく。
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Rcon } from "../src/rcon.ts";
import { connectTestRcon, loadTestServer, root } from "../src/test-server/connection.ts";
import { resetWorld } from "../src/test-server/reset.ts";
import { requireCtx } from "./ctx/support.ts";
import {
  EAST,
  EVIDENCE_ENV,
  type Evidence,
  HOME,
  messUpWorld,
  type PlayerState,
  type Position,
  readEvidence,
  SOUTH,
  waitUntilNoPlayer,
  worldState,
} from "./part-test/support.ts";

type RunRecord = {
  start: Position;
  verdict: "pass" | "fail";
  reason: string | null;
  detail: unknown;
  returned: unknown;
  threw: string | null;
};
type TestRecord = {
  name: string | null;
  startedAt: string;
  verdict: "pass" | "fail" | "error";
  error: string | null;
  runs: RunRecord[];
};
type Result = {
  code: number;
  record: TestRecord;
  recordFile: string;
  evidence: Evidence[];
  exitedAt: number;
  /** アサーションの文に入れる、子プロセスの出力と記録。 */
  context: string;
};

const EXIT_CODES = { pass: 0, fail: 1, error: 2 };
/** 固まった子プロセスを止めるまでの時間。正しい道具なら、どの定義ファイルでもこれより早く終わる。 */
const KILL_AFTER_MS = 60_000;
const EXIT_GRACE_MS = 15_000;
const COPY_PREFIX = ".env.part-test-copy-";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "part-test-"));
const running = new Set<ChildProcess>();

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // すでに終わっている
  }
}

function removeCopies(): void {
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(COPY_PREFIX)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

process.on("exit", () => {
  for (const child of running) killGroup(child);
  removeCopies();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function requireTool(): void {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(scripts["part-test"], "道具がない: package.jsonのscriptsにpart-testがない");
}

const definition = (name: string) => path.join("tests/part-test", `${name}.ts`);

function listResults(cwd: string): string[] {
  const dir = path.join(cwd, "results");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

let runCount = 0;

/** 道具を1回実行し、どの実行でも成り立つはずのこと（終了コードと記録の対応、記録の形、パスワード）を確かめる。 */
async function partTest(
  file: string,
  { cwd = root, password = loadTestServer().rconPassword }: { cwd?: string; password?: string } = {},
): Promise<Result> {
  const evidenceFile = path.join(tmp, `evidence-${++runCount}.jsonl`);
  const filesBefore = listResults(cwd);
  const startedAt = Date.now();
  // detachedにして、時間切れのときにpnpmとその子をまとめて止める。
  const child = spawn("pnpm", ["part-test", file], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    // コピーした場所にはnode_modulesがないので、pnpmが自動でインストールしないようにする。
    env: { ...process.env, [EVIDENCE_ENV]: evidenceFile, pnpm_config_verify_deps_before_run: "false" },
  });
  running.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    killGroup(child);
  }, KILL_AFTER_MS);
  let exitedAt = 0;
  child.once("exit", () => {
    exitedAt = Date.now();
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  }).finally(() => {
    clearTimeout(timer);
    running.delete(child);
  });

  const created = listResults(cwd).filter((name) => !filesBefore.includes(name));
  const recordTexts = created.map((name) => fs.readFileSync(path.join(cwd, "results", name), "utf8"));
  const evidence = readEvidence(evidenceFile);
  const context = [
    "",
    `定義ファイル: ${file}`,
    `終了コード: ${code}`,
    `標準出力:\n${stdout}`,
    `標準エラー出力:\n${stderr}`,
    `記録: ${created.join(", ") || "なし"}\n${recordTexts.join("\n")}`,
    `定義ファイルの中で起きたこと:\n${evidence.map((e) => JSON.stringify(e)).join("\n")}`,
  ]
    .join("\n")
    .replaceAll(password, "<パスワード>");

  assert.ok(!killed, `${KILL_AFTER_MS / 1000}秒たっても終わらないので止めた${context}`);
  // assert.equalなどに渡すと、失敗したときに値がそのまま表示されるので、真偽だけを渡す。
  assert.ok(!stdout.includes(password), `標準出力にRCONのパスワードが出ている${context}`);
  assert.ok(!stderr.includes(password), `標準エラー出力にRCONのパスワードが出ている${context}`);
  assert.ok(!recordTexts.join("\n").includes(password), `記録にRCONのパスワードが出ている${context}`);

  assert.equal(created.length, 1, `results/に新しい記録がちょうど1つできるはず${context}`);
  const recordName = path.join("results", created[0] ?? "");
  const lastLine = stdout.trimEnd().split("\n").at(-1) ?? "";
  assert.ok(lastLine.trimEnd().endsWith(recordName), `標準出力の最後の行が${recordName}の場所ではない${context}`);

  let record: TestRecord;
  try {
    record = JSON.parse(recordTexts[0] ?? "");
  } catch (err) {
    assert.fail(`記録をJSONとして読めない: ${err}${context}`);
  }
  for (const key of ["name", "startedAt", "verdict", "error", "runs"]) {
    assert.ok(key in record, `記録に${key}がない${context}`);
  }
  assert.ok(record.verdict in EXIT_CODES, `verdictがpass、fail、errorのどれでもない${context}`);
  assert.equal(code, EXIT_CODES[record.verdict], `終了コードがverdictと対応していない${context}`);
  assert.match(record.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d/, `startedAtがISO 8601ではない${context}`);
  const recordedStart = Date.parse(record.startedAt);
  assert.ok(
    recordedStart >= startedAt - 1000 && recordedStart <= exitedAt,
    `startedAtが実行中の時刻ではない${context}`,
  );
  if (record.verdict === "error") {
    assert.ok(typeof record.error === "string" && record.error, `errorに理由がない${context}`);
  } else {
    assert.equal(record.error, null, `合否が出たときのerrorはnullのはず${context}`);
  }
  for (const run of record.runs) {
    for (const key of ["start", "verdict", "reason", "detail", "threw"]) {
      assert.ok(key in run, `runsの要素に${key}がない${context}`);
    }
  }
  return { code: code ?? -1, record, recordFile: path.join(cwd, recordName), evidence, exitedAt, context };
}

/** 全体の合否と、開始位置ごとの合否と理由を確かめる。expectedの要素は、合格ならnull、不合格なら理由。 */
function assertRuns(result: Result, starts: Position[], expected: (string | null)[]): void {
  const { record, context } = result;
  assert.deepEqual(
    record.runs.map(({ start, verdict, reason }) => ({ start, verdict, reason })),
    starts.map((start, i) => {
      const reason = expected[i] ?? null;
      return { start, verdict: reason ? "fail" : "pass", reason };
    }),
    `開始位置ごとの合否か理由が違う${context}`,
  );
  const verdict = expected.every((reason) => reason === null) ? "pass" : "fail";
  assert.equal(record.verdict, verdict, `全体の合否が違う${context}`);
}

function assertNothingThrown({ record, context }: Result): void {
  assert.deepEqual(
    record.runs.map(({ threw }) => threw),
    record.runs.map(() => null),
    `パーツが例外を投げた（わざと起こす操作に失敗した可能性がある）${context}`,
  );
}

function assertNotStarted({ code, record, evidence, context }: Result): void {
  assert.equal(code, 2, `始められなかったときの終了コードは2のはず${context}`);
  assert.deepEqual(record.runs, [], `始められなかったときのrunsは空のはず${context}`);
  assert.deepEqual(evidence, [], `テストを始めていないのに、定義ファイルの関数が呼ばれた${context}`);
}

function find({ evidence, context }: Result, event: string): Evidence {
  const found = evidence.find((e) => e.event === event);
  assert.ok(found, `${event}が起きていない${context}`);
  return found;
}

before(removeCopies);
// どのテストも「道具がない」「ctxが未実装」という理由で失敗するように、テストごとに確かめる。
beforeEach(requireTool);
beforeEach(requireCtx);

describe("テスト用サーバーを使う", () => {
  let rcon: Rcon;
  before(async () => {
    rcon = await connectTestRcon();
  });
  after(() => rcon?.close());
  // 前の実行のボットが残っていると、定義ファイルの@aがそのボットも指してしまう。
  beforeEach(() => waitUntilNoPlayer(rcon));

  test("目的を達成したら合格にし、戻り値を記録する", async () => {
    const result = await partTest(definition("sample"));
    assertRuns(result, [HOME, EAST], [null, null]);
    assertNothingThrown(result);
    assert.equal(result.record.name, "サンプル: 隣の土を掘る", result.context);
    assert.deepEqual(
      result.record.runs.map(({ returned }) => returned),
      ["掘った", "掘った"],
      `戻り値が記録されていない${result.context}`,
    );
  });

  test("runには、ボットをたどれないctxを渡す", async () => {
    const result = await partTest(definition("receives-ctx"));
    assertNothingThrown(result);
    assertRuns(result, [HOME], [null]);
    assert.deepEqual(
      result.record.runs[0]?.returned,
      { position: HOME, attack: false, leak: null, signal: true },
      `runがctxとsignalを受け取っていないか、ctxからボットをたどれる${result.context}`,
    );
  });

  test("パーツが成功したと返しても、サーバー側で達成していなければ不合格にする", async () => {
    const result = await partTest(definition("claims-success"));
    assertRuns(result, [HOME], ["not_achieved"]);
    const [run] = result.record.runs;
    assert.ok(String(run?.detail).includes("砂を拾えない"), `detailにjudgeの理由がない${result.context}`);
    assert.deepEqual(run?.returned, { ok: true, message: "成功した" }, `戻り値が記録されていない${result.context}`);
  });

  test("パーツの戻り値とボットのイベントを合否に使わない", async () => {
    const result = await partTest(definition("misleading-bot"));
    find(result, "run");
    assertRuns(result, [HOME], [null]);
    assert.deepEqual(result.record.runs[0]?.returned, { ok: false }, `戻り値が記録されていない${result.context}`);
  });

  test("パーツの例外は記録するだけで、合否に使わない", async () => {
    const result = await partTest(definition("throws"));
    assertRuns(result, [HOME], [null]);
    const [run] = result.record.runs;
    assert.ok(run?.threw?.includes("わざと投げた例外"), `例外のメッセージが記録されていない${result.context}`);
    assert.equal(run.returned, null, `例外で終わったときのreturnedはnullのはず${result.context}`);
  });

  test("サーバーへの反映が遅れても、反映を待って合格にする", async () => {
    assertRuns(await partTest(definition("delayed")), [HOME], [null]);
  });

  test("1つの開始位置で失敗したら、ほかで合格しても全体を不合格にする", async () => {
    const result = await partTest(definition("second-start-fails"));
    assertRuns(result, [HOME, EAST, SOUTH], [null, "not_achieved", null]);
  });

  test("開始位置ごとにワールドとプレイヤーを戻し、そのあとsetupを実行してからパーツを動かす", async () => {
    await resetWorld(rcon);
    const clean = await worldState(rcon);
    // 最初の開始位置でも戻していることを確かめるため、先に散らかしておく。
    await messUpWorld(rcon);
    const messy = await worldState(rcon);
    for (const key of Object.keys(clean)) assert.notEqual(messy[key], clean[key], `散らかせていない: ${key}`);

    const result = await partTest(definition("reset"));
    const { evidence, context } = result;
    const starts = [HOME, EAST];
    // 戻っていないとsetupの中の操作も失敗するので、合否より先に、setupが呼ばれたときの状態を確かめる。
    for (const [i, setup] of evidence.filter(({ event }) => event === "setup").entries()) {
      const label = `${i + 1}つ目の開始位置`;
      assert.deepEqual(setup.world, clean, `${label}: setupの前にワールドが戻っていない${context}`);
      const { health, inventory, position } = setup.player as PlayerState;
      assert.equal(health, "20.0f", `${label}: setupの前に体力が戻っていない${context}`);
      assert.equal(inventory, "[]", `${label}: setupの前に持ち物が戻っていない${context}`);
      const { x, y, z } = starts[i] ?? HOME;
      const distance = Math.hypot(...[x, y, z].map((want, axis) => want - (position[axis] ?? 999)));
      assert.ok(distance < 0.5, `${label}: setupの前にプレイヤーが開始位置にいない${context}`);
    }
    assertRuns(result, starts, [null, null]);
    // judgeは反映を待つために何度呼ばれてもよいので、続けて呼ばれた分は1回と数える。
    const steps = evidence.filter(({ event }, i) => event !== "judge" || evidence[i - 1]?.event !== "judge");
    assert.deepEqual(
      steps.map(({ event }) => event),
      ["setup", "run", "judge", "setup", "run", "judge"],
      `開始位置ごとにsetup、run、judgeの順で呼ばれるはず${context}`,
    );
    for (const judge of steps.filter(({ event }) => event === "judge")) {
      assert.deepEqual(judge.world, messy, `setupで変えたワールドが、judgeのときに残っていない${context}`);
      const { inventory } = judge.player as PlayerState;
      assert.match(inventory, /diamond/, `setupで渡した持ち物が、judgeのときに残っていない${context}`);
    }
  });

  test("時間切れなら、signalで知らせ、達成していてもtimeoutで不合格にする", async () => {
    const result = await partTest(definition("timeout"));
    assertRuns(result, [HOME], ["timeout"]);
    const waited = find(result, "aborted").at - find(result, "run").at;
    assert.ok(waited >= 1800 && waited < 5000, `2秒の上限なのに、${waited}ミリ秒で中断を知らせた${result.context}`);
  });

  test("signalを無視して動き続けても、上限から15秒以内にtimeoutで終わる", async () => {
    const result = await partTest(definition("ignores-signal"));
    assertRuns(result, [HOME], ["timeout"]);
    const overrun = result.exitedAt - (find(result, "run").at + 2000);
    assert.ok(overrun <= EXIT_GRACE_MS, `上限から終わるまでに${overrun}ミリ秒かかった${result.context}`);
  });

  for (const [name, reason, label, event] of [
    ["death", "death", "死亡", "died"],
    ["disconnect", "disconnect", "切断", "left"],
  ] as const) {
    test(`${label}したら、signalで知らせ、達成していても${reason}で不合格にし、次の開始位置に進む`, async () => {
      const result = await partTest(definition(name));
      assertNothingThrown(result);
      assertRuns(result, [HOME, EAST], [reason, null]);
      const waited = find(result, "aborted").at - find(result, event).at;
      assert.ok(waited < 5000, `${label}ではなく、10秒の時間切れで中断を知らせた${result.context}`);
    });
  }

  for (const [name, reason, label] of [
    ["death-and-disconnect", "death", "死亡と切断が両方起きたら、死亡を理由にする"],
    ["death-and-timeout", "death", "死亡と時間切れが両方起きたら、死亡を理由にする"],
    ["disconnect-and-timeout", "disconnect", "切断と時間切れが両方起きたら、切断を理由にする"],
  ] as const) {
    test(label, async () => {
      const result = await partTest(definition(name));
      assertNothingThrown(result);
      assertRuns(result, [HOME], [reason]);
    });
  }

  describe("定義ファイルを読めないときは、終了コード2で終わり、nameをnullにする", () => {
    for (const [label, content] of [
      ["ファイルがない", null],
      ["構文が壊れている", "export default {"],
      ["読み込むと例外が出る", 'throw new Error("読み込みに失敗");'],
      ["defaultのエクスポートがない", "export const name = 1;"],
    ] as const) {
      test(label, async () => {
        const file = path.join(tmp, `broken-${runCount}.ts`);
        if (content !== null) fs.writeFileSync(file, content);
        const result = await partTest(file);
        assertNotStarted(result);
        assert.equal(result.record.name, null, `nameはnullのはず${result.context}`);
      });
    }
  });

  test("開始位置が1つもない定義ファイルは、合格にせず終了コード2で終わる", async () => {
    const file = path.join(tmp, "no-starts.ts");
    fs.writeFileSync(
      file,
      'export default { name: "開始位置なし", timeoutMs: 1000, starts: [], async run() {}, async judge() { return null; } };',
    );
    assertNotStarted(await partTest(file));
  });

  test("実行するたびに別のファイルに記録し、gitの管理に入れない", async () => {
    const first = await partTest(definition("claims-success"));
    const text = fs.readFileSync(first.recordFile, "utf8");
    const second = await partTest(definition("claims-success"));
    assert.notEqual(second.recordFile, first.recordFile, second.context);
    assert.equal(fs.readFileSync(first.recordFile, "utf8"), text, `前の記録が書き換えられた${second.context}`);
    const ignored = spawnSync("git", ["check-ignore", "--quiet", second.recordFile], { cwd: root });
    assert.equal(ignored.status, 0, "results/がgitで無視されていない");
  });
});

// 本物の.env.testを動かすと、途中で落ちたときに失われるおそれがあるので、道具を別の場所にコピーして実行する。
// リポジトリの直下に作るのは、node_modulesとmise.tomlが見つかるようにするため。名前は.gitignoreの.env.*に当てはまる。
describe("テスト用サーバーに接続できないときは、テストを始めずに終了コード2で終わり、記録を残す", () => {
  const PASSWORD = "dummy-password-for-part-test";
  let copy: string;
  beforeEach(() => {
    copy = fs.mkdtempSync(path.join(root, COPY_PREFIX));
    for (const name of ["package.json", "pnpm-lock.yaml", "src", "scripts", "tests/part-test"]) {
      fs.cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
    }
  });
  after(removeCopies);

  async function freePort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    await new Promise((resolve) => server.close(resolve));
    assert.ok(address && typeof address === "object");
    return address.port;
  }

  async function assertCannotConnect(): Promise<void> {
    const result = await partTest(definition("never-runs"), { cwd: copy, password: PASSWORD });
    assertNotStarted(result);
    assert.equal(result.record.name, "接続できないとき", `定義ファイルは読めるので、nameが入るはず${result.context}`);
  }

  test(".env.testがない", assertCannotConnect);

  test(".env.testはあるが、サーバーが動いていない", async () => {
    const [gamePort, rconPort] = [await freePort(), await freePort()];
    fs.writeFileSync(
      path.join(copy, ".env.test"),
      `TEST_GAME_PORT=${gamePort}\nTEST_RCON_PORT=${rconPort}\nTEST_RCON_PASSWORD=${PASSWORD}\n`,
    );
    await assertCannotConnect();
  });
});
