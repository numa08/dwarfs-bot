// 検査だけを実行するコマンドの結合テスト。
// 一時的なgitリポジトリで、beforeとafterの間に人工的な変更をして、判定を確かめる。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check.ts", import.meta.url));
const GOAL = "packages/bot-tools/say/GOAL.md";
const SPEC = ["--phase", "write-spec", "--tool", "say"];
const PROPOSAL = ["--proposal", "docs/proposal.md"];

function makeRepo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "phase-check-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const write = (path: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), "x\n");
  };
  const check = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" });
    return { status: result.status, report: JSON.parse(result.stdout) as Record<string, unknown> };
  };
  git("init", "-b", "work");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  write("docs/proposal.md");
  git("add", ".");
  git("commit", "-m", "initial");
  const before = () => {
    const { status, report } = check("before", ...SPEC, ...PROPOSAL);
    assert.equal(status, 0);
    assert.equal(report.ok, true);
    return String(report.baseHead);
  };
  return { git, write, check, before };
}

test("許可された変更だけなら合格する", (t) => {
  const { write, check, before } = makeRepo(t);
  const base = before();
  write(GOAL);
  const { status, report } = check("after", ...SPEC, "--base-head", base);
  assert.equal(status, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(report.changedFiles, [GOAL]);
});

test("範囲外の変更は不合格になる", (t) => {
  const { write, check, before } = makeRepo(t);
  const base = before();
  write(GOAL);
  write("packages/bot-tools/say/src/say.ts");
  assert.equal(check("after", ...SPEC, "--base-head", base).status, 1);
});

test("エージェントがコミットすると不合格になる", (t) => {
  const { git, write, check, before } = makeRepo(t);
  const base = before();
  write(GOAL);
  git("add", ".");
  git("commit", "-m", "sneaky");
  // 成果物の変更を残し、HEADの移動だけが不合格の理由になるようにする。
  git("rm", "--cached", GOAL);
  const { status, report } = check("after", ...SPEC, "--base-head", base);
  assert.equal(status, 1);
  const failed = (report.checks as { name: string; ok: boolean }[]).filter(({ ok }) => !ok);
  assert.deepEqual(
    failed.map(({ name }) => name),
    ["HEADが動いていない"],
  );
});

test("変更がなければ、仕様の段階は不合格、確認の段階は合格になる", (t) => {
  const { check, before } = makeRepo(t);
  const base = before();
  assert.equal(check("after", ...SPEC, "--base-head", base).status, 1);
  assert.equal(check("after", "--phase", "verify", "--tool", "say", "--base-head", base).status, 0);
});

test("作業ツリーが汚れていると事前検査で止まる", (t) => {
  const { write, check } = makeRepo(t);
  write("dirty.txt");
  const { status, report } = check("before", ...SPEC, ...PROPOSAL);
  assert.equal(status, 3);
  assert.equal(report.ok, false);
});

test("使い方の誤りは、検査せずに理由を報告する", (t) => {
  const { check } = makeRepo(t);
  const wrong = [
    [],
    ["during", ...SPEC],
    ["before", "--phase", "unknown", "--tool", "say"],
    ["before", "--phase", "write-spec", "--tool", "../say"],
    ["before", ...SPEC, ...PROPOSAL, "--base-head", "HEAD"],
    ["after", ...SPEC],
    ["after", ...SPEC, "--base-head", "0000000"],
    ["after", ...SPEC, "--unknown", "x"],
  ];
  for (const args of wrong) {
    const { status, report } = check(...args);
    assert.equal(status, 3, args.join(" "));
    assert.equal(typeof report.error, "string", args.join(" "));
  }
});
