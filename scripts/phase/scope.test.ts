import assert from "node:assert/strict";
import { test } from "node:test";
import { checkScope } from "./scope.ts";

test("write-spec は GOAL.md だけを許可する", () => {
  assert.equal(checkScope(["packages/bot-tools/say/GOAL.md"], "write-spec", "say").ok, true);
  const result = checkScope(
    ["packages/bot-tools/say/GOAL.md", "packages/bot-tools/say/tests/say.test.ts"],
    "write-spec",
    "say",
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, ["packages/bot-tools/say/tests/say.test.ts"]);
});

test("write-tests は GOAL.md の変更を許可しない", () => {
  assert.equal(
    checkScope(
      [
        "packages/bot-tools/say/tests/say.test.ts",
        "packages/bot-tools/say/src/tool.ts",
        "packages/mcp-server/src/main.ts",
        "packages/mcp-server/tests/main.test.ts",
      ],
      "write-tests",
      "say",
    ).ok,
    true,
  );
  assert.equal(checkScope(["packages/bot-tools/say/GOAL.md"], "write-tests", "say").ok, false);
});

test("implement は src/ だけを許可する", () => {
  assert.equal(checkScope(["packages/bot-tools/say/src/say.ts"], "implement", "say").ok, true);
  assert.equal(checkScope(["packages/bot-tools/say/tests/say.test.ts"], "implement", "say").ok, false);
  assert.equal(checkScope(["packages/bot-tools/dig/src/dig.ts"], "implement", "say").ok, false);
});

test("確認だけの段階は変更を一切許可しない", () => {
  assert.equal(checkScope([], "contract-review", "say").ok, true);
  assert.equal(checkScope(["packages/bot-tools/say/GOAL.md"], "contract-review", "say").ok, false);
  assert.equal(checkScope([], "verify", "say").ok, true);
  assert.equal(checkScope(["packages/bot-tools/say/src/say.ts"], "verify", "say").ok, false);
});
