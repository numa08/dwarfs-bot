// サーバーを使わないテストで、写しのscripts/part-test.tsの代わりに動く偽物。出力と記録の形は本物に合わせる。
import fs from "node:fs";
import path from "node:path";
import { filesOf, passwordIn, pick, readPlan, STATE_POINTER } from "./plan.ts";

const root = path.join(import.meta.dirname, "../..");
const state = fs.readFileSync(path.join(root, STATE_POINTER), "utf8").trim();
const index = filesOf(state, "part-test-").length;
fs.writeFileSync(path.join(state, `part-test-${index}.json`), JSON.stringify(path.resolve(process.argv[2] ?? "")));

const mode = pick(readPlan(state).partTest, index) ?? "pass";
const [verdict] = mode.split("-") as ["pass" | "fail" | "error"];
if (mode === "pass-and-edit-goal") fs.appendFileSync(path.join(root, "GOAL.md"), "\n書き換えた\n");

const secret = mode === "fail-with-password" ? passwordIn(root) : "";
const start = { x: 0.5, y: -60, z: 0.5 };
const detail = verdict === "pass" ? "達成した" : `達成していない: 理由の目印${index}${secret}`;
const run = {
  start,
  verdict,
  reason: verdict === "pass" ? null : "not_achieved",
  detail,
  returned: null,
  threw: null,
};
const error = verdict === "error" ? `判定できない目印${index}` : null;
const record = { name: "偽物", startedAt: new Date().toISOString(), verdict, error, runs: error ? [] : [run] };

console.log(`ログの目印${index}${secret}`);
if (error) console.error(error);
else console.log(`${verdict}: ${JSON.stringify(start)} ${detail}`);
console.log(`結果: ${verdict}`);
if (!mode.endsWith("-without-record")) {
  const file = path.join(root, "results", `${record.startedAt.replaceAll(":", "-")}-fake${index}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (mode !== "fail-with-missing-record") fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`記録: ${file}`);
}
process.exitCode = { pass: 0, fail: 1, error: 2 }[verdict];
