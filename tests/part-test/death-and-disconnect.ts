// 死亡した直後に切断するパーツ。
import { setTimeout as sleep } from "node:timers/promises";
import { type Definition, die, giveDeadlyPotion, HOME, leave } from "./support.ts";

export default {
  name: "死亡と切断",
  timeoutMs: 5000,
  starts: [HOME],
  setup: giveDeadlyPotion,
  async run(bot) {
    await die(bot);
    await leave(bot);
    await sleep(300); // 切断がサーバーに反映されるのを待つ
  },
  async judge() {
    return null;
  },
} satisfies Definition;
