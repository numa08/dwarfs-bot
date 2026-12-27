// 目的を達成するパーツ。隣に置いた土を掘る。
import { setTimeout as sleep } from "node:timers/promises";
import { type Definition, EAST, HOME, must } from "./support.ts";

export default {
  name: "サンプル: 隣の土を掘る",
  timeoutMs: 10_000,
  starts: [HOME, EAST],
  async setup(rcon) {
    await must(rcon, "execute at @a run setblock ~1 ~ ~ minecraft:dirt", /Changed the block/);
  },
  async run(ctx, signal) {
    const { x, y, z } = ctx.position();
    const dirt = { x: x + 1, y, z };
    // ワールドを戻した直後はボット側の地形が古いので、土が見えるまで待つ。
    while (ctx.blockAt(dirt) !== "dirt" && !signal.aborted) await sleep(50);
    const result = await ctx.dig(dirt);
    if (!result.ok) throw new Error(result.reason);
    return "掘った";
  },
  async judge(rcon) {
    return /Test passed/.test(await rcon.send("execute at @a if block ~1 ~ ~ minecraft:air")) ? null : "土が残っている";
  },
} satisfies Definition;
