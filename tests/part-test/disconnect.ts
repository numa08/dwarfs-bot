// 1つ目の開始位置でだけ切断する。目的は達成していることにする。
import { aborted, type Definition, EAST, HOME, keepRcon, leave, note } from "./support.ts";

export default {
  name: "切断",
  timeoutMs: 10_000,
  starts: [HOME, EAST],
  setup: keepRcon,
  async run(ctx, signal) {
    note("run");
    if (Math.abs(ctx.position().x - HOME.x) > 3) return;
    await leave();
    await aborted(signal);
  },
  async judge() {
    return null;
  },
} satisfies Definition;
