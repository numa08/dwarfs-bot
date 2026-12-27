// 1つ目の開始位置でだけ死亡する。目的は達成していることにする。
import { aborted, type Definition, die, EAST, giveDeadlyPotion, HOME, note } from "./support.ts";

export default {
  name: "死亡",
  timeoutMs: 10_000,
  starts: [HOME, EAST],
  setup: giveDeadlyPotion,
  async run(bot, signal) {
    note("run");
    if (Math.abs(bot.entity.position.x - HOME.x) > 3) return;
    await die(bot);
    await aborted(signal);
  },
  async judge() {
    return null;
  },
} satisfies Definition;
