// 目的を達成するパーツ。隣に置いた砂を掘る。
import { setTimeout as sleep } from "node:timers/promises";
import type { Bot } from "mineflayer";
import { type Definition, EAST, HOME, must } from "./support.ts";

export default {
  name: "サンプル: 隣の砂を掘る",
  timeoutMs: 10_000,
  starts: [HOME, EAST],
  async setup(rcon) {
    await must(rcon, "execute at @a run setblock ~1 ~ ~ minecraft:sand", /Changed the block/);
  },
  async run(bot, signal) {
    // ワールドを戻した直後はボット側の地形が古いので、砂が見えるまで待つ。
    let sand: ReturnType<Bot["blockAt"]> = null;
    while (!sand && !signal.aborted) {
      sand = bot.findBlock({ matching: (block) => block.name === "sand", maxDistance: 3 });
      if (!sand) await sleep(50);
    }
    if (!sand) throw new Error("砂が見えない");
    await bot.dig(sand);
    return "掘った";
  },
  async judge(rcon) {
    return /Test passed/.test(await rcon.send("execute at @a if block ~1 ~ ~ minecraft:air")) ? null : "砂が残っている";
  },
} satisfies Definition;
