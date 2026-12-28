import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = path.join(import.meta.dirname, "../..");
const hook = path.join(import.meta.dirname, "guard-implementer.ts");

const AGENT = { agent_type: "tool-implementer" };
const run = (input: string) => spawnSync(process.execPath, [hook], { input, encoding: "utf8" }).status;
const edit = (file: string) => run(JSON.stringify({ ...AGENT, tool_name: "Edit", tool_input: { file_path: file } }));
const bash = (command: string) => run(JSON.stringify({ ...AGENT, tool_name: "Bash", tool_input: { command } }));

test("ツールのsrcの中だけを編集できる", () => {
  for (const file of ["packages/bot-tools/say/src/say.ts", "packages/bot-tools/new-tool/src/lib/a.ts"]) {
    assert.equal(edit(path.join(root, file)), 0, file);
  }
  for (const file of [
    "packages/bot-tools/say/tests/say.test.ts",
    "packages/bot-tools/say/package.json",
    "packages/bot-tools/say/src/../tests/say.test.ts",
    "packages/bot-tools/src/a.ts",
    "packages/mcp-server/src/main.ts",
    "packages/mcp-server/GOAL.md",
    ".claude/settings.json",
    "scripts/hooks/guard-implementer.ts",
    "../outside.ts",
  ]) {
    assert.equal(edit(path.join(root, file)), 2, file);
    assert.equal(edit(`${root}/${file}`), 2, file);
  }
});

test("シンボリックリンクの先がsrcの外なら編集できない", (t) => {
  const link = path.join(root, "packages/bot-tools/say/src/tmp-link");
  t.after(() => fs.rmSync(link));
  fs.symlinkSync(os.tmpdir(), link);
  assert.equal(edit(path.join(link, "new.ts")), 2);
});

test("検査、テスト、サーバーの操作、読み取りだけを実行できる", () => {
  for (const command of [
    "pnpm check",
    "mise exec -- pnpm test",
    "pnpm server start",
    "pnpm server stop",
    "node --test packages/bot-tools/say/tests/say.test.ts",
    "grep -rn 'quit' node_modules/mineflayer/index.d.ts",
    "ls packages/bot-tools",
  ]) {
    assert.equal(bash(command), 0, command);
  }
  for (const command of [
    "",
    "git commit -m x",
    "pnpm install",
    "pnpm fix",
    "pnpm test && git push",
    "pnpm test\ngit push",
    "sed -i '' s/a/b/ packages/bot-tools/say/tests/say.test.ts",
    "cat a > b",
    "cat $(touch a)",
    "ls `touch a`",
    "ls\ntouch a",
    "lsof",
    "node -e 1",
    "node --test packages/bot-tools/say/tests/../src/say.test.ts",
  ]) {
    assert.equal(bash(command), 2, command);
  }
});

test("入力を読み取れないときは止める", () => {
  assert.equal(run("壊れた入力"), 2);
  assert.equal(run(JSON.stringify(AGENT)), 2);
});

test("settings.jsonから呼ぶスクリプトは、tool-implementerの操作だけを判定する", () => {
  const shell = (input: object, PATH: string | undefined) =>
    spawnSync("/bin/sh", [path.join(import.meta.dirname, "guard-implementer.sh")], {
      input: JSON.stringify(input),
      env: { ...process.env, PATH },
    }).status;
  const command = (value: string) => ({ tool_name: "Bash", tool_input: { command: value } });
  const withoutMise = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
  const withoutNode = "/usr/bin:/bin";

  for (const PATH of [process.env.PATH, withoutMise]) {
    assert.equal(shell({ ...AGENT, ...command("pnpm check") }, PATH), 0);
    assert.equal(shell({ ...AGENT, ...command("git status") }, PATH), 2);
    assert.equal(shell(command("git switch tool-implementer"), PATH), 0);
    assert.equal(shell({ agent_type: "general-purpose", ...command("git status") }, PATH), 0);
  }
  assert.equal(shell(command("git status"), withoutNode), 0, "関係のない操作は、Node.jsがなくても通す");
  assert.equal(shell({ ...AGENT, ...command("pnpm check") }, withoutNode), 2, "判定できないときは止める");
});
