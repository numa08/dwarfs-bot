// 段階スクリプト全体の結合テスト。
// 一時的なgitリポジトリで、偽エージェント（決まった変更をするだけのコマンド）を
// 差し込んで write-spec を走らせ、人工的な合格・不合格が期待どおりになるか確かめる。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./write-spec.ts", import.meta.url));

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "phase-test-"));
  const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  git(["init", "-b", "work"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs/proposal.md"), "# 提案\n");
  git(["add", "."]);
  git(["commit", "-m", "initial"]);
  return dir;
}

function runPhaseScript(dir: string, fakeAgent: string): { status: number | null; report: Record<string, unknown> } {
  const result = spawnSync(process.execPath, [script, "--tool", "say", "--proposal", "docs/proposal.md"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PHASE_AGENT_COMMAND: fakeAgent },
  });
  return { status: result.status, report: JSON.parse(result.stdout) as Record<string, unknown> };
}

test("GOAL.md だけを書く偽エージェントは合格する", () => {
  const dir = makeRepo();
  try {
    const fake = "mkdir -p packages/bot-tools/say && echo '# 仕様' > packages/bot-tools/say/GOAL.md";
    const { status, report } = runPhaseScript(dir, fake);
    assert.equal(status, 0);
    assert.equal(report.ok, true);
    assert.deepEqual(report.changedFiles, ["packages/bot-tools/say/GOAL.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("範囲外も書き換える偽エージェントは不合格になる", () => {
  const dir = makeRepo();
  try {
    const fake =
      "mkdir -p packages/bot-tools/say/tests && echo x > packages/bot-tools/say/GOAL.md && echo x > packages/bot-tools/say/tests/say.test.ts";
    const { status, report } = runPhaseScript(dir, fake);
    assert.equal(status, 1);
    assert.equal(report.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("勝手にコミットする偽エージェントは不合格になる", () => {
  const dir = makeRepo();
  try {
    const fake =
      "mkdir -p packages/bot-tools/say && echo x > packages/bot-tools/say/GOAL.md && git add . && git commit -m sneaky";
    const { status, report } = runPhaseScript(dir, fake);
    assert.equal(status, 1);
    assert.equal(report.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("何もしない偽エージェントは不合格になる", () => {
  const dir = makeRepo();
  try {
    const { status, report } = runPhaseScript(dir, "true");
    assert.equal(status, 1);
    assert.equal(report.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("異常終了する偽エージェントはエラーとして報告される", () => {
  const dir = makeRepo();
  try {
    const { status, report } = runPhaseScript(dir, "exit 3");
    assert.equal(status, 2);
    assert.equal(report.ok, false);
    assert.equal(report.agentExitCode, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("作業ツリーが汚れているとエージェントを起動せずに止まる", () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, "dirty.txt"), "x");
    const fake = "mkdir -p packages/bot-tools/say && echo x > packages/bot-tools/say/GOAL.md";
    const { status, report } = runPhaseScript(dir, fake);
    assert.equal(status, 3);
    assert.equal(report.ok, false);
    assert.equal(report.agentExitCode, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("追跡中のファイルだけを書き換える偽エージェントは合格する", () => {
  const dir = makeRepo();
  try {
    // 既にあるGOAL.mdを書き換える。git statusの行は先頭が空白になる。
    const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    mkdirSync(join(dir, "packages/bot-tools/say"), { recursive: true });
    writeFileSync(join(dir, "packages/bot-tools/say/GOAL.md"), "# 旧仕様\n");
    git(["add", "."]);
    git(["commit", "-m", "add goal"]);
    const fake = "echo '# 新仕様' > packages/bot-tools/say/GOAL.md";
    const { status, report } = runPhaseScript(dir, fake);
    assert.equal(status, 0);
    assert.equal(report.ok, true);
    assert.deepEqual(report.changedFiles, ["packages/bot-tools/say/GOAL.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
