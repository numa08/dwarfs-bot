import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = path.join(import.meta.dirname, "../..");
const hook = path.join(import.meta.dirname, "guard-implementer.ts");

const run = (input: string) => spawnSync(process.execPath, [hook], { input, encoding: "utf8" }).status;
const edit = (file: string) => run(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: file } }));
const bash = (command: string) => run(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));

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
  assert.equal(run("{}"), 2);
});
