// 1つ目の開始位置でだけ切断する。目的は達成していることにする。
import { aborted, type Definition, EAST, HOME, leave, note } from "./support.ts";

export default {
  name: "切断",
  timeoutMs: 10_000,
  starts: [HOME, EAST],
  async run(bot, signal) {
    note("run");
    if (Math.abs(bot.entity.position.x - HOME.x) > 3) return;
    await leave(bot);
    await aborted(signal);
  },
  async judge() {
    return null;
  },
} satisfies Definition;
