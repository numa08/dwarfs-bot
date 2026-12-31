import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTrailers } from "./check-commits.ts";

test("コミットメッセージからPhaseとToolのトレーラーを読む", () => {
  const trailers = parseTrailers("sayツールを実装する\n\nPhase: implement\nTool: say\n");
  assert.equal(trailers.get("phase"), "implement");
  assert.equal(trailers.get("tool"), "say");
});

test("トレーラーのないコミットは空になる", () => {
  const trailers = parseTrailers("ふつうのコミット\n");
  assert.equal(trailers.get("phase"), undefined);
});
