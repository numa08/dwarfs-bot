// pnpm check と pnpm part-test を実行し、結果を決める。
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./process.ts";

/** 次の実装担当に渡す出力の上限。 */
const OUTPUT_LIMIT = 20_000;

const tail = (text: string) => (text.length > OUTPUT_LIMIT ? `（前を省略）\n${text.slice(-OUTPUT_LIMIT)}` : text);

export type Verification = {
  result: "pass" | "check_failed" | "test_failed" | "stopped";
  reason: string | null;
  /** 次の実装担当に渡すログ。 */
  log: string;
  testRecord: string | null;
};

type TestRecord = { verdict: string; runs: { verdict: string; reason: string | null; detail: string }[] };

function readRecord(file: string): TestRecord | null {
  try {
    const record: TestRecord = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(record.runs) ? record : null;
  } catch {
    return null;
  }
}

export async function check(root: string, redact: (text: string) => string): Promise<Verification | null> {
  const { code, output } = await runCommand("pnpm", ["check"], root);
  if (code === 0) return null;
  // パスワードが半分に切れないように、隠してから短くする。
  const reason = `pnpm checkに落ちた\n${tail(redact(output))}`;
  return { result: "check_failed", reason, log: "", testRecord: null };
}

/** 判定できないときは、resultがstoppedになる。 */
export async function partTest(root: string, part: string, redact: (text: string) => string): Promise<Verification> {
  const { code, output } = await runCommand("pnpm", ["part-test", `tests/parts/${part}.ts`], root);
  const log = tail(redact(output));
  const printed = [...output.matchAll(/^記録: (.+)$/gm)].at(-1)?.[1];
  const file = printed ? path.resolve(root, printed) : null;
  const record = file ? readRecord(file) : null;
  const testRecord = file && record ? path.relative(root, file) : null;

  if (code === 0 && record?.verdict === "pass") return { result: "pass", reason: null, log, testRecord };
  if (code === 1 && record?.verdict === "fail") {
    const failed = record.runs.filter((run) => run.verdict !== "pass");
    const reason = redact(failed.map((run) => `${run.reason}: ${run.detail}`).join("\n")) || "不合格";
    return { result: "test_failed", reason, log, testRecord };
  }
  const reason = `テストを判定できなかった（終了コード ${code}、記録${record ? "あり" : "なし"}）\n${log}`;
  return { result: "stopped", reason, log, testRecord };
}
