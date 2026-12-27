// pnpm part-test の本体。開始位置ごとに子プロセス（child.ts）を起動し、結果をresults/に記録する。
import { fork } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { connectTestRcon, loadTestServer, root } from "../test-server/connection.ts";
import type { ChildMessage, RunRecord } from "./child.ts";
import { errorMessage, importDefinition, type Position, validate } from "./definition.ts";
import { checkDisruption, DETAILS, disruptionReason, isListed } from "./watch.ts";

type TestRecord = {
  name: string | null;
  startedAt: string;
  verdict: "pass" | "fail" | "error";
  error: string | null;
  runs: RunRecord[];
};

const EXIT_CODES = { pass: 0, fail: 1, error: 2 };
/** 子プロセスが次の知らせを送ってくるまで待つ時間。 */
const PREPARE_LIMIT_MS = 90_000;
const JUDGE_LIMIT_MS = 30_000;
/** 上限を過ぎてからこの時間で終わらなければ、パーツがイベントループを止めたままだとみなす。 */
const STUCK_AFTER_MS = 8000;

let password = "";
const redact = (text: string) => (password ? text.replaceAll(password, "********") : text);

function forward(from: Readable | null, to: Writable): void {
  if (from) createInterface({ input: from }).on("line", (line) => to.write(`${redact(line)}\n`));
}

/** 固まった子プロセスの代わりに、親が結果を決める。 */
async function stuckRun(start: Position): Promise<RunRecord> {
  const rcon = await connectTestRcon();
  try {
    const reason = disruptionReason(await checkDisruption(rcon), true) ?? "timeout";
    const detail = reason === "not_achieved" ? "" : DETAILS[reason];
    return { start, verdict: "fail", reason, detail, returned: null, threw: null };
  } finally {
    rcon.close();
  }
}

function runInChild(file: string, start: Position, index: number, timeoutMs: number): Promise<RunRecord> {
  const child = fork(path.join(import.meta.dirname, "child.ts"), [file, String(index)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);

  return new Promise((resolve, reject) => {
    let outcome: Promise<RunRecord> | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: Promise<RunRecord>) => {
      clearTimeout(timer);
      // 失敗はcloseのあとで呼び出し元に渡す。
      result.catch(() => {}).finally(() => child.kill("SIGKILL"));
      outcome ??= result;
    };
    const fail = (message: string) => finish(Promise.reject(new Error(message)));
    const limit = (ms: number, onExpire: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(onExpire, ms);
    };

    limit(PREPARE_LIMIT_MS, () => fail("テストの準備が時間内に終わらなかった"));
    child.on("message", (message: ChildMessage) => {
      if (outcome) return;
      if (message.type === "run-start") limit(timeoutMs + STUCK_AFTER_MS, () => finish(stuckRun(start)));
      else if (message.type === "run-end") limit(JUDGE_LIMIT_MS, () => fail("判定が時間内に終わらなかった"));
      else if (message.type === "result") finish(Promise.resolve(message.run));
      else fail(message.message);
    });
    child.on("error", (err) => fail(errorMessage(err)));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (outcome) outcome.then(resolve, reject);
      else reject(new Error(`テストを実行するプロセスが結果を出さずに終わった: ${signal ?? code}`));
    });
  });
}

async function runAll(file: string | undefined, record: TestRecord): Promise<void> {
  if (!file) throw new Error("使い方: pnpm part-test <テストの定義ファイル>");
  const value = await importDefinition(file);
  const name = (value as { name?: unknown } | undefined)?.name;
  if (typeof name === "string") record.name = name;
  const definition = validate(value);

  const server = loadTestServer();
  password = server.rconPassword;
  const rcon = await connectTestRcon(server);
  try {
    await isListed(rcon);
  } finally {
    rcon.close();
  }

  for (const [index, start] of definition.starts.entries()) {
    record.runs.push(await runInChild(file, start, index, definition.timeoutMs));
  }
  record.verdict = record.runs.every((run) => run.verdict === "pass") ? "pass" : "fail";
}

function save(record: TestRecord): string {
  const dir = path.join(root, "results");
  fs.mkdirSync(dir, { recursive: true });
  const time = record.startedAt.replaceAll(":", "-");
  const file = path.join(dir, `${time}-${crypto.randomBytes(3).toString("hex")}.json`);
  fs.writeFileSync(file, `${redact(JSON.stringify(record, null, 2))}\n`, { flag: "wx" });
  return file;
}

export async function main(file: string | undefined): Promise<void> {
  const record: TestRecord = {
    name: null,
    startedAt: new Date().toISOString(),
    verdict: "error",
    error: null,
    runs: [],
  };
  try {
    await runAll(file, record);
  } catch (err) {
    record.error = errorMessage(err);
    console.error(redact(record.error));
  }
  for (const run of record.runs) console.log(redact(`${run.verdict}: ${JSON.stringify(run.start)} ${run.detail}`));
  console.log(`結果: ${record.verdict}`);
  // 定義ファイルがタイマーなどを残していても終わるように、書き出してから終了する。
  process.stdout.write(`記録: ${save(record)}\n`, () => process.exit(EXIT_CODES[record.verdict]));
}
